/**
 * Reactive Signal System
 * 
 * Core reactivity implementation using signals pattern.
 * Signals are reactive primitives that automatically track dependencies
 * and notify subscribers when values change.
 * 
 * Features:
 * - Fine-grained reactivity
 * - Automatic dependency tracking
 * - Batched updates
 * - Effect cleanup
 * - Computed signals (lazy & cached)
 * 
 * @example Basic usage
 * ```javascript
 * const count = Gyos.signal(0);
 * 
 * Gyos.effect(() => {
 *   console.log('Count:', count.value); // Auto re-runs when count changes
 * });
 * 
 * count.value++; // Triggers effect
 * ```
 */

import type { Signal, Computed, SignalOptions } from '../types';
import { DEBUG, DEBUG_VERBOSE } from "../utils/helpers";

/**
 * Current effect being tracked
 */
type Observer = (() => void) & {
	__dependencies?: Set<Set<Observer>>;
	__versions?: Map<ReactiveSource, number>;
	__presence?: Map<PresenceTracker, PresenceRead>;
	__invalidate?: boolean;
	__subscribe?: boolean;
};

interface ReactiveSource {
	subscribers: Set<Observer>;
	version: number;
	refresh?: () => void;
}

let currentEffect: Observer | null = null;
// Dormant computed chains only need pull validation after an actual write.
let writeVersion = 0;

function track(source: ReactiveSource): void {
	if (!currentEffect) return;
	// Unobserved computed values retain versions for pull-based validation, but
	// must not leave a strong subscription from a long-lived source to themselves.
	if (currentEffect.__subscribe !== false) {
		source.subscribers.add(currentEffect);
		currentEffect.__dependencies?.add(source.subscribers);
	}
	currentEffect.__versions?.set(source, source.version);
}

class ComputedSubscribers extends Set<Observer> {
	constructor(private activate: () => void, private deactivate: () => void) { super(); }
	add(observer: Observer): this {
		const empty = this.size === 0;
		super.add(observer);
		if (empty) this.activate();
		return this;
	}
	delete(observer: Observer): boolean {
		const removed = super.delete(observer);
		if (removed && this.size === 0) this.deactivate();
		return removed;
	}
}

function dependenciesChanged(versions: Map<ReactiveSource, number>): boolean {
	return untrack(() => {
		for (const [source, version] of versions) {
			source.refresh?.();
			if (source.version !== version) return true;
		}
		return false;
	});
}

// Invalidate derived caches synchronously; only user effects are deferred.
function notifySubscribers(subscribers: Set<Observer>): void {
	for (const sub of Array.from(subscribers)) {
		if (sub.__invalidate) sub();
		else if (isBatching) batchedEffects.add(sub);
		else queueEffect(sub);
	}
}

// Array methods can check thousands of indices, including holes. Keep one
// dependency per observer and target, with only the keys read on this run.
export class PresenceTracker {
	private readonly subscribers = new Set<Observer>();
	revision = 0;

	constructor(readonly target: object) {}

	read(key: string, present: boolean): void {
		if (!currentEffect) return;
		const reads = currentEffect.__presence ??= new Map();
		let read = reads.get(this);
		if (!read) {
			read = new PresenceRead(this, this.subscribers);
			reads.set(this, read);
			track(read);
		}
		read.record(key, present);
	}

	changed(): void {
		this.revision++;
		writeVersion++;
		notifySubscribers(this.subscribers);
	}
}

class PresenceRead implements ReactiveSource {
	private keys?: Map<string, boolean>;
	private indices?: boolean[];
	version = 0;
	private checked: number;

	constructor(private tracker: PresenceTracker, readonly subscribers: Set<Observer>) {
		this.checked = tracker.revision;
		if (Array.isArray(tracker.target)) this.indices = [];
	}

	record(key: string, present: boolean): void {
		// Native map/filter visit indices in order. Avoid a Map entry per hole.
		if (this.indices) {
			const index = Number(key);
			if (index >= 0 && index <= this.indices.length && Number.isInteger(index) && String(index) === key) {
				this.indices[index] = present;
				return;
			}
		}
		(this.keys ??= new Map()).set(key, present);
	}

