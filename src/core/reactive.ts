/// <reference lib="es2021.weakref" />
import { signal, hasCurrentEffect, isSignal, isComputed, PresenceTracker } from "../reactivity/signal";
import { Signal } from "../types";
import { DEBUG } from "../utils/helpers";

const storeCache = new WeakMap<object, any>();
const reactiveProxies = new WeakSet<object>();
const fieldSignals = new WeakMap<object, Map<PropertyKey, Signal<any>>>();
const scopeVersionMap = new WeakMap<object, Signal<number>>();
// A child may be held under several keys of the same parent.
const childVersions = new WeakMap<object, Map<string, Signal<number>>>();
type ParentRef = Pick<WeakRef<Signal<number>>, 'deref'>;
const parentRefs = new WeakMap<Signal<number>, ParentRef>();
const versionParents = new WeakMap<Signal<number>, Map<ParentRef, number>>();
const listVersions = new WeakMap<object, Signal<number>>();

export const SCOPE_VERSION = Symbol.for("gyos_scope_version");

// A row may outlive every array or store that used to contain it.
function parentRef(version: Signal<number>): ParentRef {
    let ref = parentRefs.get(version);
    if (!ref) {
        ref = typeof WeakRef === 'function' ? new WeakRef(version) : { deref: () => version };
        parentRefs.set(version, ref);
    }
    return ref;
}

function bumpScopeVersion(target: object) {
    const version = ensureVersion(target);
    const visited = new Set<Signal<number>>();

    const bumpSignal = (ver: Signal<number>) => {
        if (visited.has(ver)) return;
        visited.add(ver);
        ver.update(value => value + 1);
        const parents = versionParents.get(ver);
        if (parents) {
            parents.forEach((_, ref) => {
                const parent = ref.deref();
                if (parent) bumpSignal(parent);
                else parents.delete(ref);
            });
        }
    };

    bumpSignal(version);
}

function isBuiltInObject(obj: any): boolean {
    return (
        obj instanceof Date ||
        obj instanceof RegExp ||
        obj instanceof Map ||
        obj instanceof Set ||
        obj instanceof WeakMap ||
        obj instanceof WeakSet ||
        obj instanceof Promise
    );
}

function isReservedKey(key: PropertyKey): boolean {
    if (typeof key !== "string") return false;
    return key.startsWith("__gyos_") || key.startsWith("$")
        || key === 'onMount' || key === 'onUpdate' || key === 'onUnmount';
}

function getFieldSignal(
    target: object,
    key: PropertyKey,
    initial: any,
): Signal<any> {
    let map = fieldSignals.get(target);
    if (!map) {
        map = new Map();
        fieldSignals.set(target, map);
    }

    let sig = map.get(key);
    if (!sig) {
        sig = signal(initial, DEBUG() ? `(${key.toString()})` : undefined);
        map.set(key, sig);
    }
    return sig;
}

const STORE_MARKER = Symbol.for('gyos.store');

export function markStore<T extends object>(obj: T): T {
    if (Object.prototype.hasOwnProperty.call(obj, STORE_MARKER)) return obj;
    Reflect.defineProperty(obj, STORE_MARKER, {
        value: true,
        enumerable: false,
    });
    return obj;
}

export function isStoreObject(val: any): boolean {
    return !!(val && (val as any)[STORE_MARKER]);
}

// markRaw: đánh dấu object để reactive() bỏ qua, không tạo proxy
const RAW_MARKER = Symbol.for('gyos.raw');

export function markRaw<T extends object>(obj: T): T {
    if (Object.prototype.hasOwnProperty.call(obj, RAW_MARKER)) return obj;
    Reflect.defineProperty(obj, RAW_MARKER, {
        value: true,
        enumerable: false,
    });
    return obj;
}

function isRawObject(val: any): boolean {
    return !!(val && (val as any)[RAW_MARKER]);
}

// shallow: chỉ reactive "lớp ngoài", không reactive sâu bên trong
const SHALLOW_MARKER = Symbol.for('gyos.shallow');

export function shallow<T extends object>(obj: T): T {
    if (Object.prototype.hasOwnProperty.call(obj, SHALLOW_MARKER)) return obj;
    Reflect.defineProperty(obj, SHALLOW_MARKER, {
        value: true,
        enumerable: false,
    });
    return obj;
}

function isShallowObject(val: any): boolean {
    return !!(val && (val as any)[SHALLOW_MARKER]);
}

function ensureVersion(target: object): Signal<number> {
    let ver = scopeVersionMap.get(target);
    if (!ver) {
        ver = signal(0);
        scopeVersionMap.set(target, ver);
    }
    return ver;
}

function setChildVersion(target: object, key: string, next?: Signal<number>): void {
    const parent = scopeVersionMap.get(target);
    if (!parent) return;
    let children = childVersions.get(target);
    const old = children?.get(key);
    if (old === next) return;
    const ref = parentRef(parent);
    if (old) {
        const parents = versionParents.get(old)!;
        const count = parents.get(ref)!;
        if (count === 1) parents.delete(ref);
        else parents.set(ref, count - 1);
        children!.delete(key);
    }
    if (!next) return;
    if (!children) childVersions.set(target, children = new Map());
    children.set(key, next);
    let parents = versionParents.get(next);
    if (!parents) versionParents.set(next, parents = new Map());
    parents.set(ref, (parents.get(ref) ?? 0) + 1);
}

