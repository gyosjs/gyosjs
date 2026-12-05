import { expect, test, type Page } from '@playwright/test';

function html(content: string, nonce: string, head = '', locale = 'lang="en" dir="ltr"', bodyOutlet = false) {
	return `<!doctype html><html ${locale}><head><meta name="csp-nonce" content="${nonce}"><title>Dogfood</title>
	<link rel="stylesheet" nonce="${nonce}" href="/gyos-dist/gyos.css">
	<script nonce="${nonce}" src="/gyos-dist/gyos.csp.auto.min.js"></script>${head}</head>
	<body g-boost ${bodyOutlet ? 'g-outlet g-snapshot' : ''}>${bodyOutlet ? content : `<main g-outlet g-snapshot>${content}</main>`}</body></html>`;
}

async function observe(page: Page) {
	await page.addInitScript(() => {
		(window as any).__violations = [];
		document.addEventListener('securitypolicyviolation', event => (window as any).__violations.push(event.effectiveDirective));
	});
}

function headers(nonce: string) {
	return { 'Content-Security-Policy': `default-src 'self'; script-src 'nonce-${nonce}' 'strict-dynamic'; style-src 'self' 'nonce-${nonce}'; object-src 'none'; base-uri 'self'` };
}

async function registerHooks(page: Page) {
	await page.waitForFunction(() => !!(window as any).Gyos);
	await page.evaluate(() => {
		const w = window as any;
		w.__outcomes = []; w.__forms = []; w.__swaps = 0; w.__after = 0;
		w.Gyos.onBeforeSwap(() => w.__swaps++);
		w.Gyos.onAfterNavigate(() => w.__after++);
		w.Gyos.onNavigationEnd((ctx: any) => w.__outcomes.push({ outcome: ctx.outcome, status: ctx.status, committed: ctx.committed }));
		document.addEventListener('gyos:form-start', () => w.__forms.push('start'));
		document.addEventListener('gyos:form-end', () => w.__forms.push('end'));
	});
}

test('visits fresh inventory HTML after hover and a successful stocktake POST', async ({ page }) => {
	let stock = 0;
	const reads: number[] = [];
	let saves = 0;
	await page.route('**/preload-inventory/**', async route => {
		const path = new URL(route.request().url()).pathname;
		const saved = route.request().method() === 'POST';
		if (saved) {
			stock = 1;
			saves++;
		}
		const list = path.endsWith('/products');
		if (list) reads.push(stock);
		const content = list ? `<p>${stock} in stock</p>` : `
			<a href="/preload-inventory/products" g-preload>Products</a>
			<form action="/preload-inventory/save" method="post"><button>Save</button></form>
			${saved ? '<p>Stocktake saved</p>' : ''}`;
		return route.fulfill({ contentType: 'text/html', headers: headers('app'), body: html(content, 'app') });
	});
	await page.goto('/preload-inventory/start');
	await registerHooks(page);
	const products = page.getByRole('link', { name: 'Products' });
	await Promise.all([
		page.waitForResponse(r => r.url().endsWith('/products')).then(r => r.finished()),
		products.hover()
	]);
	await page.mouse.move(0, 0);
	await page.getByRole('button', { name: 'Save' }).press('Enter');
	await expect(page.getByText('Stocktake saved')).toBeVisible();
	await products.press('Enter');
	await expect(page.getByText('1 in stock')).toBeVisible();
	expect(reads).toEqual([0, 1]);
	expect(saves).toBe(1);
});

