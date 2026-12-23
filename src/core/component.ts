import type { Scope, ScopeDefinition, ComponentContext, WatchOptions } from '../types';
import { effect, untrack } from '../reactivity/signal';
import { getInjector } from './di';
import { parseTemplate } from '../template/parser';
import { hydrationManager, getHydrationStrategy } from './hydration';
import { MountLifetime, registerMountedScope, getMountedScope, getScopeFromElement, scopeCached, getAllMountedScopes } from './scope-registry';
import { makeReactive, markRaw, SCOPE_VERSION } from './reactive';
import { deepEqual, clone, DEBUG, walkerDOM, isInStructuralTemplate, hasUnsafePropertyPath, isInIgnoredTree } from '../utils/helpers';
import { processParse, setMountFunction } from '../template/process';
import { disposeEffects } from '../template/cleanup';
import { cleanupGeneration } from '../template/lifetime';
import { evaluateExpression } from '../template/expression';
import { expressionRuntime } from '../runtime/evaluator';

// Inject mount function into process.ts to handle nested scopes in structural directives
setMountFunction(mountDeclaredScopes);

/**
 * Registry of all scopes
 */
const scopeRegistry = new Map<string, ScopeDefinition>();
const warnedReveals = new WeakSet<Element>();

function diagnoseUnscopedReveals(root: ParentNode): void {
	if (!DEBUG()) return;
	const elements = [...root.querySelectorAll('[g-reveal]')];
	if (root instanceof Element && root.hasAttribute('g-reveal')) elements.unshift(root);
	for (const element of elements) {
		if (warnedReveals.has(element) || isInIgnoredTree(element)
			|| element.closest('[g-scope]') || getScopeFromElement(element as HTMLElement)) continue;
		warnedReveals.add(element);
		console.warn('[Gyos] g-reveal has no owning scope. Add g-scope to its container; global reveal CSS may otherwise hide this content.', element);
	}
}

/**
 * Register a scope
 */
export function scope(name: string | HTMLElement, definition: ScopeDefinition): void {

	if (name instanceof HTMLElement) {
		// Mount scope directly on HTMLElement
		const nameAttr = Math.random().toString(36);
		name.setAttribute('g-scope', nameAttr);
		scopeRegistry.set(nameAttr, definition);
		return;
	}

	scopeRegistry.set(name, definition);
}

function getDepth(el: Element): number {
	let depth = 0;
	while (el.parentElement) {
		depth++;
		el = el.parentElement;
	}
	return depth;
}

/**
 * Mount all scopes in the document
 */
export function mountAll(root?: HTMLElement | Iterable<HTMLElement>): void {
	if (root) {
		const roots = root instanceof HTMLElement ? [root] : Array.from(root);
		roots.forEach(element => mountTree(element));
		return;
	}

	const elements = document.querySelectorAll('[g-scope]');
	const elementsNotScope = walkerDOM(document.body, el => {
		if (Element.prototype.hasAttribute.call(el, 'g-scope')) return false;
		return declaresAutoScope(el);
	});

	// Sort by depth (deepest first)
	const allElements = [...elements, ...elementsNotScope].filter(el => !isInIgnoredTree(el));
	allElements.sort((a, b) => getDepth(b) - getDepth(a));

	// Filter out elements inside structural directives - they will be mounted by structural processor
	allElements.forEach(el => !isInStructuralTemplate(el) && mount(el as HTMLElement));
	diagnoseUnscopedReveals(document.body);
}

// A form control can be named "attributes", "hasAttribute" or "getAttributeNames".
function declaresAutoScope(element: Element): boolean {
	for (const name of Element.prototype.getAttributeNames.call(element)) {
		if (name.startsWith('gd-') || name.startsWith('gm-')) return true;
	}
	return false;
}

function declaresScope(element: Element): boolean {
	return Element.prototype.hasAttribute.call(element, 'g-scope') || declaresAutoScope(element);
}

function mountDeclaredScopes(elements: HTMLElement[]): void {
	const candidates = elements.filter(declaresScope);
	// Child scopes own their subtree before an existing parent scope parses the insertion.
	candidates.sort((a, b) => getDepth(b) - getDepth(a));
	candidates.forEach(element => !isInStructuralTemplate(element) && mount(element));
}

