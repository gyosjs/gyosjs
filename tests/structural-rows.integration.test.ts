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

describe('portalled rows (#71)', () => {
	it.each(['', 'g-key="row.id"'])('only moves active branches of a conditional list (%s)', key => {
		const { root, dest, state } = mount(`<b *for="row in rows" ${key} *if="row.visible" g-portal="#dest">{row.id}</b>`);
		expect(dest.textContent).toBe('other13');
		Gyos.batch(() => { state.rows.reverse(); });
		expect(dest.textContent).toBe('other31');
		Gyos.batch(() => { state.rows[1].visible = true; });
		expect(dest.textContent).toBe('other321');
		Gyos.batch(() => { state.rows[1].visible = false; });
		Gyos.batch(() => { state.rows[0].visible = false; });
		expect(dest.textContent).toBe('other1');
		Gyos.cleanup(root, true);
		expect(dest.innerHTML).toBe('<i>other</i>');
	});

	it('leaves a static list at the source and keeps the snapshot', () => {
		const { root, dest, state } = mount('<b *for="row in rows" g-key="row.id" g-static g-portal="#dest">{row.id}</b>');
		Gyos.batch(() => { state.rows = []; });
		expect(root.textContent).toBe('123');
		expect(dest.innerHTML).toBe('<i>other</i>');
	});

	it('keeps a missing target local', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { root, state } = mount('<b *for="row in rows" g-key="row.id" g-portal="#absent">{row.id}</b>');
			Gyos.batch(() => { state.rows.reverse(); });
			expect(root.textContent).toBe('321');
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('#absent'));
		} finally { warn.mockRestore(); }
	});

	it.each(['', 'g-key="row.id"'])('keeps rows at the destination and cleans up the source (%s)', key => {
		const { root, dest, state } = mount(`<b *for="row in rows" ${key} g-portal="#dest">{row.id}</b>`);
		const first = dest.querySelector('b');
		expect(dest.textContent).toBe('other123');
		expect(root.textContent).toBe('');
		Gyos.batch(() => { state.rows = [state.rows[2], state.rows[1], state.rows[0], { id: 4 }]; });
		expect(dest.textContent).toBe('other3214');
		if (key) expect(dest.querySelectorAll('b')[2]).toBe(first);
		Gyos.batch(() => { state.rows = []; });
		expect(dest.textContent).toBe('other');
		Gyos.batch(() => { state.rows = [{ id: 5 }]; });
		expect(dest.textContent).toBe('other5');
		Gyos.cleanup(root, true);
		expect(dest.innerHTML).toBe('<i>other</i>');
	});

	it('preserves refs and isolates two keyed lists sharing one destination', () => {
		const { root, dest, state } = mount(
			'<b *for="row in rows" g-key="row.id" g-portal="#dest" g-ref="entry">{row.id}</b>' +
			'<em *for="n in [5,6]" g-key="n" g-portal="#dest">{n}</em>'
		);
		const last = dest.querySelectorAll('b')[2];
		expect(state.$refs.entry).toBe(last);
		Gyos.batch(() => { state.rows.reverse(); });
		expect(dest.textContent).toBe('other32156');
		expect(dest.querySelector('b')).toBe(last);
		Gyos.cleanup(root, true);
		expect(state.$refs.entry).toBeUndefined();
		expect(dest.childNodes).toHaveLength(1);
	});
});
