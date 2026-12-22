import { afterEach, describe, expect, it, vi } from 'vitest';
import Gyos from '../src/index';

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const state = (selector: string) => Gyos.mountedScopes().get(get(selector));
function setup(html: string) {
	Gyos.scope('OwnershipParent', () => ({ name: 'parent', count: 0, show: true, rows: [1], job: Promise.resolve(1) }));
	document.body.innerHTML = `<main g-scope="OwnershipParent">${html}</main>`;
	Gyos.mountAll();
	return state('main');
}
afterEach(() => { Gyos.cleanup(); document.body.innerHTML = ''; });

describe('template scope ownership', () => {
	it('reserves a deferred child for hydration across parent scans and partial mounts', async () => {
		Gyos.scope('LazyOwner', () => ({ name: 'child', count: 0, show: false }));
		const parent = setup(`<form g-form="form"><section g-scope="LazyOwner" g-hydrate="interaction">
			<output>{name}</output><input g-model="name" g-validate="required">
			<input class="extra" g-model="extra" value="seed"><button type="button" @click="count++">+</button>
			<b *if="show">parent only</b></section></form>`);
		const child = get('section');
		Gyos.mountAll(child);
		get('button').click();
		expect(parent.count).toBe(0);
		expect(parent.extra).toBeUndefined();
		expect(parent.form.errors()).not.toHaveProperty('name');
		expect(get('output').textContent).toBe('{name}');
		expect(get('input').hasAttribute('g-model')).toBe(true);
		child.dispatchEvent(new Event('mouseenter'));
		expect(get('output').textContent).toBe('child');
		expect(get('b')).toBeNull();
		expect(state('section').extra).toBe('seed');
		expect(parent.form.errors()).toHaveProperty('name');
		const input = get('input') as HTMLInputElement;
		input.value = 'edited';
		input.dispatchEvent(new Event('input'));
		get('button').click();
		await flush();
		expect([parent.name, parent.count]).toEqual(['parent', 0]);
		expect([state('section').name, state('section').count, get('output').textContent]).toEqual(['edited', 1, 'edited']);
	});

	it.each([
		'<section *if="show" g-scope="OuterOwner">#</section>',
		'<div *if="show"><section g-scope="OuterOwner">#</section></div>',
		'<section *for="row in rows" g-scope="OuterOwner">#</section>',
		'<div *switch="show"><section *case="true" g-scope="OuterOwner">#</section></div>',
		'<div *await="job"><section *then="value" g-scope="OuterOwner">#</section></div>'
	])('mounts the deepest active scope first in %s', async html => {
		const mounted = vi.fn();
		Gyos.scope('OuterOwner', () => ({ name: 'outer' }));
		Gyos.scope('InnerOwner', () => ({ name: 'inner', onMount: mounted }));
		setup(html.replace('#', '<b g-scope="InnerOwner"><input g-model="name"><output>{name}</output></b>'));
		await flush();
		expect(mounted).toHaveBeenCalledTimes(1);
		expect(get('output').textContent).toBe('inner');
		const input = get('input') as HTMLInputElement;
		input.value = 'edited';
		input.dispatchEvent(new Event('input'));
		await flush();
		expect(state('section').name).toBe('outer');
		expect(state('b').name).toBe('edited');
		expect(get('output').textContent).toBe('edited');
	});

	it('mounts auto scopes in the selected branch only', async () => {
		const parent = setup('<section *if="show"><b gd-name="auto">{name}</b></section><div *else gd-name="other">{name}</div>');
		expect(get('b').textContent).toBe('auto');
		const original = get('b');
		parent.show = false;
		await flush();
		expect(Gyos.mountedScopes().has(original)).toBe(false);
		expect(get('div').textContent).toBe('other');
	});

	it('invalidates a nested context before onUnmount can start observers', async () => {
		const value = Gyos.signal(0), runs = vi.fn(), ended = vi.fn();
		Gyos.scope('ExitingOwner', () => ({
			count: 0,
			onUnmount() {
				ended();
				this.$effect(() => runs(value()));
				this.$watch('count', runs, { immediate: true });
			}
		}));
		const parent = setup('<section *if="show"><b g-scope="ExitingOwner"></b></section>');
		parent.show = false;
		await flush();
		value(1);
		await flush();
		expect(ended).toHaveBeenCalledTimes(1);
		expect(runs).not.toHaveBeenCalled();
	});

	it('releases both child and provider injectors before a same-node remount', () => {
		Gyos.scope('ThemeOwner', context => ({ theme: context.inject('theme') }));
		setup(`<section g-provide='{"theme":"dark"}'><b g-scope="ThemeOwner"></b></section>`);
		expect(state('b').theme).toBe('dark');
		Gyos.cleanup(get('section'));
		get('section').setAttribute('g-provide', '{"theme":"light"}');
		Gyos.mountAll(get('section'));
		expect(state('b').theme).toBe('light');
	});

	it('keeps the same refs object while replacing and removing conditional inputs', async () => {
		const parent = setup('<section *if="show"><input g-ref="editor"></section><textarea *else g-ref="editor"></textarea>');
		const refs = parent.$refs;
		const first = get('input');
		expect(refs.editor).toBe(first);
		parent.show = false; await flush();
		expect(refs.editor).toBe(get('textarea'));
		parent.show = true; await flush();
		expect(refs.editor).toBe(get('input'));
		expect(refs.editor).not.toBe(first);
		Gyos.cleanup(get('main'));
		expect(refs.editor).toBeUndefined();
	});

	it('restores the previous live ref after a duplicate leaves and skips ignored nodes', async () => {
		const parent = setup('<b g-ref="label"></b><i *if="show" g-ref="label"></i><div g-ignore><u g-ref="label"></u></div>');
		parent.show = false; await flush();
		expect(parent.$refs.label).toBe(get('b'));
		parent.show = true; await flush();
		expect(parent.$refs.label).toBe(get('i'));
		Gyos.mountAll(get('i'));
		parent.show = false; await flush();
		expect(parent.$refs.label).toBe(get('b'));
	});

	it('releases refs from loop and await aliases when their owning scope leaves', async () => {
		const parent = setup('<b *for="row in rows" g-ref="item"></b><div *await="job"><i *then="value" g-ref="result"></i></div>');
		await flush();
		expect(parent.$refs.item).toBe(get('b'));
		expect(parent.$refs.result).toBe(get('i'));
		parent.rows = []; await flush();
		expect(parent.$refs.item).toBeUndefined();
		Gyos.cleanup(get('main'));
		expect(parent.$refs.result).toBeUndefined();
	});

	it('preserves static factory refs and removes an inactive ref without leaking nested ones', async () => {
		let duringFactory: any;
		Gyos.scope('RefOwner', ctx => {
			duringFactory = { ...ctx.$refs };
			return { show: true };
		});
		setup('<section g-scope="RefOwner"><b g-ref="fixed"></b><i *if="show" g-ref="active"></i></section>');
		const child = state('section');
		expect(duringFactory).toEqual({ fixed: get('b') });
		expect(child.$refs.active).toBe(get('i'));
		expect(state('main').$refs.active).toBeUndefined();
		child.show = false; await flush();
		expect(child.$refs.active).toBeUndefined();
	});
});
