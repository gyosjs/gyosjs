import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { chromium, firefox, webkit } from '@playwright/test';

const engines = { chromium, firefox, webkit };
const name = process.env.GYOS_BENCH_BROWSER || 'chromium';
assert(engines[name], 'Use chromium, firefox or webkit.');
const runtime = process.env.GYOS_PROBE_RUNTIME || 'standard';
assert(['standard', 'csp'].includes(runtime), 'Use standard or csp.');
const bundleName = runtime === 'csp' ? 'gyos.csp.auto.min.js' : 'gyos.auto.min.js';
const bundle = await readFile(new URL(`../dist/${bundleName}`, import.meta.url));
const origin = 'http://regions.test';
const headers = runtime === 'csp'
	? { 'Content-Security-Policy': "default-src 'self'; script-src 'self'; object-src 'none'" } : {};
const waitFor = (page, path, type = 'fetch') => page.waitForRequest(request =>
	new URL(request.url()).pathname === path && request.resourceType() === type);

const regions = (stock, orders) => `<div id="regions">
	<section id="stock"><p>Stock ${stock}</p></section>
	<section id="orders"><p>Orders ${orders}</p></section></div>`;

function documentHtml(title, content) {
	return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><script src="/runtime.js"></script></head>
		<body g-boost><main id="app" g-outlet>${content}</main></body></html>`;
}

async function run(browser, scenario) {
	const context = await browser.newContext();
	const page = await context.newPage();
	const requests = [];
	const errors = [];
	const initial = documentHtml('Dashboard', `<a href="/details">Open details</a>${regions(10, 20)}`);
	const update = documentHtml('Updated dashboard', regions(11, 21));
	const details = documentHtml('Details', '<h1>Details</h1>');
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	const send = (route, body) => route.fulfill({ contentType: 'text/html', headers, body });
	page.on('pageerror', error => errors.push(error.message));
	await context.route(`${origin}/**`, async route => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		if (path === '/runtime.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundle });
		if (request.isNavigationRequest()) return send(route, initial);
		requests.push(path);
		if (path === '/details') {
			if (['background-after-click', 'guarded-after-click'].includes(scenario)) await gate;
			if (scenario === 'background-after-click') return route.abort().catch(() => {});
			return send(route, details);
		}
		if (path === '/pending.js') {
			await gate;
			return route.fulfill({ contentType: 'text/javascript', body: '' });
		}
		const dashboardRead = requests.filter(url => url === '/dashboard').length;
		if (scenario === 'click-after-background' || (scenario === 'parallel' && dashboardRead === 1)) {
			await gate;
			return route.abort().catch(() => {});
		}
		if (scenario === 'click-during-commit') {
			return send(route, '<section id="stock"><p>Stock 11</p><script src="/pending.js"></script></section>');
		}
		if (scenario === 'missing-source') return send(route, documentHtml('Sign in', '<h1>Sign in</h1><form></form>'));
		if (scenario === 'bare-fragment') return send(route, '<p>Stock 11</p>');
		return send(route, update);
	});

	try {
		await page.goto(`${origin}/dashboard`);
		assert.deepEqual(errors, []);
		await page.waitForFunction(() => typeof window.Gyos?.onBeforeNavigate === 'function');
		await page.evaluate(() => {
			window.regionOutcomes = [];
			window.foregroundSignals = new Set();
			window.Gyos.onBeforeNavigate((_url, result) => {
				if (result.trigger?.closest('a')) window.foregroundSignals.add(result.signal);
			});
			window.Gyos.onNavigationEnd(result => {
				const { url, outcome, committed, fallback, signal, target } = result;
				window.foregroundSignals.delete(signal);
				window.regionOutcomes.push({ path: new URL(url).pathname, target: target?.id, outcome, committed, fallback });
			});
			window.refreshRegion = selector => { window.Gyos.refresh({ target: selector }); };
			window.initialHistory = history.length;
		});
		const activate = () => page.getByRole('link', { name: 'Open details' }).click();
		const refresh = selector => page.evaluate(selector => window.refreshRegion(selector), selector);
		const waitForOutcomes = count => page.waitForFunction(count => window.regionOutcomes.length === count, count);

		if (scenario === 'sequential') {
			await refresh('#stock');
			await waitForOutcomes(1);
			await refresh('#orders');
		} else if (scenario === 'parallel') {
			await Promise.all([waitFor(page, '/dashboard'), refresh('#stock')]);
			await refresh('#orders');
		} else if (scenario === 'click-after-background') {
			await Promise.all([waitFor(page, '/dashboard'), refresh('#stock')]);
			await activate();
		} else if (scenario === 'click-during-commit') {
			await Promise.all([waitFor(page, '/pending.js', 'script'), refresh('#stock')]);
			await page.getByRole('link', { name: 'Open details' }).evaluate(link => link.click());
			// Let queued browser tasks observe the click while the script remains pending.
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
			assert.deepEqual(requests, ['/dashboard', '/pending.js']);
			release();
		} else if (['background-after-click', 'guarded-after-click'].includes(scenario)) {
			await Promise.all([waitFor(page, '/details'), activate()]);
			if (scenario === 'guarded-after-click') {
				assert.equal(await page.evaluate(() => window.foregroundSignals.size), 1);
				await page.evaluate(() => { if (window.foregroundSignals.size === 0) window.refreshRegion('#stock'); });
				release();
			} else {
				await refresh('#stock');
			}
		} else {
			await refresh(scenario === 'grouped' ? '#regions' : '#stock');
		}
		const single = ['grouped', 'missing-source', 'bare-fragment', 'guarded-after-click'].includes(scenario);
		await waitForOutcomes(single ? 1 : 2);
		const result = await page.evaluate(() => ({
			path: location.pathname, title: document.title,
			stock: document.getElementById('stock')?.textContent,
			orders: document.getElementById('orders')?.textContent,
			formInStock: !!document.querySelector('#stock form'),
			historyDelta: history.length - window.initialHistory,
			outcomes: window.regionOutcomes,
		}));
		assert.deepEqual(errors, []);
		return { scenario, requests, ...result };
	} finally {
		release();
		await context.close();
	}
}

const options = process.platform === 'win32' && name === 'chromium' ? { channel: 'chrome' } : {};
const browser = await engines[name].launch(options);
try {
	const samples = [];
	for (const scenario of ['sequential', 'grouped', 'parallel', 'click-after-background', 'background-after-click',
		'guarded-after-click', 'click-during-commit', 'bare-fragment', 'missing-source']) {
		const sample = await run(browser, scenario);
		samples.push(sample);
		console.log(JSON.stringify(sample));
	}
	const output = process.argv[2];
	if (output) {
		await mkdir(dirname(output), { recursive: true });
		await writeFile(output, JSON.stringify({
			browser: { name, version: browser.version() }, runtime,
			bundleSha256: createHash('sha256').update(bundle).digest('hex'), samples,
		}, null, 2) + '\n');
	}
} finally {
	await browser.close();
}
