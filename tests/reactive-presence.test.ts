import { describe, expect, it, vi } from 'vitest';
import { makeReactive } from '../src/core/reactive';
import { batch, computed, effect, signal, untrack } from '../src/reactivity/signal';

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

describe('reactive property presence', () => {
	it('tracks additions and removals independently of field values and unrelated keys', async () => {
		const flags = makeReactive<Record<string, unknown>>({});
		const seen: boolean[] = [];
		const stop = effect(() => { seen.push('active' in flags); });
		try {
			flags.active = undefined; await flush();
			flags.active = false; flags.other = true; await flush();
			delete flags.other; await flush();
			delete flags.active; await flush();
			Object.defineProperty(flags, 'active', { get: () => 1, configurable: true });
			await flush();
			expect(seen).toEqual([false, true, false, true]);
		} finally { stop(); }
	});

	it('preserves inherited keys and ignores unsuccessful changes', async () => {
		const state = makeReactive(Object.create({ flag: 'inherited' }));
		const read = vi.fn(() => { Reflect.has(state, 'flag'); Reflect.has(state, 'locked'); });
		const stop = effect(read);
		try {
			state.flag = 'own'; await flush();
			delete state.flag; await flush();
			Object.preventExtensions(state);
			expect(Reflect.set(state, 'locked', true)).toBe(false);
			await flush();
			expect(read).toHaveBeenCalledTimes(1);
		} finally { stop(); }
	});

	it('updates sparse array methods when holes are filled, deleted and refilled', async () => {
		const list = makeReactive(new Array<string | undefined>(3));
		const counts: number[] = [];
		const stop = effect(() => { counts.push(list.filter(() => true).length); });
		try {
			list[1] = undefined; await flush();
			delete list[1]; await flush();
			list[1] = 'restored'; await flush();
			list.length = 1; await flush();
			list.length = 3; await flush();
			Object.defineProperty(list, '2', { value: 'last', configurable: true });
			await flush();
			expect(counts).toEqual([0, 1, 0, 1, 0, 0, 1]);
		} finally { stop(); }
	});

	it('invalidates only the indices removed by truncation and honors untrack', async () => {
		const list = makeReactive([1, 2, 3]);
		const seen: boolean[] = [];
		const stop = effect(() => { seen.push(1 in list); untrack(() => 0 in list); });
		try {
			delete list[0]; await flush();
			list.length = 2; await flush();
			batch(() => { list.length = 1; });
			expect(seen).toEqual([true, false]);
			list.push(4); await flush();
			expect(seen).toEqual([true, false, true]);
		} finally { stop(); }
	});

	it('switches equal computed branches, detaches old keys and refreshes when dormant', async () => {
		const flags = makeReactive<Record<string, unknown>>({});
		const key = signal('a');
		const lookup = vi.fn(() => key() in flags);
		const selected = computed(lookup);
		const label = computed(() => selected() ? 'yes' : 'no');
		const seen: string[] = [];
		const stop = effect(() => { seen.push(label()); });
		try {
			key('b'); await flush();
			flags.a = true; await flush();
			expect(lookup).toHaveBeenCalledTimes(2);
			expect(seen).toEqual(['no']);
			batch(() => { flags.b = undefined; expect(label.peek).toBe('yes'); });
			expect(seen).toEqual(['no', 'yes']);
		} finally { stop(); }
		delete flags.b;
		expect(label()).toBe('no');
		expect(seen).toEqual(['no', 'yes']);
	});

	it('keeps different observers independent across partial truncation and resubscription', async () => {
		const items = makeReactive([1, 2, 3]);
		Object.defineProperty(items, '1', { configurable: false });
		const high = computed(() => 2 in items);
		const low = vi.fn(() => { Reflect.has(items, '1'); });
		const seen: boolean[] = [];
		const stopLow = effect(low);
		const observe = () => effect(() => { seen.push(high()); });
		let stopHigh = observe();
		try {
			expect(Reflect.set(items, 'length', 0)).toBe(false);
			expect(items.length).toBe(2);
			await flush();
			stopHigh();
			items[2] = 3;
			stopHigh = observe();
			delete items[2]; await flush();
			expect(seen).toEqual([true, false, true, false]);
			expect(low).toHaveBeenCalledTimes(1);
		} finally { stopHigh(); stopLow(); }
	});
});