export function mountTree(el: HTMLElement): void {
	if (isInIgnoredTree(el) || !document.body.contains(el)) return;
	mountDeclaredScopes([el, ...walkerDOM(el, element => !isInIgnoredTree(element), NodeFilter.FILTER_REJECT)]);
	diagnoseUnscopedReveals(el);

	if (getMountedScope(el)) return;
	const ownerScope = getScopeFromElement(el);
	if (ownerScope) processParse(el, ownerScope);
}

/**
 * Mount a element with g-scope attribute
 */
export function mount(el: HTMLElement): void {
	// Skip if element not in DOM (happens during structural directive transitions)
	if (!document.body.contains(el)) {
		return;
	}
	if (isInIgnoredTree(el)) return;

	// Check if element removed but still has g-scope (possible in some edge cases)
	getAllMountedScopes().forEach((_, mountedEl) => {
		if (!mountedEl.isConnected) {
			disposeEffects(mountedEl);
		}
	});

	mountScope(el, el.getAttribute('g-scope') || Math.random().toString(36));
}

/**
 * Parse inline scope definition from HTML attribute
 */
function decodeMarkupExpression(value: string): string {
	try { return decodeURIComponent(value); }
	catch { return value; } // Plain expressions may contain a literal % or modulo.
}

function parseInlineScope(scopeStr: string): Scope | undefined {
	// If scopeStr is encode urld, decode it first
	scopeStr = decodeMarkupExpression(scopeStr);

	try {
		// Check if it's an inline object definition (starts with '{')
		const trimmed = scopeStr.trim();
		if (!trimmed.startsWith('{')) {
			return undefined; // Not an inline definition
		}

		const definition = expressionRuntime().parseScope(trimmed);

		DEBUG() && console.log('[GyosJS] Parsed inline scope:', definition);
		return definition;
	} catch (error) {
		DEBUG() && console.error('[GyosJS] Failed to parse inline scope:', error);
		return undefined;
	}
}

