import { afterEach, describe, it, expect, vi } from 'vitest';
import Gyos from '../src/index';

const flush = async () => { for (let n = 0; n < 6; n++) await Promise.resolve(); };
function mount(data: any, html: string) {
	Gyos.scope('RenderingAudit', () => data);
	document.body.innerHTML = `<main g-scope="RenderingAudit">${html}</main>`;
	const root = document.querySelector('main')!;
	Gyos.mount(root);
	return { root, state: Gyos.mountedScopes().get(root) };
}
afterEach(() => {
	Gyos.cleanup();
	document.body.innerHTML = '';
	vi.restoreAllMocks();
	vi.useRealTimers();
});

describe('template refresh', () => {
	it('keeps a pending edit and selection through nested keyed moves, then commits to its own row', async () => {
		vi.useFakeTimers();
		const { root, state } = mount({
			groups: [{ id: 1, rows: [{ id: 1, label: 'one' }, { id: 2, label: 'two' }] }, { id: 2, rows: [] }]
		}, `<section *for="group in groups" g-key="group.id">
			<div *for="row in group.rows" g-key="row.id"><input g-model.debounce.50="row.label"><b>{row.label}</b></div>
		</section>`);
		const input = root.querySelector('input')!;
		input.value = 'draft'; input.setSelectionRange(1, 3);
		input.dispatchEvent(new Event('input'));
		await vi.advanceTimersByTimeAsync(20);
		state.groups[0].rows.reverse();
		state.groups.reverse();
		await flush();
		expect(root.querySelectorAll('input')[1]).toBe(input);
		expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(['draft', 1, 3]);
		await vi.advanceTimersByTimeAsync(29);
		expect(state.groups[1].rows[1].label).toBe('one');
		await vi.advanceTimersByTimeAsync(1);
		expect(state.groups[1].rows.map((row: any) => row.label)).toEqual(['two', 'draft']);
		expect(root.querySelectorAll('b')[1].textContent).toBe('draft');
	});

	it('never commits a leaving keyed draft into the row that takes its index', async () => {
		vi.useFakeTimers();
		Gyos.registerTransition('editor-exit', { duration: 150 });
		const { root, state } = mount({ rows: [{ id: 1, label: 'one' }, { id: 2, label: 'two' }] },
			`<div *for="row in rows" g-key="row.id" g-transition="editor-exit"><input g-model.debounce.20="row.label"><b>{row.label}</b></div>`);
		const leaving = root.querySelector('div')!, input = leaving.querySelector('input')!;
		input.value = 'discard'; input.dispatchEvent(new Event('input'));
		state.rows.shift();
		await flush();
		expect(leaving.isConnected).toBe(true);
		await vi.advanceTimersByTimeAsync(30);
		expect(state.rows[0].label).toBe('two');
		expect(leaving.querySelector('b')!.textContent).toBe('one');
		await vi.runAllTimersAsync();
		expect(leaving.isConnected).toBe(false);
	});

	it.each([
		'<section *if="open" g-transition="branch-exit">FIELD</section>',
		'<div *switch="open"><section *case="true" g-transition="branch-exit">FIELD</section></div>'
	])('stops the leaving editor before a replacement can receive stale writes in %s', async html => {
		vi.useFakeTimers();
		Gyos.registerTransition('branch-exit', { duration: 200 });
		const { root, state } = mount({ open: true, label: 'one' }, html.replace('FIELD', '<input g-ref="editor" g-model.debounce.20="label">'));
		const input = root.querySelector('input')!;
		input.value = 'discard'; input.dispatchEvent(new Event('input'));
		state.open = false; await flush();
		expect(input.isConnected).toBe(true);
		input.dispatchEvent(new Event('input'));
		await vi.advanceTimersByTimeAsync(30);
		expect(state.label).toBe('one');
		expect(state.$refs.editor).toBeUndefined();
		await vi.runAllTimersAsync();
	});

	it('cancels pending inputs when an animated await branch resolves', async () => {
		vi.useFakeTimers();
		Gyos.registerTransition('await-exit', { duration: 200 });
		let resolve!: (value: string) => void;
		const job = new Promise<string>(done => { resolve = done; });
		const { root, state } = mount({ job, value: 'saved' },
			'<div *await="job"><input *pending g-transition="await-exit" g-model.debounce.20="value"><b *then="result">{result}</b></div>');
		const input = root.querySelector('input')!;
		input.value = 'discard'; input.dispatchEvent(new Event('input'));
		resolve('ready'); await flush();
		expect(root.querySelector('b')!.textContent).toBe('ready');
		await vi.advanceTimersByTimeAsync(30);
		expect(input.isConnected).toBe(true);
		expect(state.value).toBe('saved');
		await vi.runAllTimersAsync();
		expect(input.isConnected).toBe(false);
	});

	it('handles overlapping class tokens in one pass without losing overrides', async () => {
		let reads = 0;
		const { root, state } = mount({ flags: { get shared() { reads++; return false; }, 'shared other': true } },
			'<b class="shared" :class="flags"></b>');
		const element = root.querySelector('b')!;
		expect(reads).toBe(1);
		expect(element.className).toBe('shared other');
		state.flags['shared other'] = false;
		await flush();
		expect(element.className).toBe('');
	});

	it('avoids equal class, style, text and HTML writes while repairing live changes', async () => {
		const { root, state } = mount({ row: { on: true, color: 'red', title: 'title', html: '<input>' } },
			`<b class="base" :class="{ on: row.on, off: !row.on }" style="color: black !important" :style="{ color: row.color }" g-text="row.title"></b><div g-html="row.html"></div>`);
		const el = root.querySelector('b')!, content = root.querySelector('div')!;
		const first = content.firstChild, text = el.firstChild;
		const add = vi.spyOn(el.classList, 'add'), remove = vi.spyOn(el.classList, 'remove');
		const style = vi.spyOn(el.style, 'setProperty');
		state.row = { ...state.row }; await flush();
		expect([add.mock.calls.length, remove.mock.calls.length, style.mock.calls.length]).toEqual([0, 0, 0]);
		expect(content.firstChild).toBe(first);
		expect(el.firstChild).toBe(text);
		el.className = 'base off external'; el.style.setProperty('color', 'red', 'important');
		el.innerHTML = '<em>title</em>'; content.innerHTML = '<b>external</b>';
		state.row = { ...state.row }; await flush();
		expect(el.className).toBe('base external on');
		expect(el.style.getPropertyPriority('color')).toBe('');
		expect(el.innerHTML).toBe('title');
		expect(content.innerHTML).toBe('<input>');
	});

	it('does not write equal model values or turn a missing model into a literal string', async () => {
		const { root, state } = mount({ row: { n: 12, ok: true, tier: 'x' } },
			'<input g-model.number="row.n"><input type="checkbox" g-model="row.ok"><input type="radio" value="x" g-model="row.tier"><input g-model="row.optional">');
		const [number, check, radio, missing] = root.querySelectorAll('input');
		const writes = [vi.spyOn(number, 'value', 'set'), vi.spyOn(check, 'checked', 'set'), vi.spyOn(radio, 'checked', 'set')];
		state.row = { ...state.row }; await flush();
		expect(writes.map(spy => spy.mock.calls.length)).toEqual([0, 0, 0]);
		expect(missing.value).toBe('');
		number.value = 'changed'; check.checked = false; radio.checked = false;
		state.row = { ...state.row }; await flush();
		expect([number.value, check.checked, radio.checked]).toEqual(['12', true, true]);
	});

	it('keeps radio selection synchronized when the bound option value changes in place', async () => {
		const { root, state } = mount({ selected: 'b', rows: [{ id: 1, code: 'a' }, { id: 2, code: 'b' }] },
			'<label *for="row in rows" g-key="row.id"><input type="radio" name="tier" :value="row.code" g-model="selected"></label>');
		const radios = Array.from(root.querySelectorAll('input'));
		expect(radios.map(el => el.checked)).toEqual([false, true]);
		state.rows[1].code = 'c'; await flush();
		expect(radios.map(el => el.checked)).toEqual([false, false]);
		state.rows[0].code = 'b'; await flush();
		expect(radios.map(el => el.checked)).toEqual([true, false]);
	});

	it('restores the selected value as options load and are replaced', async () => {
		const { root, state } = mount({ selected: 'b', options: [] },
			'<select g-model="selected"><option *for="opt in options" g-key="opt.id" :value="opt.code">{opt.label}</option></select>');
		const select = root.querySelector('select')!;
		state.options = [{ id: 1, code: 'a', label: 'A' }, { id: 2, code: 'b', label: 'B' }]; await flush();
		expect(select.value).toBe('b');
		state.options[1].code = 'c'; await flush();
		expect(select.selectedIndex).toBe(-1);
		state.options[0].code = 'b'; await flush();
		expect(select.value).toBe('b');
	});
});
