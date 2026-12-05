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

async function run(browser, scenario, { background = false, strictSource = false } = {}) {
	const context = await browser.newContext();
	const page = await context.newPage();
	page.setDefaultTimeout(30_000);
	const requests = [];
	const errors = [];
	const form = scenario === 'post-before-background'
		? '<form method="post" action="/save"><button>Save stock</button></form>' : '';
	const initial = documentHtml('Dashboard', `<a href="/details">Open details</a>${form}${regions(10, 20)}`);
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
			if (scenario === 'background-after-click' && !background) return route.abort().catch(() => {});
			return send(route, details);
		}
		if (path === '/save') {
			assert.equal(request.method(), 'POST');
			await gate;
			return send(route, documentHtml('Stock saved', '<h1>Stock saved</h1>'));
		}
		if (path === '/pending.js') {
			await gate;
			return route.fulfill({ contentType: 'text/javascript', body: '' });
		}
		const dashboardRead = requests.filter(url => url === '/dashboard').length;
		if (scenario === 'click-after-background' || (scenario === 'parallel' && dashboardRead === 1)) {
			await gate;
			if (scenario === 'parallel' && background) return send(route, update);
			return route.abort().catch(() => {});
		}
		if (scenario === 'click-during-commit') {
			return send(route, '<section id="stock"><p>Stock 11</p><script src="/pending.js"></script></section>');
		}
		if (scenario === 'missing-source') return send(route, documentHtml('Sign in', '<h1>Sign in</h1><form></form>'));
		if (scenario === 'unmarked-source') return send(route, '<h1>Sign in</h1><form></form>');
		if (scenario === 'bare-fragment') return send(route, '<p>Stock 11</p>');
		return send(route, update);
	});

	try {
		await page.goto(`${origin}/dashboard`);
		assert.deepEqual(errors, []);
		await page.waitForFunction(() => typeof window.Gyos?.onBeforeNavigate === 'function');
		await page.evaluate(({ background, strictSource, scenario }) => {
			window.regionOutcomes = [];
			window.refreshResults = [];
			window.beforeSwapCount = 0;
			window.foregroundSignals = new Set();
			window.refreshRegion = selector => {
				window.Gyos.refresh({ target: selector, background, strictSource }).then(result => {
					const { outcome, committed, fallback, status, signal } = result;
					window.refreshResults.push({ outcome, committed, fallback, status, aborted: signal.aborted });
				});
			};
			window.Gyos.onBeforeNavigate((_url, result) => {
				if (result.trigger?.closest('a')) window.foregroundSignals.add(result.signal);
			});
			window.Gyos.onBeforeSwap(() => { window.beforeSwapCount++; });
			window.Gyos.onNavigationEnd(result => {
				const { url, outcome, committed, fallback, signal, target } = result;
				window.foregroundSignals.delete(signal);
				window.regionOutcomes.push({ path: new URL(url).pathname, target: target?.id, outcome, committed, fallback });
				if (background && scenario === 'click-during-commit' && target?.id === 'stock') {
					window.refreshRegion('#stock');
				}
			});
			window.initialHistory = history.length;
		}, { background, strictSource, scenario });
		const activate = () => page.getByRole('link', { name: 'Open details' }).click();
		const refresh = selector => page.evaluate(selector => window.refreshRegion(selector), selector);
		const waitForOutcomes = count => page.waitForFunction(count => window.regionOutcomes.length === count, count);
		const waitForRefreshes = count => page.waitForFunction(count => window.refreshResults.length === count, count);

		if (scenario === 'sequential') {
			await refresh('#stock');
			await waitForOutcomes(1);
			await refresh('#orders');
		} else if (scenario === 'parallel') {
			await Promise.all([waitFor(page, '/dashboard'), refresh('#stock')]);
			await refresh('#orders');
			if (background) {
				await waitForRefreshes(1);
				release();
			}
		} else if (scenario === 'click-after-background') {
			await Promise.all([waitFor(page, '/dashboard'), refresh('#stock')]);
			await activate();
		} else if (scenario === 'click-during-commit') {
			await Promise.all([waitFor(page, '/pending.js', 'script'), refresh('#stock')]);
			if (background) {
				await activate();
			} else {
				await page.getByRole('link', { name: 'Open details' }).evaluate(link => link.click());
			}
			// Let queued browser tasks observe the click while the script remains pending.
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
			assert.deepEqual(requests, ['/dashboard', '/pending.js']);
			release();
		} else if (scenario === 'post-before-background') {
			const save = page.getByRole('button', { name: 'Save stock' });
			await Promise.all([waitFor(page, '/save'), save.click()]);
			await refresh('#stock');
			await waitForRefreshes(1);
			release();
		} else if (['background-after-click', 'guarded-after-click'].includes(scenario)) {
			await Promise.all([waitFor(page, '/details'), activate()]);
			if (scenario === 'guarded-after-click') {
				assert.equal(await page.evaluate(() => window.foregroundSignals.size), 1);
				await page.evaluate(() => { if (window.foregroundSignals.size === 0) window.refreshRegion('#stock'); });
				release();
			} else {
				await refresh('#stock');
				if (background) {
					await waitForRefreshes(1);
					release();
				}
			}
		} else {
			await refresh(scenario === 'grouped' ? '#regions' : '#stock');
		}
		const single = ['grouped', 'missing-source', 'unmarked-source', 'bare-fragment', 'guarded-after-click'].includes(scenario)
			|| (background && ['background-after-click', 'parallel', 'post-before-background'].includes(scenario));
		await waitForOutcomes(single ? 1 : 2);
		if (background || strictSource) await waitForRefreshes(['parallel', 'click-during-commit'].includes(scenario) ? 2 : 1);
		const result = await page.evaluate(() => ({
			path: location.pathname, title: document.title,
			stock: document.getElementById('stock')?.textContent,
			orders: document.getElementById('orders')?.textContent,
			formInStock: !!document.querySelector('#stock form'),
			historyDelta: history.length - window.initialHistory,
			outcomes: window.regionOutcomes,
			refreshResults: window.refreshResults,
			beforeSwapCount: window.beforeSwapCount,
		}));
		assert.deepEqual(errors, []);
		const { refreshResults, beforeSwapCount, ...pageResult } = result;
		if (strictSource) return { scenario, strictSource, background, requests, ...pageResult, refreshResults, beforeSwapCount };
		return background
			? { scenario, background, requests, ...pageResult, refreshResults }
			: { scenario, requests, ...pageResult };
	} finally {
		release();
		await context.close();
	}
}

