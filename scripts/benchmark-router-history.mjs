import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox, webkit } from '@playwright/test';

const browsers = { chromium, firefox, webkit };
const browserName = process.env.GYOS_BENCH_BROWSER || 'chromium';
const sampleCount = Number(process.env.GYOS_BENCH_SAMPLES || 5);
const htmlDelay = Number(process.env.GYOS_BENCH_HTML_DELAY || 0);
const focusProbe = process.env.GYOS_BENCH_FOCUS === '1';
const runtime = process.env.GYOS_PROBE_RUNTIME || 'standard';
assert(browsers[browserName], 'Use chromium, firefox or webkit.');
assert(Number.isInteger(sampleCount) && sampleCount > 0);
assert(Number.isInteger(htmlDelay) && htmlDelay >= 0);
assert(['standard', 'csp'].includes(runtime), 'Use standard or csp.');

const bundleName = runtime === 'csp' ? 'gyos.csp.auto.min.js' : 'gyos.auto.min.js';
const bundle = await readFile(process.env.GYOS_PROBE_DIST
	? resolve(process.env.GYOS_PROBE_DIST, bundleName)
	: new URL(`../dist/${bundleName}`, import.meta.url));
const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
const sessions = new Map();
const routes = ['start', 'products', 'edit', 'saved'];

function fixtureClient() {
	Gyos.scope('HistoryPanel', () => ({ clicks: 0 }));
	if (!location.pathname.startsWith('/app-owned-')) return;
	document.addEventListener('input', event => {
		if (event.target.id === 'inspection') sessionStorage.setItem(location.pathname, event.target.value);
	});
	Gyos.onAfterNavigate((_url, context) => {
		if (!context.popstate) return;
		const field = document.getElementById('inspection');
		const draft = sessionStorage.getItem(location.pathname);
		if (field && draft !== null) field.value = draft;
		document.getElementById('app-focus').focus({ preventScroll: true });
	});
}

function render(page, stock, prefix, mode) {
	const boosted = mode !== 'native';
	const partial = mode.startsWith('partial-');
	const fixtureScript = partial || mode === 'app-owned';
	const scopeMarkup = partial
		? '<button type="button" @click="clicks++">Mark panel</button><output id="panel-clicks">{clicks}</output>'
		: '';
	const inspector = mode === 'removed' && page === 'products' && stock === 14 ? ''
		: `<input id="inspection" aria-label="Inspection"${mode === 'persist' ? ' g-persist="inspection"' : ''}>`;
	const panelTarget = partial ? 'g-target="#panel"' : '';
	const appFocus = mode === 'app-owned' ? '<button type="button" id="app-focus">Page action</button>' : '';
	return `<!doctype html><html lang="en"><head><meta charset="utf-8">
		<title>${page}</title><link rel="stylesheet" href="/fixture.css">
		${boosted ? '<script src="/runtime.js"></script>' : ''}
		${fixtureScript ? '<script src="/fixture.js"></script>' : ''}</head>
		<body ${boosted ? 'g-boost' : ''}>${mode === 'partial-outer' ? inspector : ''}
		<main g-outlet ${mode === 'snapshot' ? 'g-snapshot' : ''}>
		<section id="panel" ${partial ? 'g-scope="HistoryPanel"' : ''}><div id="page-view" data-page="${page}">
		<nav>
			<a href="${prefix}/products" g-noscroll ${panelTarget}>Products</a>
			<a href="${prefix}/edit" g-noscroll ${panelTarget}>Edit</a>
		</nav>
		${mode === 'partial-outer' ? '' : inspector}${appFocus}
		<h1>${page}</h1><output id="stock">${stock}</output>${scopeMarkup}
		${page === 'edit' ? `<form method="post" enctype="application/x-www-form-urlencoded" action="${prefix}/save" g-noscroll ${panelTarget}>
			<label>Count <input name="count" type="number" value="${stock}" required></label>
			<button>Save</button></form>` : ''}
		</div></section></main></body></html>`;
}

