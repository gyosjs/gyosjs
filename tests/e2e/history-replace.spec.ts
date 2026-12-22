import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	for (const mode of ['same', 'other', 'outlet'] as const) {
		test(`${build} restores a replaced partial history entry from both directions (${mode})`, async ({ page }) => {
			const reads: string[] = [];
			await page.route('**/history-runtime.js', route => route.fulfill({
				contentType: 'text/javascript; charset=utf-8',
				path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js`
			}));
			await page.route('**/replace-history/*', route => {
				const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
				if (route.request().resourceType() === 'fetch') reads.push(name);
				const panel = mode === 'other' && name === 'green' ? 'blue' : name;
				const sidebar = mode !== 'same' && name === 'green' ? 'new' : 'original';
				return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
					<head><meta charset="utf-8"><script src="/history-runtime.js"></script></head>
					<body g-boost><main g-outlet><div id="panel">${panel}</div><aside id="sidebar">${sidebar}</aside></main></body>` });
			});
			await page.goto('/replace-history/start');
			const visit = (name: string, target?: string, replace = false) => page.evaluate(async options => {
				const result = await (window as any).Gyos.navigate('/replace-history/' + options.name, {
					history: options.replace ? 'replace' : 'push', target: options.target, scroll: false
				});
				return result.outcome;
			}, { name, target, replace });
			const check = async (name: string) => {
				await expect(page).toHaveURL(new RegExp('/replace-history/' + name + '$'));
				await expect(page.locator('#panel')).toHaveText(mode === 'other' && name === 'green' ? 'blue' : name);
				await expect(page.locator('#sidebar')).toHaveText(mode !== 'same' && name === 'green' ? 'new' : 'original');
			};
			const move = async (direction: 'back' | 'forward', name: string) => {
				expect(await page.evaluate(direction => new Promise(resolve => {
					const off = (window as any).Gyos.onNavigationEnd((context: any) => {
						off();
						resolve(context.outcome);
					});
					history[direction]();
				}), direction)).toBe('success');
				await check(name);
			};
			expect(await visit('blue', '#panel')).toBe('success');
			expect(await visit('last', '#panel')).toBe('success');
			await move('back', 'blue');
			const before = await page.evaluate(() => history.length);
			const target = mode === 'same' ? '#panel' : mode === 'other' ? '#sidebar' : undefined;
			expect(await visit('green', target, true)).toBe('success');
			await check('green');
			expect(await page.evaluate(() => history.length)).toBe(before);
			await move('back', 'start');
			await move('forward', 'green');
			await move('forward', 'last');
			await move('back', 'green');
			if (mode === 'same') expect(reads).toEqual(['blue', 'last', 'green']);
		});
	}
}
