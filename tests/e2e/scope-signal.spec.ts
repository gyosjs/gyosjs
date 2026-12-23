import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	test(`${build} keeps sibling observers when a morph remounts a shared scope`, async ({ page }) => {
		await page.route('**/shared.js', route => route.fulfill({
			contentType: 'text/javascript; charset=utf-8',
			path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js`
		}));
		const counter = '<div g-scope="Counter"><output>{count}</output></div>';
		await page.route('**/shared-counter', route => route.fulfill({
			contentType: 'text/html; charset=utf-8',
			body: route.request().isNavigationRequest()
				? '<!doctype html><meta charset="utf-8"><script src="/shared.js"></script><body g-boost><main g-outlet></main>'
				: `<section id="results">${counter}</section>`
		}));
		await page.goto('/shared-counter');
		const result = await page.evaluate(async html => {
			const G = (window as any).Gyos;
			const hits: number[] = [], disposed: number[] = [];
			let mounts = 0;
			G.scope('Counter', {
				count: 0,
				onMount() {
					const id = ++mounts;
					this.$watch('count', () => hits.push(id));
					this.$effect(() => () => { disposed.push(id); });
				}
			});
			const main = document.querySelector('main')!;
			main.innerHTML = html + '<section id="results">' + html + '</section>';
			G.mount(main.firstElementChild);
			G.mountTree(main.lastElementChild);
			const state = G.mountedScopes().get(main.firstElementChild);
			const visit = await G.refresh({ target: '#results', swap: 'morph', background: true });
			G.batch(() => state.count++);
			const text = main.textContent;
			const during = disposed.slice();
			G.cleanup(main);
			return { outcome: visit.outcome, text, hits, during, disposed };
		}, counter);
		expect(result).toEqual({ outcome: 'success', text: '11', hits: [1, 3], during: [2], disposed: [2, 1, 3] });
	});

	test(`${build} only aborts work for scopes leaving a refreshed outlet`, async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', error => errors.push(error.message));
		await page.route('**/scope.js', route => route.fulfill({
			contentType: 'text/javascript; charset=utf-8',
			path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js`
		}));
		const tools = '<b g-scope="SignalProbe"></b><i g-scope="SignalProbe" g-persist="signal"></i>';
		await page.route('**/scope-signal', route => route.fulfill({
			contentType: 'text/html; charset=utf-8',
			body: `<!doctype html><head><meta charset="utf-8"><script src="/scope.js"></script></head>
			<body g-boost><main g-outlet><section id="tools">${route.request().isNavigationRequest() ? '' : tools}</section></main></body>`
		}));
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		await page.route('**/slow-work', async route => {
			await gate;
			await route.fulfill({ body: 'late' }).catch(() => {});
		});
		try {
			await page.goto('/scope-signal');
			await page.waitForFunction(() => typeof (window as any).Gyos?.scope === 'function');
			const started = page.waitForRequest('**/slow-work');
			await page.evaluate(html => {
				const w = window as any;
				w.signals = [];
				w.hits = [];
				w.Gyos.scope('SignalProbe', (ctx: any) => {
					const id = w.signals.push(ctx.signal);
					return {
						onMount(mount: any) {
							if (mount !== ctx) throw new Error('Changed context');
							window.addEventListener('scope-ping', () => w.hits.push(id), { signal: ctx.signal });
							if (id === 1) {
								w.work = fetch('/slow-work', { signal: ctx.signal }).then(() => 'resolved', e => e.name);
							}
						}
					};
				});
				document.querySelector('#tools')!.innerHTML = html;
				w.Gyos.mountAll();
			}, tools);
			await started;
			const result = await page.evaluate(async () => {
				const w = window as any;
				const kept = document.querySelector('i');
				const visit = await w.Gyos.refresh({ target: '#tools' });
				window.dispatchEvent(new Event('scope-ping'));
				const signals = w.signals.map((s: AbortSignal) => s.aborted);
				w.Gyos.cleanup(document.querySelector('main'));
				window.dispatchEvent(new Event('scope-ping'));
				return { outcome: visit.outcome, work: await w.work, same: kept === document.querySelector('i'),
					signals, hits: w.hits, ended: w.signals.every((s: AbortSignal) => s.aborted) };
			});
			expect(result).toEqual({ outcome: 'success', work: 'AbortError', same: true,
				signals: [true, false, false], hits: [2, 3], ended: true });
			expect(errors).toEqual([]);
		} finally { release(); }
	});
}
