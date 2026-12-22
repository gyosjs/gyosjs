/**
 * Two-Way Binding (g-model)
 * Handles form input binding with optional modifiers (debounce, number, trim, etc.)
 */
import { batch, isSignal, unref } from '../reactivity/signal';
import { evaluateExpression } from './expression';
import { getScopeFromElement } from '../core/scope-registry';
import { DEBUG, hasUnsafePropertyPath, isInIgnoredTree, isInStaticParent } from '../utils/helpers';
import { queueReactiveEffect } from './effect-queue';
import { ensureModelPropertyOwner } from './scope-chain';

interface PendingDraft {
    scope: any;
    attribute: string;
    expression: string;
    type: string;
    value: string;
    deadline: number;
}

interface ModelDraft extends PendingDraft {
    owner: Element;
    editedAt?: number;
    selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none' };
}

const pendingDrafts = new Map<HTMLElement, PendingDraft>();
const pendingUpdates = new WeakMap<Element, () => void>();
const radioModels = new WeakMap<HTMLElement, () => void>();

// A dynamic :value can change without the selected model changing.
export function syncRadioModel(element: HTMLElement): void {
    radioModels.get(element)?.();
}

function writeControl(input: HTMLInputElement, value: unknown): void {
    if (input.type === 'checkbox' || input.type === 'radio') {
        const checked = input.type === 'checkbox' ? !!value : String(value) === input.value;
        if (input.checked !== checked) input.checked = checked;
        return;
    }
    const text = value == null ? '' : String(value);
    if (input.value !== text) input.value = text;
}
let restoringDrafts: Map<HTMLElement, ModelDraft> | undefined;

export function flushFormModels(form: HTMLFormElement): void {
    batch(() => {
        for (const control of Array.from(form.elements)) pendingUpdates.get(control)?.();
    });
}

export function captureModelDrafts(target: HTMLElement): Map<HTMLElement, ModelDraft> | undefined {
    if (pendingDrafts.size === 0) return;
    const captured = new Map<HTMLElement, ModelDraft>();
    for (const [element, draft] of pendingDrafts) {
        if (!target.contains(element)) continue;
        const owner = element.closest('[g-scope]');
        // Only transfer edits within a scope that lives outside the swap.
        const field = element as HTMLInputElement | HTMLTextAreaElement;
        if (!owner || target.contains(owner) || field.type !== draft.type || field.value !== draft.value) continue;
        const selection = field.ownerDocument.activeElement === field && field.selectionStart !== null && field.selectionEnd !== null
            ? { start: field.selectionStart, end: field.selectionEnd, direction: field.selectionDirection ?? 'none' }
            : undefined;
        captured.set(element, { ...draft, owner, selection });
    }
    return captured;
}

// The swap removes model listeners before awaiting incoming scripts. Record
// actual input events in that gap, ignoring writes made by the morph itself.
export function trackDraftEdits(target: HTMLElement, drafts: Map<HTMLElement, ModelDraft> | undefined): (() => void) | undefined {
    if (!drafts?.size) return;
    const record = (event: Event) => {
        const field = event.target as HTMLInputElement;
        const draft = drafts.get(field);
        if (!draft || field.type !== draft.type) return;
        draft.value = field.value;
        draft.editedAt = Date.now();
        draft.selection = undefined;
    };
    target.addEventListener('input', record, true);
    return () => target.removeEventListener('input', record, true);
}

export function mountWithModelDrafts(drafts: Map<HTMLElement, ModelDraft> | undefined, mount: () => void): void {
    const previous = restoringDrafts;
    restoringDrafts = drafts;
    try { mount(); }
    finally { restoringDrafts = previous; }
}

/**
 * Parse path kiểu:
 *  - "user.name"
 *  - "list[0].title"
 *  - "a.b[10].c[2].d"
 */
function parsePath(path: string): Array<string | number> {
    const tokens: Array<string | number> = [];
    const re = /[^.[\]]+|\[(\d+)\]/g;
    let match: RegExpExecArray | null;

    while ((match = re.exec(path))) {
        if (match[1] !== undefined) {
            // là index trong []
            tokens.push(Number(match[1]));
        } else {
            // là tên key bình thường
            tokens.push(match[0]);
        }
    }

    return tokens;
}

/**
 * Set property on scope (supports nested paths, signals, and array indexes)
 * 
 * @param scope - Scope object (hoặc signal bọc object)
 * @param path  - Property path (e.g., "user.name", "items[3].title")
 * @param value - Value to set
 */
function setProperty(scope: any, path: string, value: any): void {
	if (hasUnsafePropertyPath(path)) return;
    const parts = parsePath(path);
    if (parts.length === 0) return;

    let obj = scope;

    // nếu scope là signal thì unwrap
    if (isSignal(obj)) {
        obj = obj.value;
    }

    // đi tới thằng cha của key cuối
    for (let i = 0; i < parts.length - 1; i++) {
        const key = parts[i] as any;
        let next = obj[key];

        // nếu là signal ở giữa thì unwrap
        if (isSignal(next)) {
            next = next.value;
        }

        obj = next;
    }

    const lastKey = parts[parts.length - 1] as any;
    const current = obj[lastKey];

    if (isSignal(current)) {
        current.value = value;
    } else {
        obj[lastKey] = value;
    }
}

/**
 * Process g-model directive for two-way data binding
 * 
 * Supports modifiers:
 * - debounce.300: Debounce input with custom delay
 * - number: Convert value to number
 * - trim: Trim whitespace
 * 
 * @param el - Root element to process
 * @param scope - Scope object for evaluation
 * 
 * @example
 * <input g-model="name">
 * <input g-model.debounce.500="search">
 * <input g-model.number="age">
 * <input type="checkbox" g-model="accepted">
 */
