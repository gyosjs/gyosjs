import { expect, test } from '@playwright/test';

const scenarios = ['valid', 'invalid', 'removed', 'repurposed', 'replaced', 'during-swap', 'abort-invalid'] as const;

for (const build of ['standard', 'csp']) for (const scenario of scenarios) {
	test(`${build} g-form checks the current controls and submitter after partial refresh: ${scenario}`, async ({ page }) => {
		const invalid = scenario === 'invalid' || scenario === 'abort-invalid';
		const bundle = build === 'csp' ? 'gyos.csp.auto.min.js' : 'gyos.auto.min.js';
		if (build === 'standard') {
			await page.route('**/gyos-dist/' + bundle, route => route.fulfill({ path: 'dist/' + bundle, contentType: 'text/javascript' }));
		}
		const posts: Array<{ path: string; data: string }> = [];
		const form = (next: boolean) => {
			const changed = next && scenario === 'repurposed';
			const input = next ? '<input id="new" name="title" value="new" g-validate="nextCheck">' :
				'<input id="old" name="title" value="old" g-validate="slowCheck">';
			const button = next && scenario === 'removed' ? '' :
				`<button id="save" name="intent" value="${changed ? 'publish' : 'save'}" formaction="/edit/${changed ? 'publish' : 'save'}">Save</button>`;
			return `<form id="editor" g-form="editor" method="post" action="/edit/default" enctype="application/x-www-form-urlencoded">
				<section id="fields">${input}${button}${next ? '<script src="/edit/delay.js"></script>' : ''}</section>
				<span g-errors="title"></span></form>`;
		};
		let resume!: () => void;
		const scripts = new Promise<void>(resolve => { resume = resolve; });
		await page.route('**/edit/**', async route => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			if (request.method() === 'POST') {
				posts.push({ path, data: request.postData() || '' });
				return route.fulfill({ status: 422, contentType: 'text/html', body: '<p>Done</p>' });
			}
			if (path === '/edit/delay.js') {
				await scripts;
				return route.fulfill({ contentType: 'text/javascript', body: 'void 0' }).catch(() => {});
			}
			return route.fulfill({ contentType: 'text/html', body: `<!doctype html><head>
				<script src="/gyos-dist/${bundle}"></script></head>
				<body g-boost><main g-outlet g-scope="{}">${form(!request.isNavigationRequest())}</main></body>` });
		});

		try {
			await page.goto('/edit/start');
			const blocked = page.waitForRequest('**/edit/delay.js');
			await page.evaluate(({ scenario, invalid }) => {
				const w = window as any;
				w.checks = [];
				w.replays = 0;
				document.addEventListener('submit', () => w.replays++);
				const gate = new Promise<true>(resolve => { w.finishCheck = () => resolve(true); });
				w.Gyos.validator('slowCheck', (value: string) => { w.checks.push(value); return gate; });
				w.Gyos.validator('nextCheck', (value: string) => {
					w.checks.push(value);
					return invalid && value === 'new' ? 'Invalid title' : true;
				});
				const form = document.querySelector('form')!;
				const button = document.querySelector('button')!;
				form.requestSubmit(button);
				form.requestSubmit(button);
				const replace = scenario === 'replaced' || scenario === 'during-swap';
				w.controller = new AbortController();
				w.refreshing = w.Gyos.refresh({
					signal: w.controller.signal,
					target: replace ? '#editor' : '#fields', swap: replace ? 'replace' : 'morph', background: true
				});
			}, { scenario, invalid });
			await blocked;
			expect(await page.evaluate(() => (window as any).checks)).toEqual(['old']);
			const during = invalid || scenario === 'valid' || scenario === 'during-swap';
			const finish = () => page.evaluate(async () => {
				(window as any).finishCheck();
				// Allow validation microtasks and the next-task requestSubmit replay to run.
				await new Promise(resolve => setTimeout(() => setTimeout(resolve, 0), 0));
			});
			if (scenario === 'during-swap') {
				await page.evaluate(() => document.querySelector('form')!.requestSubmit(document.querySelector('button')!));
			}
			if (during) await finish();
			const early = await page.evaluate(() => (window as any).replays);
			const abort = scenario === 'abort-invalid';
			if (abort) await page.evaluate(() => (window as any).controller.abort());
			else resume();
			expect(await page.evaluate(async () => (await (window as any).refreshing).outcome)).toBe(abort ? 'aborted' : 'success');
			resume();
			if (!during) await finish();
			await page.evaluate(() => new Promise(resolve => setTimeout(() => setTimeout(resolve, 0), 0)));
			if (scenario === 'valid') {
				await expect.poll(() => posts.length).toBe(1);
				expect(posts).toEqual([{ path: '/edit/save', data: 'title=new&intent=save' }]);
			} else {
				expect(posts).toEqual([]);
			}
			expect(early).toBe(0);
			expect(await page.evaluate(() => (window as any).replays)).toBe(scenario === 'valid' ? 1 : 0);
			if (invalid || scenario === 'valid') {
				expect(await page.evaluate(() => (window as any).checks)).toEqual(['old', 'new']);
				if (invalid) await expect(page.locator('#editor span')).toHaveText('Invalid title');
			}
			if (invalid || scenario === 'during-swap' || scenario === 'repurposed' || scenario === 'replaced') {
				await page.locator('#new').fill('revised');
				await page.locator('#save').click();
				await expect.poll(() => posts.length).toBe(1);
				const action = scenario === 'repurposed' ? 'publish' : 'save';
				expect(posts).toEqual([{ path: '/edit/' + action, data: 'title=revised&intent=' + action }]);
			}
		} finally { resume(); }
	});
}