function checkStrictSource(sample) {
	assert.deepEqual(sample.requests, ['/dashboard']);
	assert.equal(sample.path, '/dashboard');
	assert.equal(sample.title, 'Dashboard');
	assert.equal(sample.historyDelta, 0);
	const rejected = sample.scenario === 'missing-source';
	const unmarked = sample.scenario === 'unmarked-source';
	assert.equal(sample.formInStock, unmarked);
	const expectedStock = rejected ? 'Stock 10' : 'Stock 11';
	assert.equal(sample.stock, unmarked ? 'Sign in' : expectedStock);
	assert.equal(sample.orders, sample.scenario === 'grouped' ? 'Orders 21' : 'Orders 20');
	assert.equal(sample.beforeSwapCount, rejected ? 0 : 1);
	assert.deepEqual(sample.refreshResults, [{
		outcome: rejected ? 'invalid-response' : 'success',
		committed: !rejected,
		fallback: false,
		status: 200,
		aborted: false,
	}]);
}

function checkBackground(sample) {
	const skipped = { outcome: 'aborted', committed: false, fallback: false, status: null, aborted: true };
	const committed = { outcome: 'success', committed: true, fallback: false, status: 200, aborted: false };
	const { scenario, requests, path, historyDelta, refreshResults, outcomes } = sample;
	if (scenario === 'grouped') {
		assert.deepEqual(requests, ['/dashboard']);
		assert.deepEqual(refreshResults, [committed]);
		assert.equal(path, '/dashboard');
		assert.equal(historyDelta, 0);
		assert.equal(sample.title, 'Dashboard');
		assert.equal(sample.stock, 'Stock 11');
		assert.equal(sample.orders, 'Orders 21');
		return;
	}
	if (scenario === 'parallel') {
		assert.deepEqual(requests, ['/dashboard']);
		assert.deepEqual(refreshResults, [skipped, committed]);
		assert.equal(path, '/dashboard');
		assert.equal(historyDelta, 0);
		assert.equal(sample.stock, 'Stock 11');
		assert.equal(sample.orders, 'Orders 20');
		return;
	}
	if (scenario === 'post-before-background') {
		assert.deepEqual(requests, ['/save']);
		assert.deepEqual(refreshResults, [skipped]);
		assert.equal(path, '/dashboard');
		assert.equal(historyDelta, 0);
		assert.equal(sample.title, 'Stock saved');
		assert.equal(outcomes[0].outcome, 'success');
		return;
	}
	assert.equal(path, '/details');
	assert.equal(historyDelta, 1);
	assert.equal(outcomes.at(-1).outcome, 'success');
	if (scenario === 'background-after-click') {
		assert.deepEqual(requests, ['/details']);
		assert.deepEqual(refreshResults, [skipped]);
	} else if (scenario === 'click-after-background') {
		assert.deepEqual(requests, ['/dashboard', '/details']);
		assert.deepEqual(refreshResults, [skipped]);
	} else {
		assert.deepEqual(requests, ['/dashboard', '/pending.js', '/details']);
		assert.deepEqual(refreshResults, [skipped, committed]);
	}
}

const options = process.platform === 'win32' && name === 'chromium' ? { channel: 'chrome' } : {};
const browser = await engines[name].launch(options);
try {
	const samples = [];
	for (const scenario of ['sequential', 'grouped', 'parallel', 'click-after-background', 'background-after-click',
		'guarded-after-click', 'click-during-commit', 'bare-fragment', 'missing-source']) {
		const sample = await run(browser, scenario);
		if (scenario === 'missing-source') {
			assert.equal(sample.formInStock, true);
			assert.equal(sample.outcomes[0].outcome, 'success');
		}
		samples.push(sample);
		console.log(JSON.stringify(sample));
	}
	for (const scenario of ['grouped', 'parallel', 'background-after-click', 'click-after-background',
		'post-before-background', 'click-during-commit']) {
		const sample = await run(browser, scenario, { background: true });
		checkBackground(sample);
		samples.push(sample);
		console.log(JSON.stringify(sample));
	}
	for (const [scenario, background] of [['grouped', false], ['bare-fragment', false],
		['missing-source', false], ['missing-source', true], ['unmarked-source', false]]) {
		const sample = await run(browser, scenario, { strictSource: true, background });
		checkStrictSource(sample);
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
