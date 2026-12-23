import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	for (const response of ['fragment', 'document']) {
		test(`${build} restores the catalog after a ${response} snapshot and an outlet visit`, async ({ page }) => {
			let reads = 0;
			await page.route('**/snapshot-runtime.js', route => route.fulfill({
				contentType: 'text/javascript; charset=utf-8',
				path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js`
			}));
			await page.route('**/catalog/*', route => {
				const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
				const results = `<section id="results" g-snapshot>${name}</section>`;
				const partial = name === 'tea' && ++reads === 1 && response === 'fragment';
				const content = name === 'other' ? '<h1>Other</h1>'
					: `<h1>Catalog</h1><input g-persist="draft" id="draft">${results}`;
				return route.fulfill({ contentType: 'text/html; charset=utf-8', body: partial ? results : `<!doctype html>
					<html lang="${name === 'other' ? 'vi' : 'en'}"><head><meta charset="utf-8"><title>${name}</title>
					<script src="/snapshot-runtime.js"></script></head>
					<body g-boost><main g-outlet>${content}</main></body></html>` });
			});
			await page.goto('/catalog/start');
			await page.fill('#draft', 'unsent');
			await page.evaluate(async () => {
				const gyos = (window as any).Gyos;
				(window as any).draftNode = document.getElementById('draft');
				await gyos.navigate('/catalog/tea', { target: '#results', swap: 'morph' });
			});
			await expect(page.locator('#results')).toHaveText('tea');
			await page.evaluate(async () => { await (window as any).Gyos.navigate('/catalog/other'); });
			await expect(page.locator('h1')).toHaveText('Other');
			await page.goBack();
			await expect(page.locator('#results')).toHaveText('tea');
			await expect(page.locator('h1')).toHaveText('Catalog');
			await expect(page).toHaveTitle('tea');
			await expect(page.locator('html')).toHaveAttribute('lang', 'en');
			await expect(page.locator('main #draft')).toHaveValue('unsent');
			expect(await page.locator('main #draft').evaluate(el => el === (window as any).draftNode)).toBe(true);
			expect(reads).toBe(response === 'fragment' ? 2 : 1);
		});
	}
}
