import { expect, test } from '@playwright/test';

const base = '/swap-lifecycle';
const bundle = '/gyos-dist/gyos.csp.auto.min.js';

function scopeMarkup(id: string, attributes = '') {
	return `<section id="${id}" ${attributes} g-scope="Lifecycle">
		<input id="${id}-input" g-ref="input" value="server"><button @click="increment()">Increment</button><output>{ count }</output>
	</section>`;
}

function registerProbe() {
	const w = window as any;
	w.__lifecycle = [];
	w.__effects = [];
	w.__widgetCalls = [];
	w.__tick = w.Gyos.signal(0);
	w.Gyos.scope('Lifecycle', () => {
		let id: string, listener: () => void;
		return {
			count: 0,
			increment() { this.count++; },
			onMount() {
				id = this.$refs.input.id.replace(/-input$/, '');
				w.__lifecycle.push(`mount:${id}`);
				this.$effect(() => { w.__effects.push(`${id}:${w.__tick.value}`); });
				listener = () => w.__widgetCalls.push(id);
				window.addEventListener('lifecycle-widget', listener);
			},
			onUnmount() {
				w.__lifecycle.push(`unmount:${id}`);
				window.removeEventListener('lifecycle-widget', listener);
			},
		};
	});
}

const markup = (head = '') => `<!doctype html><html><head><title>Lifecycle</title>
	<script src="${bundle}"></script><script src="${base}/probe.js" g-script-once></script>${head}</head><body g-boost>
	${scopeMarkup('outside')}<main id="app" g-outlet>
		<aside id="partial">${scopeMarkup('ordinary')}</aside>
		${scopeMarkup('island', 'g-persist="island"')}
	</main></body></html>`;

for (const swap of ['inner', 'morph', 'partial', 'abort', 'abort-committed'] as const) {
	test(`keeps scope, widget and focus lifecycles consistent across ${swap}`, async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', error => errors.push(error.message));
		let received!: () => void;
		const requestReceived = new Promise<void>(resolve => { received = resolve; });
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		await page.route(`**${base}/**`, async route => {
			const path = new URL(route.request().url()).pathname;
			if (path.endsWith('/probe.js')) {
				await route.fulfill({ contentType: 'text/javascript', body: `(${registerProbe.toString()})();` });
				return;
			}
			const pendingScript = path.endsWith('/pending.js');
			if (pendingScript || (swap === 'abort' && path.endsWith('/next'))) {
				received();
				await gate;
				await route.fulfill(pendingScript
					? { contentType: 'text/javascript', body: '' }
					: { contentType: 'text/html', body: markup() }).catch(() => {});
				return;
			}
			const head = swap === 'abort-committed' && path.endsWith('/next')
				? `<script src="${base}/pending.js"></script>` : '';
			const body = swap === 'partial' && path.endsWith('/next')
				? `<aside id="partial">${scopeMarkup('ordinary')}</aside>`
				: markup(head);
			await route.fulfill({ contentType: 'text/html', body });
		});
		try {
			await page.goto(`${base}/start`);
			await expect.poll(() => page.evaluate(() => (window as any).__lifecycle?.sort())).toEqual([
				'mount:island', 'mount:ordinary', 'mount:outside',
			]);
			await page.evaluate(() => {
				const w = window as any;
				w.__nodes = {
					outside: document.getElementById('outside'), ordinary: document.getElementById('ordinary'),
					island: document.getElementById('island'), input: document.getElementById('ordinary-input'),
				};
				w.__lifecycle.length = 0;
			});
			await page.locator('#island button').click();
			await expect(page.locator('#island output')).toHaveText('1');
			await page.locator('#ordinary-input').fill('draft');
			await expect(page.locator('#ordinary-input')).toBeFocused();
			await page.evaluate(({ base, swap }) => {
				const w = window as any;
				w.__controller = new AbortController();
				w.__visit = w.Gyos.navigate(`${base}/next`, {
					history: 'none', scroll: false, swap: swap === 'morph' ? 'morph' : 'inner',
					target: swap === 'partial' ? '#partial' : undefined, signal: w.__controller.signal,
				});
			}, { base, swap });
			const aborted = swap === 'abort' || swap === 'abort-committed';
			if (aborted) {
				await Promise.race([requestReceived, page.evaluate(() => (window as any).__visit)]);
				await page.evaluate(() => (window as any).__controller.abort());
			}
			expect(await page.evaluate(async () => {
				const { outcome, committed } = await (window as any).__visit;
				return { outcome, committed };
			})).toEqual({ outcome: aborted ? 'aborted' : 'success', committed: swap !== 'abort' });
			await expect(page.locator('[g-persist="island"]')).toHaveCount(1);
			await expect(page.locator('#island output')).toHaveText('1');

			const state = await page.evaluate(async () => {
				const w = window as any;
				w.__widgetCalls.length = 0;
				window.dispatchEvent(new Event('lifecycle-widget'));
				w.__tick.value++;
				await Promise.resolve();
				return {
					lifecycle: w.__lifecycle, effects: w.__effects.filter((entry: string) => entry.endsWith(':1')).sort(),
					widgets: w.__widgetCalls.sort(), focus: document.activeElement?.id,
					identity: Object.fromEntries(Object.entries(w.__nodes).map(([key, value]) =>
						[key, document.getElementById(key === 'input' ? 'ordinary-input' : key) === value])),
					value: (document.getElementById('ordinary-input') as HTMLInputElement).value,
				};
			});
			const keptInput = swap === 'morph' || swap === 'abort';
			expect(state).toEqual({
				lifecycle: swap === 'abort' ? [] : ['unmount:ordinary', 'mount:ordinary'],
				effects: ['island:1', 'ordinary:1', 'outside:1'], widgets: ['island', 'ordinary', 'outside'],
				focus: keptInput ? 'ordinary-input' : '', value: keptInput ? 'draft' : 'server',
				identity: { outside: true, island: true, ordinary: keptInput, input: keptInput },
			});
			await page.locator('#ordinary button').click();
			await expect(page.locator('#ordinary output')).toHaveText('1');
			expect(errors).toEqual([]);
		} finally { release(); }
	});
}
