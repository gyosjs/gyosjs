import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	for (const stage of ['abort-before', 'abort-after', 'complete']) {
		test(`${build} keeps row edits across a background morph (${stage})`, async ({ page }) => {
			const bundle = 'gyos.' + (build === 'csp' ? 'csp.' : '') + 'auto.min.js';
			if (build === 'standard') {
				await page.route('**/gyos-dist/' + bundle, route => route.fulfill({ path: 'dist/' + bundle, contentType: 'text/javascript' }));
			}
			const table = (order: string[]) => `<section id="panel"><table><tbody>${order.map(key =>
				`<tr id="row-${key}"><td><input g-model.debounce.500="${key}" value="${key}"></td></tr>`
			).join('')}</tbody></table><button @click="count++">Check</button></section>`;
			let release!: () => void;
			const gate = new Promise<void>(resolve => { release = resolve; });
			await page.route('**/row-delay.js', async route => {
				await gate;
				await route.fulfill({ contentType: 'application/javascript', body: 'void 0' }).catch(() => {});
			});
			await page.route('**/row-edit', async route => {
				if (route.request().isNavigationRequest()) {
					await route.fulfill({ contentType: 'text/html', body: `<!doctype html><head><script src="/gyos-dist/${bundle}"></script></head>
						<body g-boost><main g-outlet g-scope="{ a: 'a', b: 'b', count: 0 }">
						${table(['a', 'b'])}<output>{a}/{b}/{count}</output></main></body>` });
					return;
				}
				if (stage === 'abort-before') await gate;
				await route.fulfill({ contentType: 'text/html', body: table(['b', 'a']).replace('</section>',
					'<script src="/row-delay.js"></script></section>') }).catch(() => {});
			});
			try {
				await page.goto('/row-edit');
				const output = page.locator('output');
				await expect(output).toHaveText('a/b/0');
				await page.clock.install();
				await page.clock.pauseAt(new Date(Date.now() + 60_000));
				const a = page.locator('#row-a input');
				const b = page.locator('#row-b input');
				await a.fill('first');
				await a.evaluate((field: HTMLInputElement) => field.setSelectionRange(1, 3));
				await page.clock.runFor(100);
				const committed = stage !== 'abort-before';
				const blocked = page.waitForRequest(committed ? '**/row-delay.js' : '**/row-edit');
				await page.evaluate(() => {
					const w = window as any;
					w.fields = Array.from(document.querySelectorAll('input'));
					w.controller = new AbortController();
					w.refreshing = w.Gyos.refresh({
						target: '#panel', swap: 'morph', background: true, signal: w.controller.signal
					});
				});
				await blocked;
				expect(await page.locator('tr').evaluateAll(rows => rows.map(row => row.id))).toEqual(
					committed ? ['row-b', 'row-a'] : ['row-a', 'row-b']
				);
				await expect(a).toBeFocused();
				expect(await a.evaluate((field: HTMLInputElement) => [field.value, field.selectionStart, field.selectionEnd]))
					.toEqual(['first', 1, 3]);
				// The second row had no pending edit when the router detached its bindings.
				await b.fill('second');
				await page.clock.runFor(100);
				if (stage === 'complete') release();
				else await page.evaluate(() => (window as any).controller.abort());
				expect(await page.evaluate(async () => {
					const { outcome, committed } = await (window as any).refreshing;
					return { outcome, committed };
				})).toEqual({ outcome: stage === 'complete' ? 'success' : 'aborted', committed });
				expect(await page.evaluate(() => (window as any).fields.every((field: Element, index: number) =>
					field === document.querySelector(index ? '#row-b input' : '#row-a input')))).toBe(true);
				await expect(b).toBeFocused();
				expect(await b.inputValue()).toBe('second');
				await page.clock.runFor(299);
				await expect(output).toHaveText('a/b/0');
				await page.clock.runFor(1);
				await expect(output).toHaveText('first/b/0');
				await page.clock.runFor(100);
				await expect(output).toHaveText('first/second/0');
				await page.locator('button').evaluate((button: HTMLButtonElement) => button.click());
				await expect(output).toHaveText('first/second/1');
			} finally { release(); }
		});
	}

	test(`${build} accepts the first edit only for a compatible surviving model`, async ({ page }) => {
		const panel = (field: string) => `<section id="panel">
			<textarea g-model.trim="note"></textarea>
			<input g-model.debounce.100="${field}">
			<span g-scope="{ name: 'new' }"><input g-model="name"></span>
		</section>`;
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		await page.route('**/edit-delay.js', async route => {
			await gate;
			await route.fulfill({ contentType: 'application/javascript', body: 'void 0' });
		});
		await page.route('**/first-edit', route => route.fulfill({
			contentType: 'text/html', body: route.request().isNavigationRequest()
				? `<!doctype html><body g-boost><main g-outlet g-scope="{ note: 'old', a: 'a', b: 'b' }">
					${panel('a')}<output>{note}/{a}/{b}</output></main></body>`
				: panel('b').replace('</section>', '<script src="/edit-delay.js"></script></section>')
		}));
		try {
			await page.goto('/first-edit');
			await page.addScriptTag({ path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js` });
			await expect(page.locator('textarea')).toHaveValue('old');
			const blocked = page.waitForRequest('**/edit-delay.js');
			await page.evaluate(() => {
				const w = window as any;
				w.refreshing = w.Gyos.refresh({ target: '#panel', swap: 'morph', background: true });
			});
			await blocked;
			await page.locator('textarea').fill('  draft  ');
			await page.locator('#panel > input').fill('rebound');
			await page.locator('span input').fill('remounted');
			await expect(page.locator('output')).toHaveText('old/a/b');
			release();
			expect(await page.evaluate(async () => (await (window as any).refreshing).outcome)).toBe('success');
			await expect(page.locator('#panel > input')).toHaveValue('b');
			await expect(page.locator('span input')).toHaveValue('new');
			expect(await page.locator('textarea').inputValue()).toBe('draft');
			await expect(page.locator('output')).toHaveText('draft/a/b');
		} finally { release(); }
	});
}
