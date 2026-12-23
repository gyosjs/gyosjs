import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disposeEffects } from '../src/template/cleanup';
import { __routerTest, onBeforeSwap, onNavigationEnd, startRouter } from '../src/core/router/router';

const html = (value: string) => '<section id="results">' + value + '</section>';
function response(body: string, status = 200) {
	return new Response(body, { status, headers: { 'Content-Type': 'text/html' } });
}

describe('g-search', () => {
	let form: HTMLFormElement;
	let q: HTMLInputElement;
	const edit = (value: string) => {
		q.value = value;
		q.dispatchEvent(new Event('input', { bubbles: true }));
	};
	const tick = (ms = 350) => vi.advanceTimersByTimeAsync(ms);
	beforeEach(() => {
		history.replaceState({}, '', '/products');
		__routerTest.resetRouterState();
		vi.useFakeTimers();
		vi.stubGlobal('scrollTo', vi.fn());
		vi.stubGlobal('fetch', vi.fn(async () => response(html('new'))));
		document.body.innerHTML = '<main g-outlet><form g-boost g-search g-target="#results" action="/products">' +
			'<input name="q" type="search"><input name="store" type="hidden" value="north">' +
			'<button>Search</button></form>' + html('original') + '</main>';
		form = document.querySelector('form')!;
		q = form.querySelector('input')!;
		startRouter({ showProgress: false });
	});
	afterEach(() => {
		disposeEffects();
		__routerTest.resetRouterState();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		document.body.replaceChildren();
	});

	it.each(['elements', 'checkValidity'])('submits the editable field named %s without renaming it', async name => {
		q.name = name;
		edit('green tea');
		await tick();
		expect(fetch).toHaveBeenCalledOnce();
		expect(new URL(location.href).searchParams.get(name)).toBe('green tea');
	});

	it('still excludes a text/plain form with a field named enctype', async () => {
		q.name = 'enctype';
		form.setAttribute('enctype', 'text/plain');
		edit('skip');
		await tick();
		expect(fetch).not.toHaveBeenCalled();
	});

	it('debounces successful GET controls and flushes once on submit', async () => {
		const length = history.length;
		edit('a');
		await tick(200);
		edit('cà phê');
		await tick(349);
		expect(fetch).not.toHaveBeenCalled();
		await tick(1);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(vi.mocked(fetch).mock.calls[0][1]?.method).toBe('GET');
		expect(new URL(location.href).searchParams.get('q')).toBe('cà phê');
		expect(location.search).toContain('store=north');
		edit('next');
		form.requestSubmit();
		await tick(0);
		expect(fetch).toHaveBeenCalledTimes(2);
		await tick();
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(history.length).toBe(length + 1);
		expect(location.search).toContain('q=next');
	});

	it.each([
		'method="post"', 'method="dialog"', 'g-no-boost', 'g-form', 'g-submit', 'g-current-state',
		'target="_blank"', 'g-swap="append"', 'action="https://example.org/products"', 'action="/other"',
		'action="/products?fixed=1"', 'g-target="main"', 'g-target="["', 'g-target="#missing"', 'g-search="bad"'
	])('leaves unsupported form %s alone', async attr => {
		const [key, value] = attr.split('=');
		form.setAttribute(key, value?.slice(1, -1) || '');
		edit('skip');
		await tick();
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(['<input type="hidden" name="q">', '<select multiple name="kind"></select>',
		'<input name="upload" type="file">', '<input name="agree" type="checkbox">',
		'<button formmethod="post">Save</button>', '<button name="task">Task</button>',
		'<input name="other" g-model.debounce="name">', '<input g-validate="required">'])
	('skips complex or ambiguous controls %s', async control => {
		form.insertAdjacentHTML('beforeend', control);
		edit('skip');
		await tick();
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(['cleanup', 'reset', 'disabled', 'invalid', 'post', 'remove', 'target'])('rechecks a pending edit on %s', async action => {
		edit('discard');
		if (action === 'cleanup') disposeEffects(form);
		if (action === 'reset') form.reset();
		if (action === 'disabled') q.disabled = true;
		if (action === 'invalid') q.pattern = '[0-9]+';
		if (action === 'post') form.method = 'post';
		if (action === 'remove') form.remove();
		if (action === 'target') document.querySelector('#results')!.replaceWith(document.createElement('div'));
		await tick();
		expect(fetch).not.toHaveBeenCalled();
	});

	it.each(['wrong-source', 'fragment', 'http', 'offline', 'redirect'])('keeps HTML and history on %s without a native fallback', async mode => {
		const end = vi.fn();
		onNavigationEnd(end);
		vi.mocked(fetch).mockImplementationOnce(async () => {
			if (mode === 'offline') throw new TypeError('offline');
			if (mode === 'http') return response(html('error'), 500);
			if (mode === 'redirect') return Object.defineProperty(response(html('login')), 'redirected', { value: true });
			return response(mode === 'fragment' ? '<p>wrong</p>' : '<!doctype html><main>wrong</main>');
		});
		edit('failed');
		await tick();
		expect(end).toHaveBeenCalledWith(expect.objectContaining({ committed: false, fallback: false,
			outcome: mode === 'offline' ? 'network-error' : mode === 'http' ? 'http-error' : 'invalid-response' }));
		expect(document.querySelector('#results')!.textContent).toBe('original');
		expect(location.search).toBe('');
	});

	it('drops a response when the form is removed before commit', async () => {
		onBeforeSwap(() => form.remove());
		edit('gone');
		await tick();
		expect(fetch).toHaveBeenCalledOnce();
		expect(location.search).toBe('');
		expect(document.querySelector('#results')!.textContent).toBe('original');
	});

	it('aborts on cleanup and ignores a late response even when the transport ignores abort', async () => {
		let release!: (r: Response) => void;
		vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
		edit('first');
		await tick();
		const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
		disposeEffects(form);
		expect(signal?.aborted).toBe(true);
		release(response(html('late')));
		await tick();
		expect(location.search).toBe('');
		expect(document.querySelector('#results')!.textContent).toBe('original');
	});

	it('never cancels a pending write', async () => {
		let release!: (r: Response) => void;
		vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
		edit('queued');
		const write = __routerTest.navigate({ url: '/save', method: 'POST', targetSelector: '#results' });
		await tick();
		edit('during write');
		form.requestSubmit();
		await tick();
		expect(fetch).toHaveBeenCalledOnce();
		expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(false);
		release(response(html('saved')));
		await write;
		expect(document.querySelector('#results')!.textContent).toBe('saved');
	});
});