function parseAutoScope(el: HTMLElement): Scope {
	const forbidden = [
		"constructor",
		"__proto__",
		"prototype",
		"globalThis",
		"window",
		"document",
		"Function",
		"eval",
		"require",
		"import"
	];
	const evalSample = (expr: string) => {
		if (expr.length === 0) return expr;

		const trimmed = expr.trim();

		if (trimmed.toLocaleLowerCase() === 'true') return true;
		if (trimmed.toLocaleLowerCase() === 'false') return false;

		if (!isNaN(Number(expr)) && trimmed === expr) return Number(expr);

		if (!/^[\[{]/.test(trimmed)) return expr;

		try { return JSON.parse(trimmed) } catch (_) { return expr }
	}
	const attrs = el.attributes;
	let definition: any = {};
	let removeAttrs: string[] = [];
	for (let i = 0; i < attrs.length; i++) {
		const attr = attrs[i];
		const key = attr.name.substring(3).replace(/-([a-z])/g, g => g[1].toUpperCase());
		if (hasUnsafePropertyPath(key.split(':', 1)[0])) {
			removeAttrs.push(attr.name);
			continue;
		}

		// found a gd- attribute and add to definition
		if (attr.name.match(/^gd-.+/)) {
			definition[key] = evalSample(attr.value);
			removeAttrs.push(attr.name);
			continue;
		} 

		// gm-method-name:args:arg2="expression"
		if (attr.name.match(/^gm-.+/)) {
			// If expr is encoded url, decode it first
			const expr = decodeMarkupExpression(attr.value.trim());
			if (forbidden.some(f => expr.includes(f))) {
				DEBUG() && console.log("[GyosJS] Scope mount error: Forbidden expression:", expr);
			}

			const args = key.split(':').slice(1);
			const propName = key.split(':')[0];
			try {
				definition[propName] = expressionRuntime().createMethod(args, expr);
				removeAttrs.push(attr.name);
			} catch (_) {
				DEBUG() && console.log("[GyosJS] Scope mount error: Invalid method expression:", propName);
			}
		}
	}
	removeAttrs.forEach(attr => el.removeAttribute(attr));
	return definition;
}

function belongsToChild(root: HTMLElement, node: Element): boolean {
	for (let child: Element | null = node; child && child !== root; child = child.parentElement) {
		if (getMountedScope(child as HTMLElement) || hydrationManager.isPending(child as HTMLElement) || declaresScope(child)) return true;
	}
	return false;
}

function autoBindModelProp(el: HTMLElement, scope: Scope): void {
	const walker = walkerDOM(el, node => {
		const attrs = node.getAttributeNames();
		return attrs.some(attr => attr.startsWith('g-model'));
	});
	const radioDefaults = new Map<string, string | number>();

	for (const node of walker) {
		if (isInIgnoredTree(node) || belongsToChild(el, node)) continue;
		const attrs = node.attributes;
		const modelAttr = Array.from(attrs).find(attr => attr.name.startsWith('g-model'));
		if (!modelAttr) continue;

		// If prop exists or is nested, skip
		if (modelAttr.value.includes('.')) continue;

		const element = node as HTMLInputElement;
		if (element.type === 'radio') {
			if (modelAttr.value in scope) continue;
			if (!radioDefaults.has(modelAttr.value)) radioDefaults.set(modelAttr.value, '');
			if (element.checked) {
				const value = modelAttr.name.split('.').includes('number')
					? Number(element.value)
					: element.value;
				radioDefaults.set(modelAttr.value, value);
			}
			continue;
		}
		if (modelAttr.value in scope) continue;

		const valueAuto = element.type === 'checkbox' ? element.checked : element.value;
		(scope as any)[modelAttr.value] = valueAuto;
		DEBUG() && console.log(`[g-model] Auto-bound property "${modelAttr.value}" with initial value:`, valueAuto);
	}

	for (const [prop, value] of radioDefaults) {
		if (prop in scope) continue;
		(scope as any)[prop] = value;
		DEBUG() && console.log(`[g-model] Auto-bound radio property "${prop}" with initial value:`, value);
	}
}

function getPersistKey(el: HTMLElement, callback: (key: string) => any | void): any | void {
	if (!el.hasAttribute('g-scope-persist')) return;
	const persistAttr = el.getAttribute('g-scope-persist');
	if (!persistAttr) return;

	if (!(persistAttr.startsWith('{') && persistAttr.endsWith('}'))) 
		return callback(persistAttr);

	const instance = (el as any).parentElement.__gyos_scope__;
	if (!instance) return;

	// extract expression inside {} and evaluate
	return callback(
		evaluateExpression(persistAttr.slice(1, -1), instance, false)
	);
}

function handleDefinition(el: HTMLElement, scopeAttr: string): ScopeDefinition {
	let definition: ScopeDefinition | undefined;
	
	// Resolve persist key with interpolation support
	const cached = getPersistKey(el, persistKey => scopeCached.get(persistKey));
	if (cached) return cached;

	// Try to parse as inline scope first
	definition = parseInlineScope(scopeAttr);

	// If not inline, look up in registry
	if (!definition) definition = scopeRegistry.get(scopeAttr) || {};

	const autoDef = parseAutoScope(el);
	if (typeof definition === 'function') {
		const factory = definition;
		return context => {
			const instance = factory(context);
			if (!instance || typeof instance !== 'object') return instance;
			Object.keys(autoDef).forEach(key => {
				(instance as any)[key] = (autoDef as any)[key];
			});
			autoBindModelProp(el, instance);
			return instance;
		};
	}
	Object.keys(autoDef).forEach(key => {
		(definition as any)[key] = (autoDef as any)[key];
	});

	// Auto properties: g-model bindings
	autoBindModelProp(el, definition);

	return definition;
}

/**
 * Mount a specific scope
 */
function mountScope(el: HTMLElement, scopeAttr: string): void {
	// Check if already mounted
	if (getMountedScope(el) || hydrationManager.isPending(el)) {
		return;
	}

	const definition = handleDefinition(el, scopeAttr);

	// Check hydration strategy
	const hydrationStrategy = getHydrationStrategy(el);
	if (hydrationStrategy) {
		hydrationManager.setup(el, hydrationStrategy, () => {
			if (!document.body.contains(el) || isInIgnoredTree(el)) return;
			mountScopeInternal(el, definition);
		});
		return;
	}

	// Mount immediately
	mountScopeInternal(el, definition);
}

/**
 * Internal mount function
 */
function mountScopeInternal(el: HTMLElement, definition: ScopeDefinition): void {
	const lifetime = new MountLifetime();
	try {
		initializeScope(el, definition, lifetime);
	} catch (error) {
		// A template can fail after registration. Never dispose a newer mount.
		if (lifetime.owns(el)) disposeEffects(el);
		else lifetime.end();
		throw error;
	}
}

function initializeScope(el: HTMLElement, definition: ScopeDefinition, lifetime: MountLifetime): void {
	const generation = cleanupGeneration(el);
	// Create scope instance first (before context, so we can pass it to createContext)
	let instance: any = null;

	if (typeof definition === 'object') {
		instance = makeReactive(definition);
	}

	// Factories receive context before their reactive instance exists. Resolve it
	// when an observer is registered so captured context also works in onMount.
	const context = createContext(el, () => instance, lifetime);

	// If function component, call it now with context
	if (typeof definition === 'function' && !instance) {
		const factoryResult = (definition as Function)(context);
		instance = factoryResult && typeof factoryResult === 'object'
			? makeReactive(factoryResult)
			: factoryResult;
	}

	if (!instance || typeof instance !== 'object') {
		lifetime.end();
		DEBUG() && console.error('[GyosJS] Invalid scope definition for element:', el);
		return;
	}
	if (cleanupGeneration(el) !== generation) {
		lifetime.end();
		return;
	}

	// Setup onUpdate watcher - track all reactive properties
	let templateReady = false;
	if (instance.onUpdate) {
		const version = (instance as any)[SCOPE_VERSION];
		const disposeUpdate = effect(() => {
			if (!version) return;
			// Track version signal - use value in condition so terser won't remove it
			version.value;
			if (templateReady && getMountedScope(el) === instance) instance.onUpdate.call(instance);
		});

		// Store cleanup for unmount
		if (!instance.__gyos_effects__) {
			instance.__gyos_effects__ = [];
		}
		instance.__gyos_effects__.push(disposeUpdate);
	}

	// Attach context methods
	instance.$refs = context.$refs;
	instance.$emit = context.$emit;
	instance.$on = context.$on;
	instance.$watch = context.$watch;
	instance.$effect = context.$effect;
	instance.$inject = context.inject;
	instance.$provide = context.provide;

	// Parse and bind template (portals will be processed inside *if)
	// Pass onMount callback to be called after parsing (or after hydration triggers)
	// Initial template expressions can call cleanup before parsing has finished.
	registerMountedScope(el, instance, lifetime);
	parseTemplate(el, instance, () => {
		if (!lifetime.owns(el)) return;
		templateReady = true;
		// Call lifecycle hook after template is parsed
		if (instance.onMount) {
			try {
				Promise.resolve(instance.onMount.call(instance, context)).catch(console.error);
			} catch (error) {
				console.error('[Component] Error in onMount:', error);
			}
		}
	});

	if (!lifetime.owns(el)) return;

	// Cache instance if g-scope-persist is set (with interpolation support)
	getPersistKey(el, persistKey => {
		if (!scopeCached.has(persistKey)) {
			scopeCached.set(persistKey, instance);
		}
	});
}

// A manually stopped observer should not retain its closure or deep snapshot
// in a long-lived component until the next unmount.
function ownObserver(effects: Array<() => void> | undefined, dispose: (() => void) | undefined): () => void {
	function stop() {
		if (!effects || !dispose) return;
		const index = effects.indexOf(stop);
		if (index !== -1) effects.splice(index, 1);
		const cleanup = dispose;
		effects = undefined;
		dispose = undefined;
		cleanup();
	}
	effects!.push(stop);
	return stop;
}

function createContext(el: HTMLElement, getInstance: () => any, lifetime: MountLifetime): ComponentContext {
	const generation = cleanupGeneration(el);
	const isActive = () => cleanupGeneration(el) === generation && getMountedScope(el) === getInstance();
	const refs: Record<string, HTMLElement> = {};
	const events = new Map<string, Set<Function>>();

	// Find all refs within this scope only
	el.querySelectorAll('[g-ref]').forEach(refEl => {
		if (isInIgnoredTree(refEl) || isInStructuralTemplate(refEl) || belongsToChild(el, refEl)) return;
		const refName = refEl.getAttribute('g-ref');
		if (refName && !hasUnsafePropertyPath(refName)) {
			refs[refName] = refEl as HTMLElement;
		}
	});

	return {
		get signal() { return markRaw(lifetime.signal); },

		inject: <T = any>(key: string): T => {
			const injector = getInjector(el);
			return injector.get(key);
		},

		provide: (key: string, value: any) => {
			const injector = getInjector(el);
			injector.set(key, value);
		},

		$refs: refs,

		$emit: (event: string, ...args: any[]) => {
			const handlers = events.get(event);
			if (handlers) {
				handlers.forEach(handler => {
					try {
						handler(...args)
					} catch (e) {
						DEBUG() && console.error(`[Component] Error in handler for event "${event}":`, e);
					}
				});
			}

			// Also dispatch DOM event
			el.dispatchEvent(new CustomEvent(event, { detail: args }));
		},

		$on: (event: string, handler: Function) => {
			if (!events.has(event)) {
				events.set(event, new Set());
			}
			events.get(event)!.add(handler);

			return () => {
				events.get(event)?.delete(handler);
			};
		},

		$watch: (key: string, handler: Function, options: WatchOptions = {}) => {
			// Watch a reactive property for changes (supports nested paths like 'xxx.count')
			const instance = getInstance();
			if (!instance) {
				DEBUG() && console.warn('[Component] $watch called before instance created');
				return () => { };
			}
			if (!isActive()) return () => {};

			const { immediate = false, deep = false, debounce = 0 } = options;

			let timeoutId: any;
			let active = true;

			if (debounce > 0) {
				// Wrap handler with debounce
				const originalHandler = handler;
				handler = (...args: any[]) => {
					clearTimeout(timeoutId);
					timeoutId = setTimeout(() => {
						timeoutId = undefined;
						if (active) untrack(() => originalHandler.call(instance, ...args));
					}, debounce);
				};
			}

			// Helper to get nested property value
			const getNestedValue = (obj: any, path: string): any => {
				const keys = path.split('.');
				let current = obj;
				for (const k of keys) {
					if (current == null) return undefined;
					current = current[k];
				}
				return current;
			};

			let previousValue: any;
			let initialized = false;

			// Create effect that tracks the property
			const watchEffect = effect(() => {
				// Access the property to track it (supports nested paths)
				const newValue = getNestedValue(instance, key);
				const nextValue = deep && typeof newValue === 'object'
					? clone(newValue)
					: newValue;
				if (initialized && (deep ? deepEqual(previousValue, nextValue) : Object.is(previousValue, nextValue))) return;

				// Advance the baseline before user code and keep its snapshot private.
				const notify = initialized || immediate;
				const oldValue = previousValue;
				previousValue = nextValue;
				initialized = true;
				if (!notify) return;

				untrack(() => {
					const callbackValue = deep && typeof nextValue === 'object' ? clone(nextValue) : nextValue;
					handler.call(instance, callbackValue, oldValue);
				});
			});

			const stopWatching = () => {
				active = false;
				previousValue = undefined;
				clearTimeout(timeoutId);
				timeoutId = undefined;
				watchEffect();
			};

			// Store cleanup for unmount
			if (!isActive()) { stopWatching(); return stopWatching; }
			return ownObserver(instance.__gyos_effects__ ??= [], stopWatching);
		},

		$effect: (fn: () => void | (() => void)) => {
			// Shorthand for effect with auto cleanup on unmount
			const instance = getInstance();
			if (!instance) {
				DEBUG() && console.warn('[Component] $effect called before instance created');
				return () => { };
			}
			if (!isActive()) return () => {};

			const dispose = effect(fn);
			if (!isActive()) { dispose(); return dispose; }

			return ownObserver(instance.__gyos_effects__ ??= [], dispose);
		}
	};
}
