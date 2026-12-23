import { expect, test } from '@playwright/test';

const base = '/swap-lifecycle';
const bundle = '/gyos-dist/gyos.csp.auto.min.js';

test('Boost morph preserves exact preformatted text after client-side highlighting', async ({ page }) => {
	const plain = 'one\n  two\n\nthree';
	await page.route('**/code-example', route => route.fulfill({
		contentType: 'text/html; charset=utf-8',
		body: `<!doctype html><head><script src="${bundle}"></script></head>
			<body g-boost><main g-outlet><pre><code g-ignore>${plain}</code></pre></main></body>`
	}));
	await page.goto('/code-example');
	const result = await page.evaluate(async () => {
		const code = document.querySelector('code')!;
		code.innerHTML = '<span>one</span>\n  <span>two</span>\n\n<span>three</span>';
		const { outcome } = await (window as any).Gyos.refresh({ target: 'main', swap: 'morph' });
		return [outcome, code === document.querySelector('code'), code.textContent];
	});
	expect(result).toEqual(['success', true, plain]);
});

test('a morph reuses DOM nodes but reads the new provider on remount', async ({ page }) => {
	const panel = `<section id="panel" g-provide='{"theme":"dark"}'><article g-scope="Theme"><output>{theme}</output></article></section>`;
	await page.route('**/theme-form', route => route.fulfill({
		contentType: 'text/html; charset=utf-8',
		body: route.request().isNavigationRequest()
			? `<!doctype html><head><meta charset="utf-8"><script src="${bundle}"></script></head><body g-boost><main g-outlet></main></body>`
			: panel.replace('dark', 'light')
	}));
	await page.goto('/theme-form');
	await page.evaluate(html => {
		const G = (window as any).Gyos;
		G.scope('Theme', (ctx: any) => ({ theme: ctx.inject('theme') }));
		document.querySelector('main')!.innerHTML = html;
		G.mountAll();
	}, panel);
	await expect(page.locator('output')).toHaveText('dark');
	expect(await page.evaluate(async () => {
		const root = document.querySelector('#panel'), child = document.querySelector('article');
		const { outcome } = await (window as any).Gyos.refresh({ target: '#panel', swap: 'morph', background: true });
		return [outcome, root === document.querySelector('#panel'), child === document.querySelector('article')];
	})).toEqual(['success', true, true]);
	await expect(page.locator('output')).toHaveText('light');
});

test('partial morph keeps later input while an incoming script delays remount', async ({ page }) => {
	const editor = '<section id="editor"><input id="draft" g-model.debounce.500="query" value="server"></section>';
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	await page.route('**/draft-delay.js', async route => {
		await gate;
		await route.fulfill({ contentType: 'application/javascript', body: 'void 0' });
	});
	await page.route('**/draft-late', route => route.fulfill({
		contentType: 'text/html',
		body: route.request().isNavigationRequest()
			? `<!doctype html><head><script src="${bundle}"></script></head><body g-boost><main g-outlet g-scope="{ query: 'server' }">${editor}<output>{query}</output></main></body>`
			: editor.replace('</section>', '<script src="/draft-delay.js"></script></section>')
	}));
	await page.goto('/draft-late');
	await expect(page.locator('output')).toHaveText('server');
	await page.clock.install();
	await page.clock.pauseAt(new Date(Date.now() + 60_000));
	const input = page.locator('#draft');
	await input.fill('first');
	await page.clock.runFor(100);
	const loading = page.waitForRequest('**/draft-delay.js');
	await page.evaluate(() => {
		(window as any).pendingRefresh = (window as any).Gyos.refresh({ target: '#editor', swap: 'morph', background: true });
	});
	await loading;
	await input.pressSequentially('-second');
	await expect(input).toHaveValue('first-second');
	await page.clock.runFor(150);
	release();
	expect(await page.evaluate(async () => (await (window as any).pendingRefresh).outcome)).toBe('success');
	await expect(input).toHaveValue('first-second');
	await page.clock.runFor(349);
	await expect(page.locator('output')).toHaveText('server');
	await page.clock.runFor(1);
	await expect(page.locator('output')).toHaveText('first-second');
});

