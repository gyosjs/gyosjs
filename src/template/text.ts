/**
 * Text Node Processing
 * Handles template string interpolation in text nodes
 */
import { interpolate } from './expression';
import { getScopeFromElement } from '../core/scope-registry';
import { queueReactiveEffect } from './effect-queue';
import { isInIgnoredTree } from '../utils/helpers';

const rawTextContainers = new Set([
	'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'TITLE', 'XMP', 'IFRAME', 'NOEMBED', 'NOFRAMES'
]);

function shouldSkipTextNode(node: Node, root: HTMLElement, scope?: any): boolean {
	let parent = node.parentElement;
	while (parent) {
		if (isInIgnoredTree(parent) || rawTextContainers.has(parent.tagName)) return true;
		if (parent.hasAttribute('*if') || parent.hasAttribute('*for')) return true;
		if (parent === root) break;
		parent = parent.parentElement;
	}
	if (scope !== undefined && node.parentElement) {
		const owner = getScopeFromElement(node.parentElement);
		if (owner && owner !== scope) return true;
	}
	return false;
}

/**
 * Process text nodes with {expression} interpolation
 * 
 * @param el - Root element to process
 * @param scope - Scope object for evaluation
 * 
 * @example
 * // <div>Hello {name}!</div>
 * processTextNodes(div, { name: 'World' })
 */
export function processTextNodes(el: HTMLElement, scope: any): void {
    const walker = document.createTreeWalker(
        el,
        NodeFilter.SHOW_TEXT,
        null
    );

    const nodesToProcess: { node: Text; template: string }[] = [];

    let node: Node | null;
    while ((node = walker.nextNode())) {
        const text = node.textContent || '';
        // Plain SSR text needs no ancestor or scope lookup.
        if (!text.includes('{') || !text.includes('}')) continue;
        if (shouldSkipTextNode(node, el, scope)) continue;
        nodesToProcess.push({ node: node as Text, template: text });
    }

    nodesToProcess.forEach(({ node, template }) => {
        const parent = node.parentElement;
        if (!parent) return;

        queueReactiveEffect(parent, () => {
            // Get scope from nearest parent element with scope
            const currentScope = getScopeFromElement(node.parentElement!) || scope;
            const value = interpolate(template, currentScope);
            if (node.data !== value) node.data = value;
        });
    });
}
