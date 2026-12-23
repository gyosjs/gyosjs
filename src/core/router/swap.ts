import { retainedIndices } from '../../utils/keyed-order';
import { log } from "../../utils/helpers";
import { executeScripts, executeScriptsInNodes } from "./script";

interface SwapOptions {
	syncRootAttributes?: boolean;
	signal?: AbortSignal;
	beforeScripts?: () => Promise<void>;
	onCommitted?: (target: HTMLElement, roots: Node[]) => void;
}

function syncAttributes(target: Element, source: Element): void {
	const sourceAttributes = new Set<string>();
	Array.from(source.attributes).forEach(attribute => {
		sourceAttributes.add(attribute.name);
		if (target.getAttribute(attribute.name) !== attribute.value) {
			// HTML permits directive names such as @click and *if, while older
			// DOM implementations apply XML name validation in setAttribute.
			// Transfer the already-parsed Attr without validating its name again.
			target.setAttributeNodeNS(target.ownerDocument.importNode(attribute, true));
		}
	});
	Array.from(target.attributes).forEach(attribute => {
		if (!sourceAttributes.has(attribute.name)) {
			target.removeAttribute(attribute.name);
		}
	});
}

export async function performSwap(
	target: HTMLElement,
	src: HTMLElement,
	mode: string,
	options: SwapOptions = {}
): Promise<HTMLElement> {
	const normalized = (mode || 'inner').toLowerCase();
	// Importing recreates browser-managed elements such as audio/video in the live
	// document. Adopting them from DOMParser's inert document can leave media broken.
	const incoming = document.importNode(src, true);
	const incomingChildren = Array.from(incoming.childNodes);

	let result: HTMLElement;

	if (normalized === 'replace') { 
		// replace: replace the target element with the source element
		log('[GyosRouter] performing replace swap');
		target.replaceWith(incoming);
		result = incoming as HTMLElement;
	} else if (normalized === 'morph') { 
		// morph: morph the target element into the source element
		log('[GyosRouter] performing morph swap');
		if (target.tagName !== incoming.tagName) {
			target.replaceWith(incoming);
			result = incoming as HTMLElement;
		} else {
			morph(target, incoming);
			result = target;
		}
	} else if (normalized === 'append') { 
		// append: append the source element to the target element
		log('[GyosRouter] performing append swap');
		target.append(...incomingChildren);
		result = target;
	} else if (normalized === 'prepend') { 
		// prepend: prepend the source element to the target element
		log('[GyosRouter] performing prepend swap');
		target.prepend(...incomingChildren);
		result = target;
	} else { 
		// inner: move children to preserve node identity (e.g., g-persist state)
		log('[GyosRouter] performing inner swap');
		if (options.syncRootAttributes) {
			syncAttributes(target, incoming);
		}
		target.replaceChildren();
		while (incoming.firstChild) {
			target.appendChild(incoming.firstChild);
		}
		result = target;
	}

	options.onCommitted?.(result, normalized === 'append' || normalized === 'prepend' ? incomingChildren : [result]);
	await options.beforeScripts?.();

	// Additive swaps must not re-run scripts that already existed in the target.
	if (normalized === 'append' || normalized === 'prepend') {
		await executeScriptsInNodes(incomingChildren, options.signal);
	} else {
		await executeScripts(result, options.signal);
	}
	return result;
}

