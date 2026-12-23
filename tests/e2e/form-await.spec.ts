import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	test(`${build} checks the new *await field while the old validator is still pending`, async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', error => errors.push(error.message));
		await page.route('**/await-runtime.js', route => route.fulfill({
			path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js`,
			contentType: 'text/javascript; charset=utf-8'
		}));
		await page.route('**/form-await', route => route.fulfill({
			contentType: 'text/html; charset=utf-8',
			body: `<!doctype html><meta charset="utf-8"><script src="/await-runtime.js"></script>
				<script>
					window.saved = [];
					Gyos.validator('checkOld', () => new Promise(done => { window.finishOld = done; }));
					Gyos.scope('Contact', () => ({
						request: new Promise(done => { window.switchField = done; }),
						phone: '',
						save() { window.saved.push(this.phone); }
					}));
				</script>
				<main g-scope="Contact">
					<form g-form="editor" g-submit="save">
						<section *await="request">
							<input *pending name="email" value="old" g-validate="checkOld">
							<input *then name="phone" g-model.debounce.5000="phone" g-validate="required">
						</section>
						<!-- Reserve space so clearing the error on blur cannot move the button during a click. -->
						<div style="min-height: 2em"><span g-errors="phone"></span></div>
						<button>Save</button>
					</form>
				</main>`
		}));
		await page.goto('/form-await');
		await page.getByText('Save').click();
		await page.evaluate(() => {
			const w = window as any;
			if (!w.finishOld) throw new Error('Old validation did not start');
			w.switchField(true);
		});
		await expect(page.locator('form div')).not.toHaveText('');
		expect(await page.evaluate(() => (window as any).saved)).toEqual([]);
		await page.fill('[name=phone]', '123456');
		await page.getByText('Save').click();
		await expect.poll(() => page.evaluate(() => (window as any).saved)).toEqual(['123456']);
		await page.evaluate(() => (window as any).finishOld('late error'));
		await expect(page.locator('form div')).toHaveText('');
		expect(await page.evaluate(() => (window as any).saved)).toEqual(['123456']);
		expect(errors).toEqual([]);
	});
}