test('background partial morph retains a focused debounced text draft', async ({ page }) => {
	const editor = '<section id="editor"><input id="draft" g-model.debounce.500="query" value="server"></section>';
	await page.route('**/draft-form', route => route.fulfill({
		contentType: 'text/html',
		body: route.request().isNavigationRequest()
			? `<!doctype html><head><script src="${bundle}"></script></head><body g-boost><main g-outlet g-scope="{ query: 'server' }">${editor}<output>{query}</output></main></body>`
			: editor.replace('</section>', '<b>Updated</b></section>')
	}));
	await page.goto('/draft-form');
	await expect(page.locator('output')).toHaveText('server');
	await page.clock.install();
	await page.clock.pauseAt(new Date(Date.now() + 60_000));
	await page.locator('#draft').evaluate((element: HTMLInputElement) => {
		element.focus();
		element.value = 'draft text';
		element.setSelectionRange(1, 4);
		element.dispatchEvent(new Event('input', { bubbles: true }));
	});
	await page.clock.runFor(100);
	const result = await page.evaluate(async () => {
		const input = document.querySelector<HTMLInputElement>('#draft')!;
		const { outcome } = await (window as any).Gyos.refresh({ target: '#editor', swap: 'morph', background: true });
		return { outcome, sameNode: document.querySelector('#draft') === input, focused: document.activeElement === input, value: input.value, selection: [input.selectionStart, input.selectionEnd] };
	});
	expect(result).toEqual({ outcome: 'success', sameNode: true, focused: true, value: 'draft text', selection: [1, 4] });
	await expect(page.locator('#editor b')).toHaveText('Updated');
	await page.clock.runFor(399);
	await expect(page.locator('output')).toHaveText('server');
	await page.clock.runFor(1);
	await expect(page.locator('output')).toHaveText('draft text');
});

for (const fallback of [false, true]) {
	test(`morph rotates keyed rows with a focused dirty input (fallback=${fallback})`, async ({ page }) => {
		await page.route('**/keyed-table/*', route => {
			const next = route.request().url().endsWith('/next');
			const order = next ? ['b', 'c', 'd', 'a'] : ['a', 'b', 'c', 'd'];
			const rows = order.map(id => `<tr id="${id}"><td>${id}-${next ? 'new' : 'old'}</td><td><input value="server"></td></tr>`);
			return route.fulfill({ contentType: 'text/html', body: `<!doctype html><head><script src="${bundle}"></script></head>
				<body g-boost><main g-outlet><table><tbody>${rows.join('\n')}</tbody></table></main></body>` });
		});
		await page.goto('/keyed-table/start');
		await page.locator('#a input').fill('draft');
		const result = await page.evaluate(async forceFallback => {
			const body = document.querySelector('tbody')!;
			if (forceFallback) Object.defineProperty(body, 'moveBefore', { value: undefined });
			const nativeMove = typeof (body as any).moveBefore === 'function';
			const originals = new Map(Array.from(body.rows, row => [row.id, row]));
			const field = body.querySelector('input')!;
			field.setSelectionRange(1, 4);
			let moves = 0;
			const observer = new MutationObserver(records => {
				for (const record of records) moves += record.addedNodes.length;
			});
			observer.observe(body, { childList: true });
			await (window as any).Gyos.navigate('/keyed-table/next', { swap: 'morph', scroll: false });
			observer.disconnect();
			return {
				nativeMove, moves, same: Array.from(body.rows).every(row => row === originals.get(row.id)),
				labels: Array.from(body.rows, row => row.cells[0].textContent),
				focused: field === document.activeElement, value: field.value, selection: [field.selectionStart, field.selectionEnd],
			};
		}, fallback);
		expect(result.moves).toBe(result.nativeMove ? 1 : 3);
		expect(result.same).toBe(true);
		expect(result.labels).toEqual(['b-new', 'c-new', 'd-new', 'a-new']);
		expect(result.focused).toBe(true);
		expect(result.value).toBe('draft');
		expect(result.selection).toEqual([1, 4]);
	});
}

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
