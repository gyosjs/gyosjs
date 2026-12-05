import { expect, test, type Page } from '@playwright/test';

const base = '/persist-focus';
const island = '<section g-persist="editor"><input id="draft" value="server"></section>';

async function setup(page: Page, bodyOutlet = false) {
	await page.route(`**${base}/**`, async route => {
		const path = new URL(route.request().url()).pathname;
		const response = path.endsWith('/absent') ? '<input id="draft" value="different field">' : island;
		if (path.endsWith('/slow.js')) return route.fallback();
		await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
			<link rel="stylesheet" href="/gyos-dist/gyos.css">
			<script src="/gyos-dist/gyos.csp.auto.min.js"></script>
			<body g-boost ${bodyOutlet ? 'g-outlet' : ''}><main ${bodyOutlet ? '' : 'g-outlet'} g-snapshot style="min-height:2400px">
			<h1>${path.split('/').at(-1)}</h1><button id="destination">Page action</button>
			${response}${path.endsWith('/slow') ? `<script src="${base}/slow.js"></script>` : ''}
			</main></body>` });
	});
	await page.goto(`${base}/start`);
	await page.waitForFunction(() => typeof (window as any).Gyos?.navigate === 'function');
	await page.evaluate(() => {
		const field = document.querySelector<HTMLInputElement>('#draft')!;
		const w = window as any;
		w.savedField = field;
		w.focusResults = [];
		w.Gyos.onNavigationEnd((result: any) => w.focusResults.push(result.outcome));
		field.value = 'unsent draft';
		field.focus({ preventScroll: true });
		field.setSelectionRange(1, 5, 'backward');
		window.scrollTo(0, 640);
	});
	await expect(page.locator('#draft')).toBeFocused();
	await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(640);
}

async function navigate(page: Page, destination = 'next') {
	return page.evaluate(({ base, destination }) => (window as any).Gyos.navigate(`${base}/${destination}`, { scroll: false }), { base, destination });
}

test('focus stays with the same persisted input on full swaps and history visits', async ({ page }) => {
	await setup(page);
	expect(await navigate(page)).toMatchObject({ outcome: 'success' });
	await expect(page.locator('#draft')).toBeFocused();
	await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(640);
	await page.goBack();
	await expect(page.getByRole('heading', { name: 'start' })).toBeVisible();
	await expect(page.locator('#draft')).toBeFocused();
	await page.goForward();
	await expect(page.getByRole('heading', { name: 'next' })).toBeVisible();
	await expect.poll(() => page.evaluate(() => (window as any).focusResults.length)).toBe(3);
	await expect(page.locator('#draft')).toBeFocused();
	expect(await page.locator('#draft').evaluate((field: HTMLInputElement) => ({
		same: field === (window as any).savedField,
		value: field.value,
		selection: [field.selectionStart, field.selectionEnd, field.selectionDirection],
	}))).toEqual({ same: true, value: 'unsent draft', selection: [1, 5, 'backward'] });
});

for (const intent of ['focus', 'focus-then-blur', 'hide', 'disable', 'inert'] as const) {
	test(`the persisted input yields to destination intent: ${intent}`, async ({ page }) => {
		await setup(page);
		await page.evaluate(intent => {
			(window as any).Gyos.onAfterNavigate(() => {
				const action = document.querySelector<HTMLButtonElement>('#destination')!;
				const field = document.querySelector<HTMLInputElement>('#draft')!;
				if (intent === 'hide') field.hidden = true;
				else if (intent === 'disable') field.disabled = true;
				else if (intent === 'inert') field.closest('section')!.inert = true;
				else {
					action.focus();
					if (intent === 'focus-then-blur') action.blur();
				}
			});
		}, intent);
		expect(await navigate(page)).toMatchObject({ outcome: 'success' });
		await expect(page.locator(intent === 'focus' ? '#destination' : 'body')).toBeFocused();
	});
}

test('a different field or a later island return cannot recover old focus', async ({ page }) => {
	await setup(page, true);
	expect(await navigate(page, 'absent')).toMatchObject({ outcome: 'success' });
	await expect(page.locator('main #draft')).toHaveValue('different field');
	expect(await page.locator('main #draft').evaluate(node => node === (window as any).savedField)).toBe(false);
	await expect(page.locator('body')).toBeFocused();
	expect(await navigate(page)).toMatchObject({ outcome: 'success' });
	await expect(page.locator('main #draft')).toHaveValue('unsent draft');
	await expect(page.locator('body')).toBeFocused();
});

test('an aborted commit reconnects the island without applying the old focus', async ({ page }) => {
	await setup(page);
	let release!: () => void;
	const pending = new Promise<void>(resolve => { release = resolve; });
	await page.route(`**${base}/slow.js`, async route => {
		await pending;
		await route.fulfill({ contentType: 'text/javascript', body: '' }).catch(() => {});
	});
	try {
		await Promise.all([
			page.waitForRequest(`**${base}/slow.js`),
			page.evaluate(base => {
				const w = window as any;
				w.controller = new AbortController();
				w.visit = w.Gyos.navigate(`${base}/slow`, { signal: w.controller.signal });
			}, base)
		]);
		await page.evaluate(() => (window as any).controller.abort());
		const result = await page.evaluate(() => (window as any).visit);
		expect(result).toMatchObject({ outcome: 'aborted', committed: true });
		await expect(page.locator('main #draft')).toHaveValue('unsent draft');
		await expect(page.locator('body')).toBeFocused();
	} finally { release(); }
});