for (const swap of ['full', 'partial']) {
	test(`consumes one preload while the pointer stays over a ${swap} swap`, async ({ page }) => {
		const gets: string[] = [];
		const products = '/hover-preload/products';
		const partial = swap === 'partial' ? 'g-target="#panel" g-current-state' : '';
		await page.route('**/hover-preload/**', route => {
			const { pathname, search } = new URL(route.request().url());
			if (pathname === products) gets.push(search);
			const label = pathname === products ? 'Updated' : 'Initial';
			const panel = `<div id="panel">${label}</div>`;
			const content = swap === 'partial' && pathname === products
				? panel : `<a href="${products}" g-preload ${partial}><span>Products</span></a>${panel}`;
			return route.fulfill({ contentType: 'text/html', headers: headers('app'), body: html(content, 'app') });
		});

		await page.goto('/hover-preload/start');
		await registerHooks(page);
		const link = page.getByRole('link', { name: 'Products' });
		const hit = link.locator('span');
		await page.evaluate(() => {
			document.addEventListener('mousemove', event => {
				(window as any).__hoverPoint = { clientX: event.clientX, clientY: event.clientY };
			});
		});
		await Promise.all([page.waitForResponse(r => r.url().endsWith(products)), hit.hover()]);
		await hit.click();
		await expect(page.locator('#panel')).toHaveText('Updated');
		await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(1);

		// Make the stationary hit-test notification explicit on engines that don't send it.
		const notifyStationaryHover = () => hit.evaluate(node => {
			node.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, ...(window as any).__hoverPoint }));
		});
		await notifyStationaryHover();
		await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
		expect(gets).toEqual(['']);

		await page.mouse.move(50, 250);
		await Promise.all([page.waitForResponse(r => r.url().endsWith(products)), hit.hover()]);
		expect(gets).toEqual(['', '']);
		await hit.click();
		await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(2);
		await link.evaluate((element: HTMLAnchorElement) => { element.search = '?page=2'; });
		await Promise.all([page.waitForResponse(r => r.url().endsWith('?page=2')), notifyStationaryHover()]);
		expect(gets).toEqual(['', '', '?page=2']);
	});
}

for (const runtime of ['standard', 'csp']) {
	test(`resolves ordinary links, hover preload and native tabs with a document base (${runtime})`, async ({ page, context }) => {
		const requests: string[] = [];
		await context.route('**/gyos-dist/gyos.auto.min.js', route =>
			route.fulfill({ path: 'dist/gyos.auto.min.js', contentType: 'text/javascript' }));
		await context.route('**/anchor-base/**', route => {
			const path = new URL(route.request().url()).pathname;
			requests.push(`${route.request().resourceType()} ${path}`);
			const initial = path.endsWith('/start');
			const links = `<a href="tab" g-preload>New tab</a>
				<div g-no-boost><a href="skip" target="_self" g-preload>Skip</a></div>
				<div id="preview"><a href="preview" target="_self" g-preload g-target="#preview" g-current-state>Preview</a></div>
				<a href="product" target="_self" g-preload>Product</a>`;
			if (path.endsWith('/preview')) return route.fulfill({ contentType: 'text/html', body: '<div id="preview">Ready</div>' });
			let body = html(initial ? links : '<a href="details">Details</a>', 'app',
				initial ? '<base href="/anchor-base/catalog/" target="_blank">' : '');
			if (runtime === 'standard') body = body.replace('gyos.csp.auto.min.js', 'gyos.auto.min.js');
			return route.fulfill({ contentType: 'text/html', headers: runtime === 'csp' ? headers('app') : {}, body });
		});

		await page.goto('/anchor-base/admin/start');
		await registerHooks(page);
		await page.getByText('Skip', { exact: true }).hover();
		const link = page.getByRole('link', { name: 'New tab' });
		const [tab] = await Promise.all([page.waitForEvent('popup'), link.click()]);
		await expect(tab).toHaveURL(url => url.pathname === '/anchor-base/catalog/tab');
		await tab.close();
		await expect(page).toHaveURL(url => url.pathname === '/anchor-base/admin/start');

		const preview = page.getByRole('link', { name: 'Preview' });
		await Promise.all([page.waitForResponse(response => response.url().endsWith('/catalog/preview')), preview.hover()]);
		await preview.click();
		await expect(page.locator('#preview')).toHaveText('Ready');
		await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(1);
		await page.getByRole('link', { name: 'Product' }).click();
		await expect(page).toHaveURL(url => url.pathname === '/anchor-base/catalog/product');
		await expect(page.locator('base')).toHaveCount(0);
		expect(requests.filter(request => request.startsWith('fetch '))).toEqual(['fetch /anchor-base/catalog/preview']);
		expect(requests.filter(request => request.endsWith('/catalog/product'))).toEqual(['document /anchor-base/catalog/product']);
		await page.goBack();
		await expect(page.getByRole('link', { name: 'Product' })).toBeVisible();
		await expect(page.locator('base')).toHaveAttribute('target', '_blank');
	});
}