	refresh(): void {
		if (this.checked === this.tracker.revision) return;
		this.checked = this.tracker.revision;
		if (this.indices) {
			for (let i = 0; i < this.indices.length; i++) {
				if ((i in this.tracker.target) !== this.indices[i]) {
					this.version++;
					return;
				}
			}
		}
		if (!this.keys) return;
		for (const [key, present] of this.keys) {
			if (Reflect.has(this.tracker.target, key) !== present) {
				this.version++;
				break;
			}
		}
	}
}

// Simple counter for debug-friendly IDs
let signalIdCounter = 0;

const WARN_SUBSCRIBERS = () => typeof window !== 'undefined' && (window as any).GYOS_DEBUG_WARN_SUBSCRIBERS;
const SUBSCRIBER_WARN_THRESHOLD = 200;

function formatDebugLabel(id: number, label?: string): string {
	return label ? `#${id} ${label}` : `#${id}`;
}

/**
 * Effect execution tracking
 */
const runningEffects = new Set<() => void>();
let effectDepth = 0;

/**
 * Effect queue to prevent infinite loops
 */
let effectQueue = new Set<Observer>();
let flushScheduled = false;
let isFlushingQueue = false;
// A nested batch may settle an observer still waiting in an outer snapshot.
const pendingDrains: Set<Observer>[] = [];

function scheduleFlush(): void {
	if (flushScheduled || isFlushingQueue || effectDepth || !effectQueue.size) return;
	flushScheduled = true;
	queueMicrotask(flushEffectQueue);
}

/**
 * Flush effect queue
 */
function flushEffectQueue() {
	flushScheduled = false;
	if (effectQueue.size === 0 || isFlushingQueue) return;

	isFlushingQueue = true;
	const effects = effectQueue;
	effectQueue = new Set();
	pendingDrains.push(effects);
	try {
		for (const fn of effects) {
			if (!runningEffects.has(fn)) {
				try {
					fn();
				} catch (error) {
					console.error('[Signal] Error in queued effect:', error);
				}
			}
		}
	} finally {
		pendingDrains.pop();
		isFlushingQueue = false;
		// Writes during delivery belong to a subsequent microtask.
		scheduleFlush();
	}
}

/**
 * Queue an effect for execution in next microtask
 * Prevents cascading updates and infinite loops
 */
function queueEffect(effect: () => void) {
	effectQueue.add(effect);
	scheduleFlush();
}

/**
 * Effects to run after batch
 */
let batchedEffects = new Set<Observer>();
let isBatching = false;
let batchId = 0;

/**
 * Create a reactive signal
 * 
 * Signals are reactive primitives that track dependencies automatically.
 * When a signal's value changes, all dependent effects are re-run.
 * 
 * @param initialValue - Initial value of the signal
 * @param debugOrOptions - Optional debug label or options (debugLabel, equals comparator)
 * @returns Signal object with reactive value getter/setter
 * 
 * @example
 * ```javascript
 * const count = Gyos.signal(0);
 * const labeled = Gyos.signal(0, 'counter');
 * const customEq = Gyos.signal({ x: 1 }, { equals: (a,b) => a.x === b.x, debugLabel: 'point' });
 * 
 * // Read value (tracks dependency if inside effect)
 * console.log(count.value); // 0
 * console.log(count());     // 0 (shorthand, same as .value)
 * 
 * // Write value (notifies subscribers)
 * count.value = 1;
 * count(2);                // Shorthand setter
 * 
 * // Peek without tracking
 * console.log(count.peek); // 2
 * 
 * // Update with function
 * count.update(n => n + 1);
 * 
 * // Subscribe to changes
 * const unsubscribe = count.subscribe(() => {
 *   console.log('Changed:', count.value);
 * });
 * ```
 */
