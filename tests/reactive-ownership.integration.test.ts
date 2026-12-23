import { afterEach, describe, expect, it, vi } from 'vitest';
import Gyos from '../src/index';
import { makeReactive, SCOPE_VERSION } from '../src/core/reactive';
import { getMountLifetime } from '../src/core/scope-registry';

const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
function mount(data: any, template = '') {
	const updated = vi.fn();
	Gyos.scope('TreeOwner', () => ({ ...data, onUpdate: updated }));
	document.body.innerHTML = `<main g-scope="TreeOwner">${template}</main>`;
	const root = document.querySelector('main')!;
	Gyos.mount(root);
	return { state: Gyos.mountedScopes().get(root), updated, root };
}

afterEach(() => {
	Gyos.cleanup();
	document.body.innerHTML = '';
	Gyos.removeStore('TreeStore');
});

describe('reactive ownership', () => {
	it.each([0, 1])('only disposes observers of shared root %i during cleanup', async removed => {
		const watches: string[] = [], effects: string[] = [], disposed: string[] = [];
		const updates = vi.fn();
		Gyos.scope('SharedOwner', {
			count: 0,
			onUpdate: updates,
			onMount(ctx) {
				const id = this.$refs.label.id;
				this.$watch('count', (n: number) => watches.push(id + n));
				ctx.$effect(() => {
					effects.push(id + this.count);
					return () => { disposed.push(id); };
				});
			}
		});
		document.body.innerHTML = ['a', 'b'].map(id =>
			`<section g-scope="SharedOwner"><output id="${id}" g-ref="label">{count}</output></section>`
		).join('');
		Gyos.mountAll();
		const roots = [...document.querySelectorAll('section')];
		const other = roots[1 - removed];
		const state = Gyos.mountedScopes().get(other);
		expect(state).toBe(Gyos.mountedScopes().get(roots[removed]));
		expect(effects).toEqual(['a0', 'b0']);
		updates.mockClear();
		state.count++;
		Gyos.cleanup(roots[removed], true); // Work is already queued on both hosts.
		await flush();
		const survivor = removed ? 'a' : 'b';
		expect(other.textContent).toBe('1');
		expect(watches).toEqual([survivor + '1']);
		expect(effects).toEqual(['a0', 'b0', survivor + '1']);
		expect(updates).toHaveBeenCalledTimes(1);
		expect(disposed).toEqual([removed ? 'b' : 'a', survivor]);
		Gyos.cleanup(other, true);
		state.count++;
		await flush();
		expect(disposed).toHaveLength(3);
		expect(watches).toHaveLength(1);
		expect(effects).toHaveLength(3);
		expect(updates).toHaveBeenCalledTimes(1);
	});

	it('detaches replaced and deleted children without dropping a second alias', async () => {
		const shared = { n: 0 };
		const { state, updated } = mount({ left: shared, right: shared });
		const held = state.left;
		expect(state.right).toBe(held);
		state.left = { n: 1 };
		await flush();
		updated.mockClear();
		held.n++;
		await flush();
		expect(updated).toHaveBeenCalledTimes(1);
		delete state.right;
		await flush();
		updated.mockClear();
		held.n++;
		await flush();
		expect(updated).not.toHaveBeenCalled();
		state.left.n++;
		await flush();
		expect(updated).toHaveBeenCalledTimes(1);
	});

	it('stops forwarding a detached cycle and still observes a reattached proxy', async () => {
		const graph: any = { n: 0 };
		graph.self = graph;
		const { state, updated } = mount({ graph });
		const held = state.graph.self;
		state.graph = null;
		await flush();
		updated.mockClear();
		held.n++;
		await flush();
		expect(updated).not.toHaveBeenCalled();
		state.graph = held;
		await flush();
		updated.mockClear();
		held.n++;
		await flush();
		expect(updated).toHaveBeenCalledTimes(1);
	});

	it('forwards changes only to parents that still own a shared child', async () => {
		const shared = { count: 0 };
		const one = makeReactive({ item: shared }), two = makeReactive({ item: shared });
		const held = one.item;
		expect(two.item).toBe(held);
		const a = vi.fn(), b = vi.fn();
		const stopA = (one as any)[SCOPE_VERSION].subscribe(a);
		const stopB = (two as any)[SCOPE_VERSION].subscribe(b);
		try {
			one.item = { count: 1 };
			await flush();
			a.mockClear(); b.mockClear();
			held.count++;
			await flush();
			expect(a).not.toHaveBeenCalled();
			expect(b).toHaveBeenCalledTimes(1);
		} finally { stopA(); stopB(); }
	});

	it('relinks moved array items and drops truncated indices, including partial failure', async () => {
		const { state, updated } = mount({ items: [{ n: 0 }, { n: 1 }, { n: 2 }] });
		const [removed, kept, truncated] = state.items;
		state.items.shift();
		Object.defineProperty(state.items, '0', { configurable: false });
		await flush();
		updated.mockClear();
		expect(Reflect.set(state.items, 'length', 0)).toBe(false);
		await flush();
		expect(state.items.length).toBe(1);
		expect(updated).toHaveBeenCalledTimes(1);
		updated.mockClear();
		removed.n++; truncated.n++;
		await flush();
		expect(updated).not.toHaveBeenCalled();
		kept.n++;
		await flush();
		expect(updated).toHaveBeenCalledTimes(1);
	});

	it('keeps store-backed key enumeration local to shape changes', async () => {
		const cart = Gyos.store('TreeStore', { data: { row: { n: 1 } } as Record<string, any> });
		const keys: string[][] = [];
		const stop = Gyos.effect(() => { keys.push(Object.keys(cart.data)); });
		try {
			cart.data.row.n++; await flush();
			cart.data.row = { n: 3 }; await flush();
			cart.data.empty = undefined; await flush();
			Object.defineProperty(cart.data, 'row', { enumerable: false }); await flush();
			delete cart.data.empty; await flush();
			expect(keys).toEqual([['row'], ['row', 'empty'], ['empty'], []]);
		} finally { stop(); }
	});

	it('keeps unkeyed inputs mounted while editing a row and still renders array changes', async () => {
		const cart = Gyos.store('TreeStore', { items: [{ title: 'A' }, { title: 'B' }] });
		const { root } = mount({ cart }, '<div *for="row in cart.items"><input g-model="row.title"><b>{row.title}</b></div>');
		const input = root.querySelector('input')!;
		input.focus();
		input.value = 'edit';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await flush();
		expect(root.querySelector('input')).toBe(input);
		expect(document.activeElement).toBe(input);
		expect(root.textContent).toBe('editB');
		cart.items[0] = { title: 'C' }; await flush();
		expect(root.textContent).toBe('CB');
		cart.items.length = 1; await flush();
		expect(root.textContent).toBe('C');
	});

	it('evaluates keys only for structural or key changes and keeps key dependencies live', async () => {
		let calls = 0;
		const { root, state } = mount({
			items: [{ id: 1, label: 'A' }, { id: 2, label: 'B' }],
			prefix: 'p',
			key(item: any) { calls++; return this.prefix + item.id; }
		}, '<b *for="row in items" g-key="key(row)">{row.label}</b>');
		const first = root.querySelector('b');
		expect(calls).toBe(2);
		state.items[0].label = 'edit'; await flush();
		expect(root.textContent).toBe('editB');
		expect(calls).toBe(2);
		state.items[0].id = 3; await flush();
		const changed = root.querySelector('b');
		expect(changed).not.toBe(first);
		state.prefix = 'q'; await flush();
		expect(root.querySelector('b')).not.toBe(changed);
		state.items.reverse(); await flush();
		expect(root.textContent).toBe('Bedit');
	});

	it('does not rescan a deep store snapshot on changes to an old branch', async () => {
		let reads = 0;
		const store = Gyos.store('TreeStore', { data: { child: { n: 0 }, get marker() { reads++; return 1; } } });
		const { state } = mount({ store });
		const changed = vi.fn();
		state.$watch('store.data', changed, { deep: true });
		const held = store.data.child;
		store.data.child = { n: 1 }; await flush();
		const before = reads;
		held.n++; await flush();
		expect(reads).toBe(before);
		store.data.child.n++; await flush();
		expect(changed).toHaveBeenCalledTimes(2);
	});

	it('releases stopped observers while the scope stays mounted and runs all remaining cleanups once', () => {
		const { root, state } = mount({ payload: { n: 0 } });
		const lifetime = getMountLifetime(root)!;
		const initial = lifetime.observers!.length;
		for (let i = 0; i < 20; i++) {
			const stop = state.$watch('payload', () => {}, { deep: true });
			const dispose = state.$effect(() => { void state.payload; });
			stop(); dispose(); stop(); dispose();
		}
		expect(lifetime.observers).toHaveLength(initial);
		const seen: number[] = [];
		let stopSecond: () => void;
		state.$effect(() => () => { seen.push(1); stopSecond(); });
		stopSecond = state.$effect(() => () => { seen.push(2); });
		state.$effect(() => () => { seen.push(3); });
		Gyos.cleanup(root);
		expect(seen).toEqual([1, 2, 3]);
	});
});