const server = createServer(async (req, res) => {
	if (req.url === '/runtime.js') {
		res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }).end(bundle);
		return;
	}
	if (req.url === '/fixture.js') {
		return res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(`(${fixtureClient})();`);
	}
	if (req.url === '/fixture.css') {
		return res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(`
			html { scroll-behavior: auto !important; }
			body { min-height: 2400px; margin: 0; }
			main { padding-top: 60px; }
			nav { position: fixed; top: 0; padding: 10px; background: white; }
			#inspection { position: fixed; top: 10px; right: 10px; }
			#app-focus { position: fixed; top: 10px; right: 200px; }
		`);
	}
	const [, id, page] = new URL(req.url, 'http://localhost').pathname.split('/');
	const session = sessions.get(id);
	if (!session) return res.writeHead(404).end();
	if (req.method === 'POST' && page === 'save') {
		let body = '';
		for await (const chunk of req) body += chunk;
		const count = new URLSearchParams(body).get('count');
		if (!/^\d+$/.test(count || '')) return res.writeHead(422).end();
		session.stock = Number(count);
		session.writes++;
		res.writeHead(303, { Location: `/${id}/saved`, 'Cache-Control': 'no-cache' }).end();
		return;
	}
	if (req.method !== 'GET' || !routes.includes(page)) return res.writeHead(404).end();
	session.gets.push(page);
	if (htmlDelay) await delay(htmlDelay);
	const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': session.cacheControl };
	if (runtime === 'csp') {
		headers['Content-Security-Policy'] = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'";
	}
	res.writeHead(200, headers)
		.end(render(page, session.stock, `/${id}`, session.mode));
});

await new Promise((resolve, reject) => {
	server.once('error', reject);
	server.listen(0, '127.0.0.1', resolve);
});

const origin = `http://127.0.0.1:${server.address().port}`;
const modes = ['native', 'snapshot', 'fetch'];
if (browserName === 'chromium') modes.push('native-no-bfcache', 'native-no-bfcache-no-store');
if (focusProbe) modes.push('persist', 'partial-inner', 'partial-outer', 'app-owned', 'removed');
const options = process.platform === 'win32' && browserName === 'chromium' ? { channel: 'chrome' } : {};
let browser, noBfcacheBrowser;
const samples = [];