export function signal<T>(initialValue: T, debugOrOptions?: string | SignalOptions<T>): Signal<T> {
	const debugLabel = typeof debugOrOptions === 'string' ? debugOrOptions : debugOrOptions?.debugLabel;
	const equals = typeof debugOrOptions === 'object' && debugOrOptions?.equals ? debugOrOptions.equals : Object.is;
	const debugId = ++signalIdCounter;
	let value = initialValue;
	const subscribers = new Set<Observer>();
	const source: ReactiveSource = { subscribers, version: 0 };
	let warnedSubscribers = false;

	const read = () => {
		// Track dependency
		if (currentEffect) {
			const wasSubscribed = subscribers.has(currentEffect);
			track(source);
			if (!wasSubscribed && subscribers.has(currentEffect)) {

				if (DEBUG_VERBOSE()) {
					console.log('[Signal]', formatDebugLabel(debugId, debugLabel), 'Added subscriber, total:', subscribers.size);
				}
				if (!warnedSubscribers && WARN_SUBSCRIBERS() && DEBUG() && subscribers.size >= SUBSCRIBER_WARN_THRESHOLD) {
					console.warn('[Signal]', formatDebugLabel(debugId, debugLabel), 'subscriber count high:', subscribers.size);
					warnedSubscribers = true;
				}
			}
		}
		return value;
	};

	const write = (newValue: T) => {
		// Skip notify if comparator says no change
		if (equals(value, newValue)) return;

		// For objects/arrays, check if it's actually the same reference
		// Deep equality is expensive, let user handle it
		value = newValue;
		source.version++;
		writeVersion++;

		DEBUG_VERBOSE() && console.log('[Signal]', formatDebugLabel(debugId, debugLabel), 'Value changed to:', newValue);

		notify();
	};

	const notify = () => {
		DEBUG_VERBOSE() && console.log('[Signal]', formatDebugLabel(debugId, debugLabel), 'Notifying', subscribers.size, 'subscribers');

		notifySubscribers(subscribers);
	};

	// Create callable signal (like Angular/SolidJS)
	// Call without args = read, call with arg = write
	const callable = function (newValue?: T) {
		if (arguments.length === 0) {
			return read();
		} else {
			write(newValue!);
			return newValue!;
		}
	} as any;

	// Add properties to callable function
	Object.defineProperties(callable, {
		value: {
			get: read,
			set: write,
			enumerable: true,
			configurable: true
		},
		peek: {
			get: () => value,
			enumerable: true,
			configurable: true
		},
		update: {
			value: function (fn: (value: T) => T) {
				write(fn(value));
			},
			enumerable: true,
			configurable: true
		},
		subscribe: {
			value: function (fn: () => void) {
				let active = true;
				let deliveredVersion = source.version;
				const callback = () => {
					// A nested batch can deliver a write already captured by a flush.
					if (!active || deliveredVersion === source.version) return;
					deliveredVersion = source.version;
					runningEffects.add(callback);
					try {
						untrack(fn);
					} finally {
						runningEffects.delete(callback);
					}
				};
				subscribers.add(callback);
				return () => {
					active = false;
					subscribers.delete(callback);
					effectQueue.delete(callback);
					batchedEffects.delete(callback);
				};
			},
			enumerable: true,
			configurable: true
		},
		__gyos_signal__: {
			value: true,
			enumerable: true,
			configurable: true
		},
		__gyos_debug_id__: {
			value: debugId,
			enumerable: false
		},
		__gyos_debug_label__: {
			value: debugLabel,
			enumerable: false
		},
		__gyos_equals__: {
			value: equals,
			enumerable: false
		}
	});

	return callable;
}

/**
 * Create a computed signal (derived/memoized value)
 * 
 * Computed signals automatically re-compute when their dependencies change.
 * The computation is lazy (only runs when value is read) and cached.
 * 
 * @param fn - Computation function (should be pure)
 * @returns Computed signal (read-only)
 * 
 * @example
 * ```javascript
 * const count = Gyos.signal(5);
 * const doubled = Gyos.computed(() => count.value * 2);
 * 
 * console.log(doubled.value); // 10
 * console.log(doubled());     // 10 (callable shorthand)
 * 
 * count.value = 10;
 * console.log(doubled.value); // 20 (auto-updated)
 * console.log(doubled());     // 20 (callable)
 * ```
 * 
 * @example With multiple dependencies
 * ```javascript
 * const firstName = Gyos.signal('John');
 * const lastName = Gyos.signal('Doe');
 * const fullName = Gyos.computed(() => `${firstName.value} ${lastName.value}`);
 * 
 * console.log(fullName());    // "John Doe"
 * ```
 */