export function processModel(element: HTMLElement, scope: any, root: HTMLElement): void {
	if (isInIgnoredTree(element)) return;

    // Skip if inside g-static parent
    if (isInStaticParent(element, root)) return;

    const attrs = Array.from(element.attributes);

    // Find g-model attribute (with or without modifiers)
    const modelAttr = attrs.find(attr => attr.name.startsWith('g-model'));
    if (!modelAttr) return;

    const inputElement = element as HTMLInputElement;

    // Parse attribute name for modifiers: g-model.debounce.500
    const attrParts = modelAttr.name.split('.');
    const modifiers = attrParts.slice(1); // ['debounce', '500']
    const expr = modelAttr.value; // The actual expression like "searchQuery"

    // Check for debounce modifier
    const hasDebounce = modifiers.includes('debounce');
    let debounceMs = 300; // default
    if (hasDebounce) {
        // Find numeric modifier after 'debounce'
        const numericModifier = modifiers.find(m => /^\d+$/.test(m));
        if (numericModifier) {
            debounceMs = parseInt(numericModifier);
        }
    }

    DEBUG() && console.log('[g-model] Expression:', expr, 'Modifiers:', modifiers, 'Debounce:', debounceMs);

    // Get current scope from element
    const currentScope = getScopeFromElement(element) || scope;
	const modelParts = parsePath(expr);
	if (typeof modelParts[0] === 'string') ensureModelPropertyOwner(currentScope, modelParts[0]);

    // Set initial value (no pipes in v-model)
    let modelValue = unref(evaluateExpression(expr, currentScope, false));
    const capturedDraft = restoringDrafts?.get(element);
    restoringDrafts?.delete(element);
    const draft = capturedDraft && capturedDraft.scope === currentScope && capturedDraft.owner === element.closest('[g-scope]')
        && capturedDraft.attribute === modelAttr.name && capturedDraft.expression === expr && capturedDraft.type === inputElement.type
        ? capturedDraft : undefined;
    if (draft) {
        if (inputElement.value !== draft.value) inputElement.value = draft.value;
        if (draft.selection && inputElement.ownerDocument.activeElement === inputElement && (
            inputElement.selectionStart !== draft.selection.start || inputElement.selectionEnd !== draft.selection.end ||
            inputElement.selectionDirection !== draft.selection.direction
        )) {
            inputElement.setSelectionRange(draft.selection.start, draft.selection.end, draft.selection.direction);
        }
    } else {
        writeControl(inputElement, modelValue);
    }

    // Debounce helper
    let timeoutId: any;
    const debouncedUpdate = (value: any, deadline?: number) => {
        const rawValue = value;
        if (modifiers.includes('number')) value = Number(value);
        if (modifiers.includes('trim') && typeof value === 'string') value = value.trim();

        if (hasDebounce) {
            clearTimeout(timeoutId);
            const due = deadline ?? Date.now() + debounceMs;
            if (typeof rawValue === 'string' && (element instanceof HTMLTextAreaElement ||
                (element instanceof HTMLInputElement && !['radio', 'checkbox', 'file'].includes(element.type)))) {
                pendingDrafts.set(element, { scope: currentScope, attribute: modelAttr.name, expression: expr, type: inputElement.type, value: rawValue, deadline: due });
            }
            const commit = () => {
                clearTimeout(timeoutId);
                pendingUpdates.delete(element);
                pendingDrafts.delete(element);
                timeoutId = undefined;
                if (inputElement.type === 'radio' && !inputElement.checked) return;
                setProperty(currentScope, expr, value);
            };
            pendingUpdates.set(element, commit);
            timeoutId = setTimeout(commit, Math.max(0, due - Date.now()));
        } else {
            setProperty(currentScope, expr, value);
        }
    };

    const eventInput = (e: Event) => {
        const target = e.target as HTMLInputElement;
        if (target.type === 'radio' && !target.checked) return;
        const value = target.type === 'checkbox' ? target.checked : target.value;
        debouncedUpdate(value);
    };

    // Listen to input events
    inputElement.addEventListener('input', eventInput);

    // Options can arrive after mount, including through nested *for branches.
    // Reconcile the current model without dispatching a synthetic input event.
    let options: MutationObserver | undefined;
    if (element instanceof HTMLSelectElement && !element.multiple) {
        options = new MutationObserver(() => {
            if (!pendingUpdates.has(element)) writeControl(inputElement, modelValue);
        });
        options.observe(element, { childList: true, subtree: true, characterData: true, attributeFilter: ['value'] });
    }
    if (inputElement.type === 'radio' && element.hasAttribute(':value')) {
        radioModels.set(element, () => writeControl(inputElement, modelValue));
    }

    const cleanupInput = () => {
        options?.disconnect();
        radioModels.delete(element);
		inputElement.removeEventListener('input', eventInput);
		pendingUpdates.delete(element);
		pendingDrafts.delete(element);
		if (timeoutId) {
			clearTimeout(timeoutId);
			timeoutId = undefined;
		}
	};

    if (draft) debouncedUpdate(draft.value, draft.editedAt === undefined ? draft.deadline : draft.editedAt + debounceMs);

    // Update view when model changes
    queueReactiveEffect(element, () => {
        // Subscribe even while preserving the in-progress edit across moves
        // and compatible morphs. Its original debounce deadline still applies.
        modelValue = unref(evaluateExpression(expr, currentScope, false));
        if (!pendingDrafts.has(element)) writeControl(inputElement, modelValue);
    });

    // Store cleanup function
    if (!(element as any).__gyos_effects__) {
        (element as any).__gyos_effects__ = [];
    }
    (element as any).__gyos_effects__.push(cleanupInput);

    // Remove the attribute after processing
    element.removeAttribute(modelAttr.name);
}
