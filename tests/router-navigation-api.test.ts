import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __routerTest, navigate, refresh, onBeforeNavigate, onNavigationEnd, onBeforeSwap } from '../src/core/router/router';

const html = (text: string) => `<!doctype html><html><head><title>${text}</title></head><body g-boost><main id="page" g-outlet><aside id="panel">${text}</aside></main></body></html>`;
const response = (text: string, url = location.href, status = 200) => ({
	ok: status < 400, status, url, headers: new Headers({ 'Content-Type': 'text/html' }), text: async () => html(text)
} as Response);

describe('public GET navigation', () => {
	beforeEach(() => {
		history.replaceState({}, '', '/start');
		__routerTest.resetRouterState();
		document.body.innerHTML = '<main id="page" g-boost g-outlet><aside id="panel">Original</aside></main>';
		vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
		vi.stubGlobal('fetch', vi.fn(async (url: string) => response('Next', url)));
	});
	afterEach(() => { __routerTest.resetRouterState(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

	it('pushes a GET and resolves its own outcome after end hooks', async () => {
		const end = vi.fn(); onNavigationEnd(end);
		const length = history.length;
		const result = await navigate('/next');
		expect(result).toMatchObject({ outcome: 'success', committed: true, status: 200, method: 'GET' });
		expect(end).toHaveBeenCalledTimes(1);
		expect(location.pathname).toBe('/next'); expect(history.length).toBe(length + 1);
		expect(document.querySelector('#panel')?.textContent).toBe('Next');
	});
	it('replaces history without adding an entry', async () => {
		const length = history.length;
		await navigate('/replacement', { history: 'replace' });
		expect(location.pathname).toBe('/replacement'); expect(history.length).toBe(length);
	});
	it('refreshes using a fresh request without changing URL or scrolling', async () => {
		__routerTest.preloadCache.set(location.href, { request: Promise.resolve(response('Stale')), controller: new AbortController() });
		const length = history.length;
		await refresh();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(document.querySelector('#panel')?.textContent).toBe('Next');
		expect(location.pathname).toBe('/start'); expect(history.length).toBe(length);
		expect(window.scrollTo).not.toHaveBeenCalled();
	});

	it('skips background refresh while an explicit navigation waits for HTML', async () => {
		let reply!: (value: Response) => void;
		vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
		const start = vi.fn();
		const end = vi.fn();
		onBeforeNavigate(start);
		onNavigationEnd(end);

		const foreground = navigate('/next');
		const caller = new AbortController();
		const skipped = await refresh({ target: '#panel', background: true, signal: caller.signal });
		expect(skipped).toMatchObject({ outcome: 'aborted', committed: false, fallback: false, status: null });
		expect(skipped.signal.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
		expect(vi.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(false);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(start).toHaveBeenCalledTimes(1);
		expect(end).not.toHaveBeenCalled();

		reply(response('Next', `${location.origin}/next`));
		expect(await foreground).toMatchObject({ outcome: 'success', committed: true });
		expect(end).toHaveBeenCalledTimes(1);
	});

	it('aborts a background fetch and gives the next visit ownership', async () => {
		vi.mocked(fetch).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
			init!.signal!.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true });
		}));
		const background = refresh({ target: '#panel', background: true });
		const foreground = navigate('/next');
		expect(await background).toMatchObject({ outcome: 'aborted', committed: false, fallback: false });
		expect(await foreground).toMatchObject({ outcome: 'success', committed: true });
		expect(location.pathname).toBe('/next');
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('reports background HTTP, network and invalid response failures without native navigation', async () => {
		const dispose = vi.fn();
		onBeforeSwap(dispose);
		vi.mocked(fetch)
			.mockResolvedValueOnce(response('Unavailable', location.href, 503))
			.mockRejectedValueOnce(new TypeError('Network unavailable'))
			.mockResolvedValueOnce(new Response('{"stock": 11}', { headers: { 'Content-Type': 'application/json' } }));

		for (const outcome of ['http-error', 'network-error', 'invalid-response']) {
			expect(await refresh({ target: '#panel', background: true })).toMatchObject({
				outcome, committed: false, fallback: false
			});
		}
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(dispose).not.toHaveBeenCalled();
		expect(document.querySelector('#panel')?.textContent).toBe('Original');
		expect(location.pathname).toBe('/start');
	});

	it('rejects a redirected document without a source while leaving the live region and snapshot intact', async () => {
		const panel = document.querySelector('#panel')!;
		panel.setAttribute('g-snapshot', '');
		const liveChild = panel.firstChild;
		const beforeSwap = vi.fn();
		onBeforeSwap(beforeSwap);
		const signInUrl = `${location.origin}/sign-in`;
		__routerTest.saveSnapshot(signInUrl, html('Cached'));
		const cached = __routerTest.snapshots.get(signInUrl);
		const loginDoc = '<!-- shell --><!doctype html><title>Sign in</title><main g-outlet><form></form></main>';
		vi.mocked(fetch).mockResolvedValueOnce({
			...response('Sign in', signInUrl), redirected: true, text: async () => loginDoc
		} as Response);

		const result = await refresh({ target: '#panel', strictSource: true, background: true });
		expect(result).toMatchObject({
			url: signInUrl, status: 200, outcome: 'invalid-response', committed: false, fallback: false
		});
		expect(beforeSwap).not.toHaveBeenCalled();
		expect(document.querySelector('#panel')).toBe(panel);
		expect(panel.firstChild).toBe(liveChild);
		expect(location.pathname).toBe('/start');
		expect(__routerTest.snapshots.get(signInUrl)).toBe(cached);
	});

	it('uses the requested CSS selector in full responses and preserves bare fragments', async () => {
		const panel = document.querySelector('#panel')!;
		panel.setAttribute('data-region', 'stock');
		vi.mocked(fetch)
			.mockResolvedValueOnce(new Response(
				'<html lang="en"><body><main g-outlet><aside id="panel">Wrong source</aside><aside data-region="stock">Matched source</aside></main></body></html>',
				{ headers: { 'Content-Type': 'text/html' } }
			))
			.mockResolvedValueOnce(new Response('<!-- <html> is mentioned in this comment --><p>Fragment</p>',
				{ headers: { 'Content-Type': 'text/html' } }
			));

		expect(await refresh({ target: '[data-region="stock"]', strictSource: true })).toMatchObject({
			outcome: 'success', committed: true
		});
		expect(panel.textContent).toBe('Matched source');
		expect(await refresh({ target: '#panel', strictSource: true })).toMatchObject({
			outcome: 'success', committed: true
		});
		expect(panel.textContent).toBe('Fragment');
	});

	it('requires an explicit live selector for strict source matching', async () => {
		await expect(refresh({ strictSource: true })).rejects.toThrow('target selector');
		expect(fetch).not.toHaveBeenCalled();
	});

	it('targets a partial without adopting the full document title', async () => {
		document.title = 'Original';
		await navigate('/partial', { target: '#panel', history: 'none', scroll: false });
		expect(document.title).toBe('Original'); expect(location.pathname).toBe('/start');
		expect(document.querySelector('#page #panel')?.textContent).toBe('Next');
	});
	it.each(['https://external.invalid/', 'javascript:alert(1)', 'https://user:secret@localhost/'])('rejects unsafe destinations before requests: %s', async url => {
		await expect(navigate(url)).rejects.toThrow(TypeError); expect(fetch).not.toHaveBeenCalled();
	});
	it('rejects a missing explicit target instead of replacing the page', async () => {
		await expect(navigate('/next', { target: '#missing' })).rejects.toThrow('target');
		expect(fetch).not.toHaveBeenCalled();
	});
	it('returns aborted without requesting for a pre-aborted signal', async () => {
		const abort = new AbortController(); abort.abort();
		expect(await navigate('/next', { signal: abort.signal })).toMatchObject({ outcome: 'aborted', committed: false });
		expect(fetch).not.toHaveBeenCalled();
	});

	it('does not cancel an active request when the next caller is already aborted', async () => {
		let resolve!: (value: Response) => void;
		vi.mocked(fetch).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
		const first = navigate('/first');
		const abort = new AbortController(); abort.abort();
		expect(await navigate('/ignored', { signal: abort.signal })).toMatchObject({ outcome: 'aborted', committed: false });
		resolve(response('First', `${location.origin}/first`));
		expect(await first).toMatchObject({ outcome: 'success', committed: true });
	});
	it('cancels an in-flight request without disposing the visible page', async () => {
		const dispose = vi.fn(); onBeforeSwap(dispose);
		vi.mocked(fetch).mockImplementation((_url, init) => new Promise((_resolve, reject) => {
			init!.signal!.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
		}));
		const abort = new AbortController(); const pending = navigate('/slow', { signal: abort.signal });
		abort.abort();
		expect(await pending).toMatchObject({ outcome: 'aborted', committed: false });
		expect(dispose).not.toHaveBeenCalled(); expect(document.querySelector('#panel')?.textContent).toBe('Original');
	});
	it('does not confuse results when a newer navigation supersedes a request', async () => {
		vi.mocked(fetch).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
			init!.signal!.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
		}));
		const first = navigate('/slow'); const second = navigate('/fast');
		expect(await first).toMatchObject({ outcome: 'aborted', committed: false });
		expect(await second).toMatchObject({ outcome: 'success', committed: true, url: `${location.origin}/fast` });
	});
});