export function computed<T>(fn: () => T): Computed<T> {
	let value: T;
	let isDirty = true;
	let isFirstRun = true;
	let computing = false;
	let checkedVersion = -1;
	let invalidatedInBatch = -1;
	const dependencies = new Set<Set<Observer>>();
	const versions = new Map<ReactiveSource, number>();
	const subscribers = new ComputedSubscribers(() => {
		invalidate.__subscribe = true;
		// The read preceding this subscription already refreshed the cache.
		// Reconnect the whole upstream chain when a consumer starts observing.
		for (const dependency of versions.keys()) {
			dependency.subscribers.add(invalidate);
			dependencies.add(dependency.subscribers);
		}
	}, () => {
		invalidate.__subscribe = false;
		dependencies.forEach(dependency => dependency.delete(invalidate));
		dependencies.clear();
	});
	const source: ReactiveSource = { subscribers, version: 0, refresh: () => compute() };
	const invalidate: Observer = () => {
		// A later batched write must also move already queued consumers into
		// the batch, even when an earlier ordinary write dirtied this cache.
		// Shared paths only propagate once until a read refreshes this node.
		if (isDirty && (!isBatching || invalidatedInBatch === batchId)) return;
		if (isBatching) invalidatedInBatch = batchId;
		isDirty = true;
		notifySubscribers(subscribers);
	};
	invalidate.__invalidate = true;
	invalidate.__subscribe = false;
	invalidate.__dependencies = dependencies;
	invalidate.__versions = versions;

	const compute = () => {
		if (!isDirty && !isFirstRun && (subscribers.size > 0 || checkedVersion === writeVersion)) return;
		if (computing) throw new Error('[Computed] Circular dependency');
		computing = true;
		const previousEffect = currentEffect;
		try {
			// A dirty upstream computed may still resolve to its previous value.
			if (!isFirstRun && !dependenciesChanged(versions)) {
				isDirty = false;
				return;
			}
			dependencies.forEach(dependency => dependency.delete(invalidate));
			dependencies.clear();
			versions.clear();
			invalidate.__presence?.clear();
			currentEffect = invalidate;
			const nextValue = fn();
			if (isFirstRun || !Object.is(value, nextValue)) {
				value = nextValue;
				source.version++;
			}
			isFirstRun = false;
			isDirty = false;
		} catch (error) {
			// Preserve error isolation and the last successful value.
			console.error('[Computed] Error in computation:', error);
			isDirty = false;
		} finally {
			currentEffect = previousEffect;
			computing = false;
			checkedVersion = writeVersion;
		}
	};

	const read = () => {
		compute();
		track(source);
		return value;
	};

	// Create callable computed (read-only)
	const callable = function () {
		return read();
	} as any;

	// Add properties
	Object.defineProperties(callable, {
		value: {
			get: read,
			enumerable: true,
			configurable: true
		},
		peek: {
			get: () => {
				compute();
				return value;
			},
			enumerable: true,
			configurable: true
		},
		subscribe: {
			value: function (fn: () => void) {
				// Establish dependencies even if subscribe() is the first access.
				let first = true;
				return effect(() => {
					read();
					if (!first) untrack(fn);
					first = false;
				});
			},
			enumerable: true,
			configurable: true
		},
		__gyos_computed__: {
			value: true
		},
	});

	return callable;
}

