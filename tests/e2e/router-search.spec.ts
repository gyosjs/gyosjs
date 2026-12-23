import { expect, test, type Page } from '@playwright/test';

async function openSearch(page: Page, build: string, query = '', extraControls = '') {
	const reads: string[] = [];
	const errors: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	await page.route('**/search-delay.js', async route => {
		await gate;
		await route.fulfill({ contentType: 'text/javascript', body: '/* ready */' });
	});
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/search-runtime.js', route => route.fulfill({
		contentType: 'text/javascript; charset=utf-8',
		path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js`
	}));
	await page.route('**/products*', async route => {
		const url = new URL(route.request().url());
		const params = url.searchParams;
		if (!route.request().isNavigationRequest()) reads.push(url.search);
		if (params.get('q') === 'slow' || params.has('page')) await gate;
		const text = (params.get('q') || 'All') + '/' + (params.get('kind') || 'any');
		await route.fulfill({
			contentType: 'text/html; charset=utf-8',
			headers: build === 'csp' ? { 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'" } : {},
			body: `<!doctype html><head><meta charset="utf-8"><script src="/search-runtime.js"></script></head>
			<body g-boost><main g-outlet>
			<form method="get" action="/products" g-search="150" g-target="#results">
					${extraControls}
				<input name="store" type="hidden" value="north">
				<input name="q" type="search" aria-label="Search">
				<select name="kind"><option value="">Any</option><option value="book">Books</option></select>
				<button>Search</button>
			</form>
			<section id="results" aria-live="polite">${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}${
				params.get('q') === 'script' ? '<script src="/search-delay.js"></script>' : ''
			}</section>
			<a href="/products?page=2" g-target="#results">Next</a>
			</main></body>`
		}).catch(() => {}); // The superseded transport may already be closed.
	});
	await page.goto('/products' + query);
	await page.waitForFunction(() => typeof (window as any).Gyos?.navigate === 'function');
	return { reads, errors, release, input: page.getByRole('searchbox'), results: page.locator('#results') };
}

for (const build of ['standard', 'csp']) {
	test(`${build} preserves field names that overlap native form properties`, async ({ page }) => {
		const { reads, errors, input, results } = await openSearch(page, build, '?q=old', `
			<input type="hidden" name="elements" value="all">
			<input type="hidden" name="checkValidity" value="yes">
		`);
		await expect(input).toHaveValue('old');
		await input.evaluate(el => el.setAttribute('pattern', '[a-z]+'));
		await input.evaluate(el => el.addEventListener('invalid', () => el.setAttribute('data-invalid', ''), { once: true }));
		await input.fill('123');
		await expect(input).toHaveAttribute('data-invalid', '');
		expect(reads).toHaveLength(0);
		await input.fill('tea');
		await expect(results).toHaveText('tea/any', { timeout: 3000 });
		expect(reads).toEqual(['?elements=all&checkValidity=yes&store=north&q=tea&kind=']);
		await page.goBack();
		await expect(input).toHaveValue('old');
		expect(errors).toEqual([]);
	});

	test(`${build} reads search options even when control IDs overlap form methods`, async ({ page }) => {
		const ids = ['elements', 'checkValidity', 'getAttribute', 'hasAttribute', 'closest',
			'matches', 'contains', 'querySelector', 'isConnected', 'enctype', 'attributes', 'getAttributeNames'];
		const { reads, errors, results } = await openSearch(page, build, '',
			ids.map(id => `<input type="hidden" id="${id}">`).join(''));
		// Role locators also read getAttribute on the surrounding form.
		await page.evaluate(() => {
			(window as any).Gyos.mountTree(document.querySelector('main'));
			const input = document.querySelector<HTMLInputElement>('input[type=search]')!;
			input.value = 'coffee';
			input.dispatchEvent(new Event('input', { bubbles: true }));
			input.form!.requestSubmit();
		});
		await expect(results).toHaveText('coffee/any', { timeout: 3000 });
		expect(reads).toEqual(['?store=north&q=coffee&kind=']);
		await page.evaluate(() => (window as any).Gyos.cleanup(document.querySelector('main')));
		expect(errors).toEqual([]);
	});

	test(`${build} sends only the latest edit after a slow result script`, async ({ page }) => {
		const { reads, errors, release, input, results } = await openSearch(page, build);
		try {
			const length = await page.evaluate(() => history.length);
			const script = page.waitForRequest('**/search-delay.js');
			await input.fill('script');
			await script;
			await input.fill('intermediate');
			await input.press('Enter');
			await input.fill('latest');
			await input.press('Enter');
			expect(reads).toHaveLength(1);
			release();
			await expect(results).toHaveText('latest/any');
			expect(reads).toEqual(['?store=north&q=script&kind=', '?store=north&q=latest&kind=']);
			expect(await page.evaluate(() => history.length)).toBe(length + 1);
			expect(errors).toEqual([]);
		} finally { release(); }
	});

	test(`${build} handles IME, stale results, Enter and partial history without a scope`, async ({ page }) => {
		const { reads, errors, release, input, results } = await openSearch(page, build);
		try {
			const length = await page.evaluate(() => history.length);
			await input.focus();
			await input.evaluate((el: HTMLInputElement) => {
				el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
				el.value = 'intermediate';
				el.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
			});
			await page.waitForTimeout(250);
			expect(reads).toEqual([]);
			const slow = page.waitForRequest(req => new URL(req.url()).searchParams.get('q') === 'slow');
			await input.evaluate((el: HTMLInputElement) => {
				el.value = 'slow';
				el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
				el.dispatchEvent(new InputEvent('input', { bubbles: true }));
			});
			await slow;
			await input.fill('cà phê');
			await expect(results).toHaveText('cà phê/any');
			release();
			await expect(input).toBeFocused();
			await page.selectOption('select', 'book');
			await expect(results).toHaveText('cà phê/book');
			await input.fill('new');
			await input.press('Enter');
			await expect(results).toHaveText('new/book');
			await page.waitForTimeout(250);
			expect(reads).toHaveLength(4);
			expect(reads[3]).toBe('?store=north&q=new&kind=book');
			expect(await page.evaluate(() => history.length)).toBe(length + 1);
			await page.goBack();
			await expect(results).toHaveText('All/any');
			await expect(input).toHaveValue('');
			await expect(page.locator('select')).toHaveValue('');
			await page.goForward();
			await expect(results).toHaveText('new/book');
			await expect(input).toHaveValue('new');
			await expect(page.locator('select')).toHaveValue('book');
			expect(reads).toHaveLength(4);
			expect(errors).toEqual([]);
		} finally { release(); }
	});

	test(`${build} yields to pagination and keeps its history entry`, async ({ page }) => {
		const { reads, errors, release, input, results } = await openSearch(page, build, '?q=saved&kind=book');
		try {
			await expect(input).toHaveValue('saved');
			await expect(page.locator('select')).toHaveValue('book');
			await input.fill('first');
			await expect(results).toHaveText('first/book');
			const next = page.waitForRequest(req => new URL(req.url()).search === '?page=2');
			await input.evaluate((el: HTMLInputElement) => {
				el.value = 'queued';
				el.dispatchEvent(new Event('input', { bubbles: true }));
				document.querySelector('a')!.click();
			});
			await next;
			await input.fill('during navigation');
			await page.waitForTimeout(250);
			release();
			await expect(page).toHaveURL(/\?page=2$/);
			await expect(results).toHaveText('All/any');
			expect(reads.slice(1)).toEqual(['?page=2']);
			await input.fill('last');
			await expect(results).toHaveText('last/book');
			await page.goBack();
			await expect(page).toHaveURL(/\?page=2$/);
			await expect(results).toHaveText('All/any');
			await expect(input).toHaveValue('');
			expect(errors).toEqual([]);
		} finally { release(); }
	});
}