function morph(target: HTMLElement, src: HTMLElement): void {
    // Simple keyed morph keyed by tag + id + data-gyos-persist-id + data-gyos-key
    const isPersist = (node: Node | null) => node instanceof Element && !!node.closest('[g-persist]');
    const isPersistComment = (node: Node | null): boolean => {
        return node?.nodeType === Node.COMMENT_NODE && !!node.nodeValue?.includes('g-persist:');
    };
    const getPersistKey = (node: Node | null): string | null => {
        if (node instanceof Element) {
            return node.getAttribute('g-persist') || null;
        }
        if (isPersistComment(node)) {
            // Extract key from comment: <!-- g-persist:player --> → "player"
            const match = node!.nodeValue!.match(/g-persist:(\S+)/);
            return match ? match[1] : null;
        }
        return null;
    };
    const keyFor = (el: Element): string =>
        `${el.tagName}|${(el as HTMLElement).id || ''}|${(el as HTMLElement).dataset.gyosPersistId || ''}|${(el as HTMLElement).dataset.gyosKey || ''}`;
	const explicitKeyFor = (node: Node | null): string | null => {
		if (!(node instanceof HTMLElement)) return null;
		const { id, dataset } = node;
		if (!id && !dataset.gyosPersistId && !dataset.gyosKey) return null;
		return keyFor(node);
	};

	type FormState =
		| { kind: 'input'; type: string; value?: string; checked?: boolean }
		| { kind: 'select'; values: string[] }
		| { kind: 'textarea'; value: string };

	// Reorder a permutation of keyed table rows in the fewest state-preserving
	// moves. Mixed children and structural changes use the normal morph walk.
	const placeTableRows = (parent: Element & { moveBefore?: (row: Node, anchor: Node | null) => void }, current: ChildNode[], incoming: ChildNode[]): boolean => {
		if (parent.tagName !== 'TBODY' || typeof parent.moveBefore !== 'function'
			|| current.length !== incoming.length) return false;

		const positions = new Map<string, number>();
		for (const [index, row] of current.entries()) {
			if (!(row instanceof HTMLTableRowElement) || row.hasAttribute('g-persist')) return false;
			const key = explicitKeyFor(row);
			if (!key || positions.has(key)) return false;
			positions.set(key, index);
		}
		const order: number[] = [];
		for (const row of incoming) {
			if (!(row instanceof HTMLTableRowElement) || row.hasAttribute('g-persist')) return false;
			const key = explicitKeyFor(row);
			if (!key) return false;
			const index = positions.get(key);
			if (index === undefined) return false;
			order.push(index);
			positions.delete(key);
		}

		const retained = retainedIndices(order);
		const active = parent.ownerDocument.activeElement;
		const field = (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && parent.contains(active)
			? active : null;
		const start = field?.selectionStart;
		const end = field?.selectionEnd;
		const direction = field?.selectionDirection;
		let anchor: ChildNode | null = null;
		for (let i = order.length - 1; i >= 0; i--) {
			const row = current[order[i]];
			// A custom element callback may have reparented a row.
			if (row.parentNode !== parent || (anchor && anchor.parentNode !== parent)) break;
			if (!retained.has(i)) parent.moveBefore(row, anchor);
			anchor = row;
		}
		// Some engines keep focus during a move but reset the selection.
		if (field && field === parent.ownerDocument.activeElement && start != null && end != null
			&& (field.selectionStart !== start || field.selectionEnd !== end || field.selectionDirection !== direction)) {
			field.setSelectionRange(start, end, direction ?? undefined);
		}
		return true;
	};

	const captureDirtyFormState = (element: Element): FormState | null => {
		if (element instanceof HTMLInputElement) {
			const checkable = element.type === 'checkbox' || element.type === 'radio';
			// A checkable control's implicit "on" is not an edited value.
			const valueDirty = !checkable && element.type !== 'file' && element.value !== element.defaultValue;
			const checkedDirty = checkable && element.checked !== element.defaultChecked;
			if (!valueDirty && !checkedDirty) return null;
			return {
				kind: 'input',
				type: element.type,
				value: valueDirty ? element.value : undefined,
				checked: checkedDirty ? element.checked : undefined
			};
		}
		if (element instanceof HTMLSelectElement) {
			const options = Array.from(element.options);
			// A single-line select without a selected attribute defaults to
			// its first enabled option, including inside enabled optgroups.
			const implicit = !element.multiple && element.size <= 1 && !options.some(option => option.defaultSelected)
				? options.find(option => !option.disabled && !option.closest('optgroup[disabled]'))
				: undefined;
			if (!options.some(option => option.selected !== (option.defaultSelected || option === implicit))) return null;
			return {
				kind: 'select',
				values: options.filter(option => option.selected).map(option => option.value)
			};
		}
		if (element instanceof HTMLTextAreaElement && element.value !== element.defaultValue) {
			return { kind: 'textarea', value: element.value };
		}
		return null;
	};

	const restoreDirtyFormState = (element: Element, state: FormState | null): void => {
		if (!state) return;
		if (state.kind === 'input' && element instanceof HTMLInputElement) {
			if (element.type !== state.type) return;
			if (state.value !== undefined) element.value = state.value;
			if (state.checked !== undefined) element.checked = state.checked;
			return;
		}
		if (state.kind === 'select' && element instanceof HTMLSelectElement) {
			const values = new Set(state.values);
			const hasMatchingOption = values.size === 0
				|| Array.from(element.options).some(option => values.has(option.value));
			if (hasMatchingOption) {
				Array.from(element.options).forEach(option => {
					option.selected = values.has(option.value);
				});
			}
			return;
		}
		if (state.kind === 'textarea' && element instanceof HTMLTextAreaElement) {
			element.value = state.value;
		}
	};

	const morphNode = (fromNode: Node | null, toNode: Node | null, insidePre: boolean) => {
        if (!fromNode || !toNode) return;
        if (fromNode === toNode) return;

        // Text nodes
        if (fromNode.nodeType === Node.TEXT_NODE && toNode.nodeType === Node.TEXT_NODE) {
            if (fromNode.textContent !== toNode.textContent) {
                fromNode.textContent = toNode.textContent;
            }
            return;
        }

        if (!(fromNode instanceof Element) || !(toNode instanceof Element)) {
            // Fallback: replace node
            (fromNode as any).replaceWith(toNode.cloneNode(true));
            return;
        }

        // Persist islands remain untouched
        if (isPersist(fromNode) || isPersist(toNode)) {
            return;
        }

        if (fromNode.tagName !== toNode.tagName) {
            fromNode.replaceWith(toNode.cloneNode(true));
            return;
        }

		const dirtyFormState = captureDirtyFormState(fromNode);

        // Sync attributes
		syncAttributes(fromNode, toNode);

        // Whitespace between highlighted tokens is content anywhere inside <pre>.
        const preserveWhitespace = insidePre || fromNode.tagName === 'PRE';
        const filterNodes = (list: NodeListOf<ChildNode>): ChildNode[] =>
            preserveWhitespace ? Array.from(list) : Array.from(list).filter(
                node => !(node.nodeType === Node.TEXT_NODE && (node.textContent || '').trim() === '')
            );

        const toChildren = filterNodes(toNode.childNodes);
        let fromChildren = filterNodes(fromNode.childNodes);

        // Build map of existing persist elements/comments by their persist key
        const fromPersistMap = new Map<string, Node>();
        fromChildren.forEach(child => {
            const persistKey = getPersistKey(child);
            if (persistKey) {
                fromPersistMap.set(persistKey, child);
            }
        });

		let triedRowPlacement = false;
        // Process children
        let idx = 0;
        while (idx < toChildren.length || idx < fromChildren.length) {
            const toChild = toChildren[idx] || null;
			let fromChild = fromChildren[idx] || null;

			// Persist placeholders have their own placement path below, even when
			// they also carry an id or another explicit morph key.
			const toPersistKey = getPersistKey(toChild);
			const requestedKey = toPersistKey ? null : explicitKeyFor(toChild);
			if (requestedKey && explicitKeyFor(fromChild) !== requestedKey) {
				if (!triedRowPlacement && fromNode.tagName === 'TBODY') {
					triedRowPlacement = true;
					if (placeTableRows(fromNode, fromChildren, toChildren)) {
						fromChildren = filterNodes(fromNode.childNodes);
						continue;
					}
				}
				const matchingIndex = fromChildren.findIndex(
					(candidate, candidateIndex) => candidateIndex > idx && explicitKeyFor(candidate) === requestedKey
				);
				if (matchingIndex !== -1) {
					fromNode.insertBefore(fromChildren[matchingIndex], fromChild);
					fromChildren = filterNodes(fromNode.childNodes);
					fromChild = fromChildren[idx] || null;
				} else if (toChild) {
					fromNode.insertBefore(toChild.cloneNode(true), fromChild);
					fromChildren = filterNodes(fromNode.childNodes);
					fromChild = fromChildren[idx] || null;
				}
			}

            // Check if either is persist comment/element
            const fromPersistKey = getPersistKey(fromChild);

            // If toChild is persist, check if we already have matching persist in fromChildren
            if (toPersistKey) {
                const existingPersist = fromPersistMap.get(toPersistKey);
                if (existingPersist) {
                    // Already exists, keep old persist (don't insert toChild)
                    idx++;
                    continue;
                }
                // New persist element/comment not in old tree, insert it
                fromNode.insertBefore(toChild.cloneNode(true), fromChild || null);
                fromChildren = filterNodes(fromNode.childNodes);
                idx++;
                continue;
            }

            // If fromChild is persist, keep it (toChild is guaranteed non-persist here)
            if (fromPersistKey) {
                idx++;
                continue;
            }

            if (!fromChild && toChild) {
                fromNode.appendChild(toChild.cloneNode(true));
                fromChildren = filterNodes(fromNode.childNodes);
                idx++;
                continue;
            }

            if (fromChild && !toChild) {
                if (!isPersist(fromChild) && !isPersistComment(fromChild)) {
                    fromChild.remove();
                    fromChildren = filterNodes(fromNode.childNodes);
                    continue; // re-evaluate same idx
                }
                idx++;
                continue;
            }

            if (!fromChild || !toChild) {
                idx++;
                continue;
            }

            const fromKey = fromChild instanceof Element ? keyFor(fromChild) : '';
            const toKey = toChild instanceof Element ? keyFor(toChild) : '';

            if (fromKey && toKey && fromKey === toKey) {
                morphNode(fromChild, toChild, preserveWhitespace);
                idx++;
                continue;
            }

            if (!fromKey && !toKey && fromChild.nodeType === toChild.nodeType) {
                morphNode(fromChild, toChild, preserveWhitespace);
                idx++;
                continue;
            }

            if (!isPersist(fromChild) && !isPersistComment(fromChild)) {
                fromChild.replaceWith(toChild.cloneNode(true));
                fromChildren = filterNodes(fromNode.childNodes);
            }
            idx++;
        }

		restoreDirtyFormState(fromNode, dirtyFormState);
    };

    // A partial refresh may start at a descendant such as <pre><code id="target">.
    morphNode(target, src, !!target.parentElement?.closest('pre'));
}
