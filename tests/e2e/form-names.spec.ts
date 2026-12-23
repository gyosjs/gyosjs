import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	test(`${build} validates and submits when controls shadow elements and requestSubmit`, async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', error => errors.push(error.message));
		await page.route('**/form-runtime.js', route => route.fulfill({
			path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js`,
			contentType: 'text/javascript; charset=utf-8'
		}));
		await page.route('**/form-names', route => route.fulfill({
			contentType: 'text/html; charset=utf-8',
			body: `<!doctype html><meta charset="utf-8"><script src="/form-runtime.js"></script>
				<script>
					window.events = [];
					Gyos.scope('Editor', () => ({
						title: 'old',
						save() { window.events.push(this.title); }
					}));
				</script>
				<main g-scope="Editor">
					<form g-form="editor" g-submit="save">
						<input name="elements">
						<input name="title" g-model.debounce.5000="title" g-validate="required">
						<button>Save</button>
					</form>
					<form g-form="publish">
						<input id="requestSubmit" name="message" g-validate="required">
						<button name="intent" value="publish">Publish</button>
					</form>
				</main>`
		}));
		await page.goto('/form-names');
		await page.evaluate(() => {
			const w = window as any;
			document.forms[1].addEventListener('submit', event => {
				event.preventDefault();
				w.events.push((event.submitter as HTMLButtonElement).value);
			});
		});
		await page.fill('[name=title]', 'new');
		await page.getByText('Save').click();
		await expect.poll(() => page.evaluate(() => (window as any).events)).toEqual(['new']);
		await page.getByText('Publish').click();
		await page.waitForFunction(() => (window as any).Gyos.mountedScopes()
			.get(document.querySelector('main')).publish.$invalid());
		await page.fill('[name=message]', 'ready');
		await page.getByText('Publish').click();
		await expect.poll(() => page.evaluate(() => (window as any).events)).toEqual(['new', 'publish']);
		expect(errors).toEqual([]);
	});
}