async function measure(mode, round) {
	const native = mode.startsWith('native');
	const activeBrowser = mode.startsWith('native-no-bfcache') ? noBfcacheBrowser : browser;
	const id = `${mode}-${round}`;
	const session = {
		mode: native ? 'native' : mode, stock: 13, gets: [], writes: 0,
		cacheControl: mode === 'native-no-bfcache-no-store' ? 'no-store' : 'no-cache'
	};
	sessions.set(id, session);
	const context = await activeBrowser.newContext({ reducedMotion: 'reduce' });
	try {
		await context.addInitScript(() => {
			window.historyProbe = { bfcache: false, fields: {}, documentId: crypto.randomUUID(), cspViolations: [] };
			window.addEventListener('pageshow', event => { window.historyProbe.bfcache = event.persisted; });
			document.addEventListener('securitypolicyviolation', event => {
				window.historyProbe.cspViolations.push(event.effectiveDirective);
			});
			// Keep the focused input at departure while using a trusted mouse click.
			document.addEventListener('mousedown', event => {
				if (event.target.closest('nav a')) event.preventDefault();
			});
		});
		const page = await context.newPage();
		const errors = [];
		page.on('pageerror', error => errors.push(error.message));
		page.setDefaultTimeout(8000);

		const settleFrame = () => page.evaluate(() => new Promise(resolve =>
			requestAnimationFrame(() => requestAnimationFrame(resolve))
		));

		async function waitForPage(name) {
			await page.waitForURL(`**/${id}/${name}`, { waitUntil: 'commit' });
			await page.locator(`#page-view[data-page="${name}"]`).waitFor();
			await settleFrame();
		}

		const view = (departedDocument = null) => page.evaluate(departedDocument => {
			const field = document.getElementById('inspection');
			const name = document.getElementById('page-view').dataset.page;
			const probe = window.historyProbe;
			const previous = probe.fields[name];
			return {
				stock: Number(document.querySelector('#stock').textContent),
				scrollY: Math.round(window.scrollY),
				focus: document.activeElement.id || document.activeElement.tagName,
				bfcache: probe.bfcache,
				historyLength: history.length,
				field: field ? {
					sameAsOriginal: previous === field,
					sameAsDeparture: departedDocument === null
						? null
						: probe.documentId === departedDocument && probe.departingField === field,
					value: field.value,
					selection: [field.selectionStart, field.selectionEnd, field.selectionDirection],
				} : null,
			};
		}, departedDocument);

		async function position(y, draft) {
			await page.evaluate(({ y, draft }) => {
				window.scrollTo({ top: y, behavior: 'instant' });
				const field = document.getElementById('inspection');
				field.focus({ preventScroll: true });
				window.historyProbe.fields[document.getElementById('page-view').dataset.page] = field;
				if (draft !== undefined) {
					field.value = draft;
					if (draft === 'list draft') field.setSelectionRange(1, 4, 'backward');
					else field.setSelectionRange(2, 6, 'forward');
					field.dispatchEvent(new Event('input', { bubbles: true }));
				}
			}, { y, draft });
			await settleFrame();
			const observed = await view();
			assert.equal(observed.scrollY, y);
			assert.equal(observed.focus, 'inspection');
			return observed;
		}

		async function hop(direction, destination) {
			assert.deepEqual(await page.evaluate(() => window.historyProbe.cspViolations), []);
			const departedDocument = await page.evaluate(() => {
				window.historyProbe.departingField = document.getElementById('inspection');
				return window.historyProbe.documentId;
			});
			const before = session.gets.length;
			const start = performance.now();
			await page[direction]({ waitUntil: 'commit' });
			await waitForPage(destination);
			return { destination, gets: session.gets.slice(before), elapsedMs: Math.round(performance.now() - start), ...await view(departedDocument) };
		}

		await page.goto(`${origin}/${id}/start`);
		if (!native) await page.waitForFunction(() => !!window.Gyos);
		await page.getByRole('link', { name: 'Products' }).click();
		await waitForPage('products');
		const listBefore = await position(640, focusProbe ? 'list draft' : undefined);
		await page.getByRole('link', { name: 'Edit' }).click();
		await waitForPage('edit');
		await page.getByRole('spinbutton', { name: 'Count' }).fill('14');
		await page.getByRole('button', { name: 'Save' }).click();
		await waitForPage('saved');
		assert.equal(session.writes, 1);
		assert.equal(session.stock, 14);
		const savedBefore = await position(920, focusProbe ? 'saved draft' : undefined);
		const backEdit = await hop('goBack', 'edit');
		const backList = await hop('goBack', 'products');
		let refresh;
		if (!native && mode === 'snapshot') {
			const before = session.gets.length;
			const historyBefore = await page.evaluate(() => history.length);
			const result = await page.evaluate(() => window.Gyos.refresh());
			assert.equal(result.outcome, 'success');
			assert.equal(await page.evaluate(() => history.length), historyBefore);
			refresh = { gets: session.gets.slice(before), ...await view() };
			assert.equal(refresh.stock, 14);
			assert.deepEqual(refresh.gets, ['products']);
		}
		const forwardEdit = await hop('goForward', 'edit');
		const forwardSaved = await hop('goForward', 'saved');
		if (!native) {
			assert.equal(backList.stock, mode === 'snapshot' ? 13 : 14);
			assert.deepEqual(backList.gets, mode === 'snapshot' ? [] : ['products']);
			assert.equal(backList.scrollY, listBefore.scrollY);
			assert.equal(forwardSaved.scrollY, savedBefore.scrollY);
			assert.equal(backList.historyLength, savedBefore.historyLength);
			assert.equal(forwardSaved.historyLength, savedBefore.historyLength);
		}
		if (mode.startsWith('partial-')) {
			await page.getByRole('button', { name: 'Mark panel' }).click();
			assert.equal(await page.locator('#panel-clicks').textContent(), '1');
		}
		if (mode === 'app-owned') {
			assert.equal(backList.field?.value, listBefore.field.value);
			assert.equal(forwardSaved.field?.value, savedBefore.field.value);
			assert.equal(backList.focus, 'app-focus');
			assert.equal(forwardSaved.focus, 'app-focus');
		}
		if (mode === 'removed') assert.equal(backList.field, null);
		assert.equal(forwardSaved.stock, 14);
		assert.equal(session.writes, 1);
		assert.deepEqual(errors, []);
		assert.deepEqual(await page.evaluate(() => window.historyProbe.cspViolations), []);
		return { mode, round, listBefore, savedBefore, backEdit, backList, refresh, forwardEdit, forwardSaved, writes: session.writes };
	} finally {
		await context.close();
		sessions.delete(id);
	}
}

try {
	browser = await browsers[browserName].launch({ ...options, ignoreDefaultArgs: ['--disable-back-forward-cache'] });
	if (browserName === 'chromium') {
		noBfcacheBrowser = await chromium.launch({ ...options, args: ['--disable-back-forward-cache'] });
	}
	for (let round = 0; round < sampleCount; round++) {
		for (let offset = 0; offset < modes.length; offset++) {
			const mode = modes[(round + offset) % modes.length];
			const sample = await measure(mode, round + 1);
			samples.push(sample);
			console.log(mode, round + 1, JSON.stringify(sample.backList));
		}
	}
	const report = {
		runtimeVersion: version,
		runtime,
		bundleSha256: createHash('sha256').update(bundle).digest('hex'),
		browser: { name: browserName, version: browser.version() },
		htmlDelayMs: htmlDelay,
		samples
	};
	const output = process.argv[2];
	if (output) {
		await mkdir(dirname(output), { recursive: true });
		await writeFile(output, JSON.stringify(report, null, 2) + '\n');
	}
} finally {
	await browser?.close();
	await noBfcacheBrowser?.close();
	server.closeAllConnections();
	await new Promise(resolve => server.close(resolve));
}