/**
 * Create an effect (side effect that runs when dependencies change)
 * 
 * Effects are functions that run immediately and re-run whenever their
 * reactive dependencies change. Used for side effects like DOM updates,
 * logging, or API calls.
 * 
 * @param fn - Effect function (can return cleanup function)
 * @returns Cleanup function to stop the effect
 * 
 * @example Basic effect
 * ```javascript
 * const count = Gyos.signal(0);
 * 
 * const stop = Gyos.effect(() => {
 *   console.log('Count is:', count.value);
 * });
 * 
 * count.value = 1; // Logs: "Count is: 1"
 * stop(); // Stop watching
 * ```
 * 
 * @example Effect with cleanup
 * ```javascript
 * const id = Gyos.signal(1);
 * 
 * Gyos.effect(() => {
 *   const controller = new AbortController();
 *   
 *   fetch(`/api/user/${id.value}`, { signal: controller.signal })
 *     .then(res => res.json())
 *     .then(data => console.log(data));
 *   
 *   // Cleanup: abort fetch when id changes
 *   return () => controller.abort();
 * });
 * ```
 */
export function effect(fn: () => void | (() => void)): () => void {
	let cleanup: (() => void) | undefined;
	const dependencies = new Set<Set<Observer>>();
	const versions = new Map<ReactiveSource, number>();
	let active = true;
	let initialized = false;

	const execute: Observer = () => {
		if (!active) return;
		if (initialized && !dependenciesChanged(versions)) return;

		// Prevent recursive execution - if already running, skip
		if (runningEffects.has(execute)) {
			DEBUG() && console.warn('[Effect] Skipped recursive execution');
			return;
		}

		// Mark as running
		runningEffects.add(execute);
		effectDepth++;

		// Remove this effect from all its dependencies BEFORE running
		dependencies.forEach(depSet => {
			depSet.delete(execute);
		});

		DEBUG() && console.log('[Effect] Cleaned up dependencies, count:', dependencies.size);

		dependencies.clear();
		versions.clear();
		execute.__presence?.clear();

		// Clean up previous run
		if (cleanup) {
			const previousCleanup = cleanup;
			cleanup = undefined;
			try {
				untrack(previousCleanup);
			} catch (error) {
				console.error('[Effect] Error in cleanup:', error);
			}
		}

		// Track this effect
		const prevEffect = currentEffect;
		currentEffect = execute;

		// Store dependencies for cleanup
		execute.__dependencies = dependencies;
		execute.__versions = versions;

		try {
			// The previous cleanup can dispose this effect before the next run.
			if (active) {
				const nextCleanup = fn();
				cleanup = typeof nextCleanup === 'function' ? nextCleanup : undefined;
			}
		} catch (error) {
			console.error('[Effect] Error in effect:', error);
			// Don't throw - allow other effects to continue
		} finally {
			initialized = true;
			currentEffect = prevEffect;
			// stop() may have been called inside fn, before its cleanup was returned
			// or before later reads registered more dependencies.
			if (!active) {
				dependencies.forEach(dependency => dependency.delete(execute));
				dependencies.clear();
				versions.clear();
				execute.__presence?.clear();
				effectQueue.delete(execute);
				batchedEffects.delete(execute);
				const finalCleanup = cleanup;
				cleanup = undefined;
				if (finalCleanup) {
					try { untrack(finalCleanup); }
					catch (error) { console.error('[Effect] Error in final cleanup:', error); }
				}
			}
			effectDepth--;
			runningEffects.delete(execute);

			// Flush queue when we're back to top level
			scheduleFlush();
		}
	};

	// Run immediately
	execute();

	// Return cleanup function
	return () => {
		if (!active) return;
		active = false;
		effectQueue.delete(execute);
		batchedEffects.delete(execute);

		// Remove from all dependencies
		dependencies.forEach(depSet => {
			depSet.delete(execute);
		});
		dependencies.clear();
		versions.clear();
		execute.__presence?.clear();

		if (cleanup) {
			const finalCleanup = cleanup;
			cleanup = undefined;
			try {
				untrack(finalCleanup);
			} catch (error) {
				console.error('[Effect] Error in final cleanup:', error);
			}
		}
	};
}