function isArrayIndex(key: string): boolean {
    return /^(0|[1-9]\d*)$/.test(key) && Number(key) < 4294967295;
}

// Array [[DefineOwnProperty]] can change length or remove indices without
// entering their individual Proxy traps. Keep already observed fields current.
function syncArrayFields(target: object, previousLength: number | undefined): void {
    if (previousLength === undefined) return;
    const array = target as unknown[];
    if (array.length === previousLength) return;
    const signals = fieldSignals.get(target);
    signals?.get('length')?.update(() => array.length);
    if (array.length < previousLength) {
        signals?.forEach((sig, key) => {
            if (typeof key === 'string' && isArrayIndex(key)
                && Number(key) >= array.length && Number(key) < previousLength) {
                sig.update(() => Reflect.get(target, key));
            }
        });
        childVersions.get(target)?.forEach((_, key) => {
            if (isArrayIndex(key) && Number(key) >= array.length) setChildVersion(target, key);
        });
    }
}

export function reactive<T extends object>(raw: T): T {
    if (!raw || typeof raw !== "object" || isBuiltInObject(raw)) {
        return raw;
    }

    // Array methods such as filter/map can return arrays containing existing
    // reactive values. Reusing those proxies prevents independent signal caches.
    if (reactiveProxies.has(raw)) {
        return raw;
    }

    if (isRawObject(raw)) {
        return raw;
    }

    if (isStoreObject(raw)) {
        return raw;
    }

    if (storeCache.has(raw)) return storeCache.get(raw);

    let proxy: any;
    let presence: PresenceTracker | undefined;
    let keysVersion: Signal<number> | undefined;

    function changed(key: string, keysChanged: boolean): void {
        if (keysChanged) keysVersion?.update(n => n + 1);
        if (Array.isArray(raw) && (key === 'length' || isArrayIndex(key))) {
            listVersions.get(proxy)?.update(n => n + 1);
        }
        bumpScopeVersion(raw);
    }

    proxy = new Proxy(raw, {
        has(target, key) {
            const present = key in target;
            if (hasCurrentEffect() && typeof key === 'string' && !isReservedKey(key)) {
                (presence ??= new PresenceTracker(target)).read(key, present);
            }
            return present;
        },

        get(target, key, receiver) {
            const value = Reflect.get(target, key, receiver);
			// Missing own fields can become reactive later; prototype APIs stay untouched.
            if (!Object.prototype.hasOwnProperty.call(target, key)) {
				if (typeof key !== 'symbol' && !isReservedKey(key) && !(key in target)) {
					const existingSig = fieldSignals.get(target)?.get(key);
					if (hasCurrentEffect()) return (existingSig || getFieldSignal(target, key, undefined)).value;
					if (existingSig) return existingSig.peek;
				}
                return value;
            }

            // symbol / key internal bỏ qua reactive
            if (typeof key === "symbol" || isReservedKey(key)) {
                return value;
            }

            const descriptor = Object.getOwnPropertyDescriptor(target, key);
            // Proxy invariants require the exact value of a locked data field.
            // Wrapping its object or binding its function would throw on read.
            if (descriptor && !descriptor.configurable && (
                ('value' in descriptor && !descriptor.writable) ||
                (!('value' in descriptor) && descriptor.get === undefined)
            )) {
                return value;
            }

            if (isStoreObject(value)) {
                if (hasCurrentEffect()) getFieldSignal(target, key, value).value;
                return value;
            }

            // Check if this is a getter property (computed property)
            if (descriptor && descriptor.get) {
                // It's a getter - just return value, getter will track its own dependencies
                return value;
            }

            // Callable reactive values are data, not methods. Binding would drop
            // their identity and metadata used by g-model and the public APIs.
            if (isSignal(value) || isComputed(value)) {
                // Track the field as well as reads of its value so replacing the
                // signal/computed switches effects away from the old source.
                if (hasCurrentEffect()) getFieldSignal(target, key, value).value;
                return value;
            }

            // function -> bind this = proxy
            if (typeof value === "function") {
                return value.bind(proxy);
            }

            // chỉ track/khởi tạo signal khi đang trong effect cần dependency
            const shouldTrack = hasCurrentEffect();
            const existingSig = fieldSignals.get(target)?.get(key);

            // Nếu value được markRaw → track field thôi, trả raw, không reactive sâu
            if (value && typeof value === "object" && isRawObject(value)) {
                if (shouldTrack) {
                    const sig = existingSig || getFieldSignal(target, key, value);
                    sig.value; // track field (vd state.config đổi toàn bộ object)
                }
                return value;
            }

            // object / array (non-store) → touch sig để track, rồi reactive sâu
            if (value && typeof value === "object" && !isBuiltInObject(value)) {
                const childVersion = ensureVersion(value);
                if (!isShallowObject(target)) setChildVersion(target, key, childVersion);
                if (shouldTrack) {
                    const sig = existingSig || getFieldSignal(target, key, value);
                    sig.value; // track dep trên field này (vd storeCart.items)
                }
                // target là shallow object → KHÔNG reactive sâu children
                if (isShallowObject(target)) {
                    return value; // trả thẳng child, không proxy
                }
                return reactive(value as any);
            }

            // primitive
            if (shouldTrack) {
                const sig = existingSig || getFieldSignal(target, key, value);
                return sig.value;
            }
            // nếu đã có signal thì lấy peek để luôn trả giá trị mới nhất
            if (existingSig) return (existingSig as any).peek;
            return value;
        },

        set(target, key, value, receiver) {
            // symbol / internal key → bypass
            if (typeof key === "symbol" || isReservedKey(key)) {
                return Reflect.set(target, key, value, receiver);
            }

            // Check if this is a setter property - just set and bump version
            const descriptor = Object.getOwnPropertyDescriptor(target, key);
            if (descriptor && descriptor.set) {
                const ok = Reflect.set(target, key, value, receiver);
                if (ok) bumpScopeVersion(target);
                return ok;
            }

            // Data writes with this proxy as receiver go through defineProperty.
            // Notify there once, after the actual outcome is known.
            return Reflect.set(target, key, value, receiver);
        },

        ownKeys(target) {
            if (hasCurrentEffect()) (keysVersion ??= signal(0)).value;
            const extensible = Reflect.isExtensible(target);
            return Reflect.ownKeys(target).filter(key => !isReservedKey(key)
                || !extensible || !Reflect.getOwnPropertyDescriptor(target, key)!.configurable);
        },

        getOwnPropertyDescriptor(target, key) {
            const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
            if (isReservedKey(key) && descriptor?.configurable && Reflect.isExtensible(target)) return undefined;
            return descriptor;
        },

        deleteProperty(target, key) {
            if (typeof key === "symbol" || isReservedKey(key)) {
                return Reflect.deleteProperty(target, key);
            }

            const hadKey = Object.prototype.hasOwnProperty.call(target, key);
            const ok = Reflect.deleteProperty(target, key);

            if (ok && hadKey) {
                setChildVersion(target, key);
                presence?.changed();
                fieldSignals.get(target)?.get(key)?.update(() => undefined);
                changed(key, true);
            }

            return ok;
        },

        defineProperty(target, key, descriptor) {
            if (typeof key === "symbol" || isReservedKey(key)) {
                return Reflect.defineProperty(target, key, descriptor);
            }
            const oldDesc = Object.getOwnPropertyDescriptor(target, key);
            const previousLength = Array.isArray(target) ? target.length : undefined;
            const ok = Reflect.defineProperty(target, key, descriptor);
            syncArrayFields(target, previousLength);
            // ArraySetLength may remove indices even when a locked index
            // prevents the requested truncation from fully succeeding.
            if (previousLength !== undefined && (target as unknown[]).length < previousLength) {
                presence?.changed();
                changed(key, true);
                return ok;
            }
            if (!ok) return false;
            if (!oldDesc) presence?.changed();
            const keysChanged = !oldDesc || ('enumerable' in descriptor && oldDesc.enumerable !== descriptor.enumerable);
            const accessorChanged = ('get' in descriptor && descriptor.get !== oldDesc?.get)
                || ('set' in descriptor && descriptor.set !== oldDesc?.set);
            const value = previousLength !== undefined && key === 'length' ? (target as unknown[]).length : descriptor.value;
            const valueChanged = 'value' in descriptor && (!oldDesc || !('value' in oldDesc) || !Object.is(oldDesc.value, value));
            if (valueChanged || accessorChanged) {
                // A shift, splice or direct assignment can move an already observed
                // proxy without reading it again through the destination property.
                const next = value && typeof value === 'object' && !isStoreObject(value)
                    && !isRawObject(value) && !isShallowObject(target) ? scopeVersionMap.get(value) : undefined;
                setChildVersion(target, key, next);
                fieldSignals.get(target)?.get(key)?.update(() => value);
            }
            if (keysChanged || valueChanged || accessorChanged) changed(key, keysChanged);

            return true;
        },

    });

    // Array methods can put the proxy itself under a different parent.
    scopeVersionMap.set(proxy, ensureVersion(raw));

    reactiveProxies.add(proxy);
    storeCache.set(raw, proxy);
    return proxy as T;
}

export function makeReactive<T extends object>(source: T): T {
    // tạo 1 version signal cho root scope
    const version = ensureVersion(source);

    const proxy = reactive(source);

    if (!Object.prototype.hasOwnProperty.call(proxy, SCOPE_VERSION)) {
        Object.defineProperty(proxy, SCOPE_VERSION, {
            value: version,
            enumerable: false,
            configurable: false,
            writable: false,
        });    
    }

    return proxy as T;
}

/**
 * Track list membership and order independently of edits inside a row.
 */
export function getListVersion(list: any[]): number | undefined {
    if (!reactiveProxies.has(list)) return;
    let version = listVersions.get(list);
    if (!version) listVersions.set(list, version = signal(0));
    return version.value;
}