for (const mode of ['relative', 'base', 'runtime-persist']) {
	test(`retains a pending ${mode} head provider through boost and history`, async ({ page }) => {
		await observe(page);
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		let sequence = 0;
		await page.route('**/dogfood/**', async route => {
			const url = new URL(route.request().url());
			if (url.pathname.endsWith('/provider.js')) {
				await gate;
				return route.fulfill({ contentType: 'text/javascript', body: 'window.__providerRuns = (window.__providerRuns || 0) + 1;' });
			}
			const nonce = `page-${++sequence}`;
			const initialBase = mode === 'base' && url.pathname.endsWith('/a');
			const base = initialBase ? '<base href="/dogfood/assets/">' : '';
			const src = initialBase ? 'provider.js' : mode === 'base' ? '/dogfood/assets/provider.js' : '/dogfood/provider.js';
			const provider = mode === 'runtime-persist' ? '' : `<script id="provider" async nonce="${nonce}" src="${src}"></script>`;
			// Visits that retain a base-URL shell explicitly preserve its head.
			const keepHead = mode === 'base' ? 'g-current-head' : '';
			await route.fulfill({ contentType: 'text/html', headers: headers(nonce), body: html(`<a href="/dogfood/b" ${keepHead}>B</a><a href="/dogfood/c" ${keepHead}>C</a>`, nonce, base + provider) });
		});
		try {
			await page.goto('/dogfood/a', { waitUntil: 'domcontentloaded' });
			await registerHooks(page);
			await page.evaluate(runtime => {
				if (runtime) {
					const script = document.createElement('script'); script.id = 'provider'; script.src = '/dogfood/provider.js';
					script.setAttribute('g-head-persist', 'analytics'); document.head.appendChild(script);
				}
				(window as any).__originalProvider = document.getElementById('provider');
			}, mode === 'runtime-persist');
			await page.getByRole('link', { name: 'B', exact: true }).click();
			await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(1);
			expect(await page.evaluate(() => document.getElementById('provider') === (window as any).__originalProvider)).toBe(true);
			release();
			await expect.poll(() => page.evaluate(() => (window as any).__providerRuns)).toBe(1);
			await page.getByRole('link', { name: 'C', exact: true }).click();
			await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(2);
			await page.goBack();
			await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(3);
			expect(await page.evaluate(() => (window as any).__providerRuns)).toBe(1);
			expect(await page.evaluate(() => (window as any).__violations)).toEqual([]);
		} finally { release(); }
	});
}

for (const policy of ["'none'", "'self'"]) {
	test(`leaves incoming base handling to native CSP base-uri ${policy}`, async ({ page }) => {
		await page.route('https://untrusted.invalid/**', route => {
			return route.fulfill({ contentType: 'text/javascript', body: 'window.__wrongBase = true;' });
		});
		await page.route('**/dogfood/**', route => {
			const path = new URL(route.request().url()).pathname;
			if (path.endsWith('/app.js')) {
				return route.fulfill({ contentType: 'text/javascript', body: path === '/dogfood/next/app.js'
					? 'window.__nativeScript = true;' : 'window.__wrongBase = true;' });
			}
			const next = path.endsWith('/next/page');
			const base = policy === "'none'" ? '/dogfood/other/' : 'https://untrusted.invalid/';
			return route.fulfill({ contentType: 'text/html', headers: {
				'Content-Security-Policy': headers('active')['Content-Security-Policy'].replace("base-uri 'self'", `base-uri ${policy}`)
			}, body: html(next ? '<p>Destination</p>' : '<a href="/dogfood/next/page">Next</a>', 'active',
				next ? `<base href="${base}"><script nonce="active" src="app.js"></script>` : '') });
		});
		await page.goto('/dogfood/start');
		await page.evaluate(() => { (window as any).__initialDocument = true; });
		await page.getByRole('link', { name: 'Next', exact: true }).click();
		await page.waitForURL('**/dogfood/next/page', { waitUntil: 'load' });
		await expect.poll(() => page.evaluate(() => (window as any).__nativeScript)).toBe(true);
		expect(await page.evaluate(() => (window as any).__initialDocument)).toBeUndefined();
		// Native speculative preloads may fetch a blocked base; they must not execute.
		expect(await page.evaluate(() => (window as any).__wrongBase)).toBeUndefined();
	});
}