/**
 * Batch multiple updates into a single render
 * 
 * Prevents multiple re-renders when updating multiple signals.
 * All effects are collected and run once after the batch completes.
 * 
 * @param fn - Function containing multiple signal updates
 * 
 * @example Without batch (3 renders)
 * ```javascript
 * const a = Gyos.signal(1);
 * const b = Gyos.signal(2);
 * const c = Gyos.signal(3);
 * 
 * Gyos.effect(() => {
 *   console.log('Sum:', a.value + b.value + c.value);
 * });
 * 
 * a.value = 10; // Render 1
 * b.value = 20; // Render 2
 * c.value = 30; // Render 3
 * ```
 * 
 * @example With batch (1 render)
 * ```javascript
 * Gyos.batch(() => {
 *   a.value = 10;
 *   b.value = 20;
 *   c.value = 30;
 * }); // Single render with all values updated
 * ```
 */
export function batch(fn: () => void): void {
	if (isBatching) {
		fn();
		return;
	}

	isBatching = true;
	batchId++;

	try {
		fn();
	} catch (error) {
		console.error('[Batch] Error in batched operations:', error);
		throw error;
	} finally {
		isBatching = false;

		if (batchedEffects.size) flushBatch();
	}
}

function flushBatch(): void {
	const effects = batchedEffects;
	batchedEffects = new Set();
	pendingDrains.push(effects);
	try {
		for (const effect of effects) {
			// Claim the pending notification before invoking user code. A later
			// self-write must not be delivered by a stale outer iteration.
			for (let i = 0; i < pendingDrains.length - 1; i++) pendingDrains[i].delete(effect);
			// A running effect can only observe this write after it unwinds.
			if (runningEffects.has(effect)) {
				queueEffect(effect);
				continue;
			}
			// This batch also settles any earlier queued write to this observer.
			effectQueue.delete(effect);
			try {
				effect();
			} catch (error) {
				console.error('[Batch] Error in batched effect:', error);
			}
		}
	} finally {
		pendingDrains.pop();
	}
}

/**
 * Check if a value is a signal
 * 
 * @param value - Value to check
 * @returns True if value is a signal
 * 
 * @example
 * ```javascript
 * const sig = Gyos.signal(5);
 * const num = 10;
 * 
 * Gyos.isSignal(sig); // true
 * Gyos.isSignal(num); // false
 * ```
 */
export function isSignal(value: any): value is Signal {
	// Signal is now a callable function with properties
	return value && typeof value === 'function' && 'value' in value && 'peek' in value && '__gyos_signal__' in value;
}

// Exposed for internals to detect tracking state without direct access to currentEffect
export function hasCurrentEffect(): boolean {
	return currentEffect !== null;
}

/**
 * Check if a value is a computed
 * 
 * @param value - Value to check
 * @returns True if value is a computed
 * 
 * @example
 * ```javascript
 * const comp = Gyos.computed(() => 5 + 5);
 * const num = 10;
 * 
 * Gyos.isComputed(comp); // true
 * Gyos.isComputed(num); // false
 * ```
 */
export function isComputed(value: any): value is Computed {
	return value && typeof value === 'function' && 'value' in value && 'peek' in value && '__gyos_computed__' in value;
}

/**
 * Unwrap signal value (or return value as-is)
 * 
 * Useful when you don't know if a value is a signal or plain value.
 * 
 * @param value - Signal or plain value
 * @returns Unwrapped value
 * 
 * @example
 * ```javascript
 * const sig = Gyos.signal(5);
 * const num = 10;
 * 
 * Gyos.unref(sig); // 5
 * Gyos.unref(num); // 10
 * ```
 */
export function unref<T>(value: T | Signal<T>): T {
	return isSignal(value) ? value.value : (value as T);
}

/**
 * Run a function without collecting reactive dependencies
 * Useful to avoid accidental subscriptions during setup or non-reactive reads.
 */
export function untrack<T>(fn: () => T): T {
	const prevEffect = currentEffect;
	currentEffect = null;
	try {
		return fn();
	} finally {
		currentEffect = prevEffect;
	}
}
