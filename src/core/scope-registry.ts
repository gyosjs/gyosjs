import { hydrationManager } from './hydration';

/**
 * Scope Registry
 * Manages mounted scope instances
 * Extracted to avoid circular dependencies
 */

/**
 * Registry of mounted scope instances
 */
const mountedScopes = new Map<HTMLElement, any>();

// A cached or shared scope object can outlive a mount. Key lifetimes by host.
const lifetimes = new WeakMap<HTMLElement, MountLifetime>();

export function getMountLifetime(el: HTMLElement): MountLifetime | undefined {
	return lifetimes.get(el);
}

export class MountLifetime {
	private controller?: AbortController;
	private ended = false;
	// Lazily allocated. Two hosts may share one reactive instance.
	observers?: Array<() => void>;

	get signal(): AbortSignal {
		if (!this.controller) {
			this.controller = new AbortController();
			if (this.ended) this.controller.abort();
		}
		return this.controller.signal;
	}

	end(): void {
		if (this.ended) return;
		// A disposer can stop another observer. Detach the list before running it.
		const pending = this.observers?.splice(0);
		this.observers = undefined;
		pending?.forEach(dispose => {
			try {
				dispose();
			} catch (error) {
				console.error('[Component] Error cleaning up effect:', error);
			}
		});
		this.ended = true;
		this.controller?.abort();
	}

	owns(el: HTMLElement): boolean {
		return getMountLifetime(el) === this;
	}
}

/**
 * Cache of mounted scopes by name
 */
export const scopeCached = new Map<string, any>();

/**
 * Register a mounted scope
 */
export function registerMountedScope(el: HTMLElement, instance: any, lifetime: MountLifetime): void {
	mountedScopes.set(el, instance);
	lifetimes.set(el, lifetime);
}

/**
 * Get mounted scope instance
 */
export function getMountedScope(el: HTMLElement): any {
	return mountedScopes.get(el);
}

/**
 * Get all mounted scopes
 */
export function getAllMountedScopes(): Map<HTMLElement, any> {
	return mountedScopes;
}

/**
 * Unmount a scope
 * Handles effect cleanup, lifecycle hooks, and registry removal
 */
export function unmountScope(el: HTMLElement): void {
	let instance = mountedScopes.get(el);

	if (!instance) return;
	// A hook may call cleanup again; each mount is disposed at most once.
	mountedScopes.delete(el);
	const lifetime = getMountLifetime(el);
	lifetimes.delete(el);
	lifetime?.end();

	// Call lifecycle hook
	if (instance.onUnmount) {
		try {
			instance.onUnmount.call(instance);
		} catch (error) {
			console.error('[Component] Error in onUnmount:', error);
		}
	}

	// A synchronous abort listener or hook may already have remounted the host.
	if (!mountedScopes.has(el)) (el as any).__gyos_scope__ = null;
}

/**
 * Get scope from element or nearest parent (lazy lookup)
 * More efficient than pre-setting on all descendants
 */
export function getScopeFromElement(element: HTMLElement, pendingOwner: unknown = null): any {
	let current: HTMLElement | null = element;
	while (current) {
		if (hydrationManager.isPending(current)) return pendingOwner;
		if ((current as any).__gyos_scope__) {
			return (current as any).__gyos_scope__;
		}
		current = current.parentElement;
	}
	return null;
}

// A deferred island owns its template even before its instance exists.
const deferredOwner = Symbol();
export function belongsToAnotherScope(element: HTMLElement, scope: any): boolean {
	const owner = getScopeFromElement(element, deferredOwner);
	return Boolean(owner && owner !== scope);
}

/**
 * Unmount all child scopes of a given element
 */
export function unmountChildScopes(element: HTMLElement): void {
	mountedScopes.forEach((_, mountedEl) => {
		if (element.contains(mountedEl) && element !== mountedEl) {
			unmountScope(mountedEl);
		}
	});
}