test('body outlet keeps progress and restores language through snapshot back/forward', async ({ page }) => {
	await observe(page); let sequence = 0;
	await page.route('**/dogfood/**', route => {
		const path = new URL(route.request().url()).pathname;
		const attrs = path.endsWith('/b') ? 'lang="ar" dir="rtl"' : path.endsWith('/c') ? '' : 'lang="en" dir="ltr"';
		const nonce = `page-${++sequence}`;
		return route.fulfill({ contentType: 'text/html', headers: headers(nonce), body: html('<a href="/dogfood/b">B</a><a href="/dogfood/c">C</a>', nonce, '', attrs, true) });
	});
	await page.goto('/dogfood/a'); await registerHooks(page);
	await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
	await page.getByRole('link', { name: 'B', exact: true }).click();
	await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(1);
	await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
	await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
	await expect(page.locator('#gyos-progress-bar')).toHaveCount(1);
	await page.getByRole('link', { name: 'C', exact: true }).click();
	await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(2);
	await expect(page.locator('html')).not.toHaveAttribute('lang');
	await page.goBack(); await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(3);
	await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
	await page.goForward(); await expect.poll(() => page.evaluate(() => (window as any).__after)).toBe(4);
	await expect(page.locator('html')).not.toHaveAttribute('dir');
	await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
	await expect(page.locator('#gyos-progress-bar')).toHaveCount(1);
	expect(await page.evaluate(() => (window as any).__violations)).toEqual([]);
});

test('g-form preserves submitter through validation and renders only opted-in HTML errors', async ({ page }) => {
	await observe(page); const submissions: string[] = [];
	await page.route('**/dogfood/**', async route => {
		if (route.request().method() === 'POST') {
			submissions.push(route.request().postData() || '');
			return route.fulfill({ status: 422, contentType: 'text/html', body: html('<p role="alert">Title already exists</p>', 'next') });
		}
		return route.fulfill({ contentType: 'text/html', headers: headers('active'), body: html(`<section g-scope="{ title: 'Draft' }">
		<form g-form="editor" action="/dogfood/save" method="post"><input name="title" g-model="title" g-validate="required">
		<button name="action" value="draft">Draft</button><button name="action" value="publish">Publish</button></form></section>`, 'active') });
	});
	await page.goto('/dogfood/form'); await registerHooks(page);
	await page.getByRole('button', { name: 'Publish', exact: true }).click();
	await expect.poll(() => page.evaluate(() => (window as any).__outcomes.length)).toBe(1);
	await expect(page.locator('input')).toHaveValue('Draft');
	expect(await page.evaluate(() => (window as any).__swaps)).toBe(0);
	await page.locator('form').evaluate(form => form.setAttribute('g-boost-errors', '422'));
	await page.getByRole('button', { name: 'Publish', exact: true }).click();
	await expect(page.getByRole('alert')).toHaveText('Title already exists');
	await expect.poll(() => page.evaluate(() => (window as any).__outcomes.length)).toBe(2);
	await expect(page).toHaveURL(/\/dogfood\/form$/);
	expect(submissions).toHaveLength(2);
	for (const body of submissions) { expect(body).toContain('name="action"'); expect(body).toContain('publish'); }
	expect(await page.evaluate(() => (window as any).__forms)).toEqual(['start', 'end', 'start', 'end']);
	expect(await page.evaluate(() => (window as any).__outcomes)).toEqual([
		{ outcome: 'http-error', status: 422, committed: false }, { outcome: 'http-error', status: 422, committed: true }
	]);
	expect(await page.evaluate(() => (window as any).__violations)).toEqual([]);
});
