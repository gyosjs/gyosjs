import { afterEach, describe, expect, it, vi } from 'vitest';
import Gyos from '../src/index';

afterEach(() => {
	Gyos.cleanup();
	document.body.replaceChildren();
});

function mount(template: string) {
	const rows = [1, 2, 3].map(id => ({ id, visible: id !== 2 }));
	Gyos.scope('ListOwner', () => ({ rows, enabled: true }));
	document.body.innerHTML = `<aside id="dest"><i>other</i></aside><main g-scope="ListOwner">${template}<hr></main>`;
	const root = document.querySelector('main')!;
	Gyos.mount(root);
	return { root, dest: document.querySelector('aside')!, state: Gyos.mountedScopes().get(root) };
}

describe('conditions on repeated roots (#70)', () => {
	it.each(['', 'g-key="row.id"'])('filters by item and parent without leaking rows (%s)', async key => {
		const { root, state } = mount(`<b *for="row, i in rows" ${key} *if="enabled && row.visible">{i}:{row.id}</b>`);
		const items = () => Array.from(root.querySelectorAll('b'), el => el.textContent);
		expect(items()).toEqual(['0:1', '2:3']);
		const first = root.querySelector('b');
		Gyos.batch(() => { state.rows.reverse(); });
		// Reused row scopes publish their new indices during placement.
		await Promise.resolve();
		expect(items()).toEqual(['0:3', '2:1']);
		if (key) expect(root.querySelectorAll('b')[1]).toBe(first);
		Gyos.batch(() => { state.rows[1].visible = true; });
		expect(items()).toEqual(['0:3', '1:2', '2:1']);
		Gyos.batch(() => { state.enabled = false; });
		expect(items()).toEqual([]);
		Gyos.batch(() => { state.enabled = true; });
		expect(root.lastElementChild?.tagName).toBe('HR');
		Gyos.batch(() => { state.rows = []; });
		expect(items()).toEqual([]);
	});

	it('updates a keyed predicate using $index and releases child scopes once', () => {
		const unmounted = vi.fn();
		Gyos.scope('Child', () => ({ onUnmount: unmounted }));
		const { root, state } = mount('<b *for="row in rows" g-key="row.id" *if="$index === 0">{row.id}<i g-scope="Child"></i></b>');
		expect(root.textContent).toBe('1');
		Gyos.batch(() => { state.rows.reverse(); });
		expect(root.textContent).toBe('3');
		expect(unmounted).toHaveBeenCalledTimes(1);
		Gyos.cleanup(root, true);
		expect(unmounted).toHaveBeenCalledTimes(2);
	});
});
