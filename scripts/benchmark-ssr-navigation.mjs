import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, release, totalmem } from 'node:os';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';

const rounds = Number(process.env.GYOS_BENCH_SAMPLES ?? 25);
const rowCount = Number(process.env.GYOS_BENCH_ROWS ?? 160);
const htmlDelay = Number(process.env.GYOS_BENCH_HTML_DELAY ?? 45);
const output = process.env.GYOS_BENCH_OUTPUT;
const bundle = await readFile(process.env.GYOS_BENCH_BUNDLE || new URL('../dist/gyos.auto.min.js', import.meta.url));
const baselinePath = process.env.GYOS_BENCH_BASELINE_BUNDLE;
const baseline = baselinePath ? await readFile(baselinePath) : undefined;
const variants = baseline ? ['baseline', 'candidate'] : ['bundle'];
assert(Number.isInteger(rounds) && rounds > 0);
assert(Number.isInteger(rowCount) && rowCount >= 4);
assert(Number.isInteger(htmlDelay) && htmlDelay >= 0);

const profiles = {
	desktop: { cpu: 1, latency: 0, download: -1, upload: -1 },
	constrained: { cpu: 4, latency: 100, download: 200_000, upload: 93_750 },
};
const profileNames = process.env.GYOS_BENCH_PROFILE ? [process.env.GYOS_BENCH_PROFILE] : Object.keys(profiles);
const modes = ['native-cold', 'native-warm', 'boost-cold', 'boost-warm', 'boost-hover', 'boost-morph-cold'];
const selectedModes = process.env.GYOS_BENCH_MODES?.split(',') ?? modes;
assert(profileNames.every(name => Object.hasOwn(profiles, name)));
assert(selectedModes.every(mode => modes.includes(mode) || mode === 'boost-morph-stable'));
const countMoves = process.env.GYOS_BENCH_COUNT_MOVES === '1';
const requests = new Map();

function setupFixture() {
	const stamp = () => performance.timeOrigin + performance.now();
	const destination = () => location.pathname.endsWith('/products');
	Gyos.scope('InventoryBenchmark', () => ({ selected: 0 }));

	document.addEventListener('click', event => {
		if (event.target.id !== 'open-products') return;
		window.ssrProbe.phase = {};
		window.ssrProbe.click = stamp();
		sessionStorage.setItem('ssr-bench-click', String(window.ssrProbe.click));
	}, { capture: true });

	function ready() {
		if (!destination()) return;
		const click = Number(sessionStorage.getItem('ssr-bench-click'));
		if (!click) return;
		const interactive = stamp();
		requestAnimationFrame(() => requestAnimationFrame(() => {
			const frame = stamp();
			window.ssrProbe.result = { click, interactive, frame };
		}));
	}

	Gyos.onAfterNavigate(ready);
	document.addEventListener('DOMContentLoaded', ready);
}

const styles = `
	body { font: 14px system-ui; margin: 24px; }
	nav { margin-bottom: 18px; }
	main { max-width: 60rem; }
	a { padding: 6px 10px; }
	table { border-collapse: collapse; width: 100%; }
	td, th { border-bottom: 1px solid #ddd; padding: 6px; text-align: left; }
	::view-transition-group(*) { animation-duration: 0s; }
`;
const assetHeaders = { 'Cache-Control': 'public, max-age=3600' };
const fixtureJs = `(${setupFixture})();`;
const htmlIds = Array.from({ length: rowCount }, (_, index) => index + 1);
const rotation = Math.floor(rowCount / 4);
const productIds = [...htmlIds.slice(rotation), ...htmlIds.slice(0, rotation)];

function render(id, mode, products, variant) {
	const rows = (products && mode !== 'boost-morph-stable' ? productIds : htmlIds).map(number => `
		<tr id="item-${number}">
			<td>SKU-${number}</td><td>Inventory item ${number}</td><td>${number % 19 + Number(products)}</td>
			<td><button type="button" @click="selected = ${number}" :aria-pressed="selected === ${number}">Select</button></td>
		</tr>`).join('');
	return `<!doctype html><html lang="en"><head><meta charset="utf-8">
		<title>${products ? 'Products' : 'Stock overview'}</title>
		<link rel="stylesheet" href="/fixture.css">
		<script src="/${variant === 'baseline' ? 'control' : 'runtime'}.js"></script><script src="/fixture.js"></script>
		</head><body ${mode.startsWith('boost') ? 'g-boost' : ''}>
		<nav><a id="open-products" href="/${id}/products"
			${mode === 'boost-hover' ? 'g-preload' : ''}
			${mode.startsWith('boost-morph-') ? 'g-swap="morph"' : ''}>Products</a></nav>
		<main g-outlet g-scope="InventoryBenchmark">
		<h1>${products ? 'Products' : 'Stock overview'}</h1>
		<p>Selected item <output id="selected" g-text="selected">0</output></p>
		<table><thead><tr><th>SKU</th><th>Name</th><th>Available</th><th>Action</th></tr></thead>
		<tbody>${rows}</tbody></table>
		</main></body></html>`;
}

const server = createServer(async (req, res) => {
	const runtime = req.url === '/runtime.js' ? bundle : req.url === '/control.js' ? baseline : undefined;
	if (runtime) {
		return res.writeHead(200, { ...assetHeaders, 'Content-Type': 'text/javascript' }).end(runtime);
	}
	if (req.url === '/fixture.js') {
		return res.writeHead(200, { ...assetHeaders, 'Content-Type': 'text/javascript' }).end(fixtureJs);
	}
	if (req.url === '/fixture.css') {
		return res.writeHead(200, { ...assetHeaders, 'Content-Type': 'text/css' }).end(styles);
	}
	const [, id, route] = req.url.split('/');
	const visit = requests.get(id);
	if (!visit || req.method !== 'GET' || !['start', 'products'].includes(route)) {
		return res.writeHead(404).end();
	}
	const products = route === 'products';
	const body = render(id, visit.mode, products, visit.variant);
	const length = Buffer.byteLength(body);
	if (products) {
		visit.productGets++;
		visit.productBytes = length;
		if (htmlDelay) await delay(htmlDelay);
	}
	return res.writeHead(200, {
		'Content-Type': 'text/html; charset=utf-8',
		'Content-Length': length,
		'Cache-Control': products ? 'private, max-age=300' : 'no-store',
	}).end(body);
});

async function measure(browser, profileName, mode, variant, round) {
	const profile = profiles[profileName];
	const native = mode.startsWith('native');
	const warm = mode.endsWith('-warm');
	const hover = mode === 'boost-hover';
	const morph = mode.startsWith('boost-morph-');
	const expectedIds = mode === 'boost-morph-stable' ? htmlIds : productIds;
	const id = `${profileName}-${morph ? 'boost-morph-cold' : mode}-${round}`;
	const visit = { mode, variant, productGets: 0, productBytes: 0 };
	requests.set(id, visit);
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
	try {
		await context.addInitScript(() => {
			window.ssrProbe = { longTasks: [], phase: {} };
			new PerformanceObserver(list => {
				window.ssrProbe.longTasks.push(...list.getEntries().map(({ startTime, duration }) => ({
					start: performance.timeOrigin + startTime, duration,
				})));
			}).observe({ type: 'longtask', buffered: true });
		});
		const page = await context.newPage();
		page.setDefaultTimeout(12_000);
		const errors = [];
		page.on('pageerror', error => errors.push(error.message));
		const cdp = await context.newCDPSession(page);
		await cdp.send('Network.enable');
		await cdp.send('Network.emulateNetworkConditions', {
			offline: false,
			latency: profile.latency,
			downloadThroughput: profile.download,
			uploadThroughput: profile.upload,
		});
		await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });
		const url = route => `http://127.0.0.1:${server.address().port}/${id}/${route}`;
		if (warm) {
			const seeded = await page.goto(url('products'));
			assert.equal(seeded.status(), 200);
			assert.equal(visit.productGets, 1);
		}
		const start = await page.goto(url('start'));
		assert.equal(start.status(), 200);
		const runtimeVersion = await page.evaluate(() => Gyos.version);
		const link = page.locator('#open-products');
		if (morph) await page.evaluate(countMoves => {
			const body = document.querySelector('tbody');
			window.ssrProbe.originalRows = new Map(Array.from(body.rows, row => [row.id, row]));
			if (countMoves) {
				window.ssrProbe.rowInsertions = 0;
				new MutationObserver(records => {
					for (const record of records) {
						for (const node of record.addedNodes) {
							if (node.nodeName === 'TR') window.ssrProbe.rowInsertions++;
						}
					}
				}).observe(body, { childList: true });
			}
		}, countMoves);
		let preloadMs = null;
		if (hover) {
			const started = performance.now();
			const [response] = await Promise.all([
				page.waitForResponse(candidate => candidate.url() === url('products')),
				link.hover(),
			]);
			assert.equal(response.status(), 200);
			assert.equal(await response.finished(), null);
			preloadMs = performance.now() - started;
		}
		const documentStart = await page.evaluate(() => performance.timeOrigin);
		const getsBeforeClick = visit.productGets;
		await link.focus();
		await page.keyboard.press('Enter');
		await page.waitForFunction(() => Boolean(window.ssrProbe?.result));
		assert.equal(page.url(), url('products'));
		assert.equal(await page.title(), 'Products');
		const sample = await page.evaluate(({ url, native }) => {
			const { click, interactive, frame } = window.ssrProbe.result;
			const { phase, longTasks } = window.ssrProbe;
			const [html] = native
				? performance.getEntriesByType('navigation')
				: performance.getEntriesByName(url, 'resource').slice(-1);
			const responseEnd = performance.timeOrigin + html.responseEnd;
			const tasks = longTasks.filter(task => task.start <= frame && task.start + task.duration > click);
			return {
				timeOrigin: performance.timeOrigin,
				interactiveMs: interactive - click,
				frameMs: frame - click,
				htmlWaitMs: Math.max(0, responseEnd - click),
				htmlRequestMs: html.responseEnd - html.startTime,
				transferBytes: html.transferSize,
				longTasks: tasks.length,
				longTaskMs: tasks.reduce((total, task) => total + task.duration, 0),
				phases: phase,
			};
		}, { url: url('products'), native });
		const sameDocument = documentStart === sample.timeOrigin;
		assert.equal(sameDocument, !native, 'Navigation must take its expected path');
		assert(sample.interactiveMs >= 0 && sample.frameMs >= sample.interactiveMs);
		assert.equal(getsBeforeClick, Number(warm || hover));
		const getsAfterClick = visit.productGets - getsBeforeClick;
		assert.equal(getsAfterClick, Number(!warm && !hover), 'Expected request count verifies the cache mode');
		assert.equal(await page.locator('tbody tr').count(), rowCount);
		assert.equal(await page.locator('tbody tr').first().getAttribute('id'), `item-${expectedIds[0]}`);
		if (morph) {
			const verified = await page.evaluate(ids => {
				const rows = document.querySelector('tbody').rows;
				return ids.every((id, index) => {
					const row = rows[index];
					return row === window.ssrProbe.originalRows.get('item-' + id)
						&& row.cells[2].textContent === String(id % 19 + 1);
				});
			}, expectedIds);
			assert(verified, 'Every keyed row must retain identity, receive the new stock and occupy its expected index');
			if (countMoves) sample.rowInsertions = await page.evaluate(() => window.ssrProbe.rowInsertions);
		}
		const select = page.locator('tbody button').first();
		await select.click();
		await page.waitForFunction(expected => document.querySelector('#selected').textContent === expected, String(expectedIds[0]));
		assert.equal(await select.getAttribute('aria-pressed'), 'true');
		assert.deepEqual(errors, []);
		return {
			profile: profileName, mode, variant, round, runtimeVersion, getsBeforeClick, getsAfterClick,
			productBytes: visit.productBytes, preloadMs, ...sample,
		};
	} finally {
		requests.delete(id);
		await context.close();
	}
}

function stats(values) {
	const sorted = values.slice().sort((a, b) => a - b);
	const percentile = fraction => Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 10) / 10;
	return { median: percentile(0.5), p95: percentile(0.95) };
}

let browser;
try {
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	const channel = process.env.GYOS_BENCH_CHANNEL || (process.platform === 'win32' ? 'chrome' : undefined);
	browser = await chromium.launch({ channel });
	const samples = [];
	for (const profile of profileNames) {
		for (let round = 0; round <= rounds; round++) {
			for (let index = 0; index < selectedModes.length; index++) {
				const mode = selectedModes[(index + round) % selectedModes.length];
				for (let offset = 0; offset < variants.length; offset++) {
					const variant = variants[(offset + round) % variants.length];
					const sample = await measure(browser, profile, mode, variant, round);
					if (round !== 0) samples.push(sample);
				}
			}
			if (round % 5 === 0 || round === rounds) {
				console.error(`${profile}: ${round}/${rounds} measured rounds`);
			}
		}
	}
	const summary = profileNames.flatMap(profile => selectedModes.flatMap(mode => variants.map(variant => {
		const group = samples.filter(sample => sample.profile === profile && sample.mode === mode && sample.variant === variant);
		const fields = ['interactiveMs', 'frameMs', 'htmlWaitMs', 'htmlRequestMs', 'longTasks', 'longTaskMs'];
		if (mode === 'boost-hover') fields.push('preloadMs');
		return {
			profile, mode, variant, samples: group.length,
			getsBeforeClick: group[0].getsBeforeClick,
			getsAfterClick: group[0].getsAfterClick,
			samplesWithLongTasks: group.filter(sample => sample.longTasks > 0).length,
			...Object.fromEntries(fields.map(field => [field, stats(group.map(sample => sample[field]))])),
			phases: Object.fromEntries(Object.keys(group[0].phases).map(phase =>
				[phase, stats(group.map(sample => sample.phases[phase]))])),
		};
	})));
	const report = {
		browser: browser.version(), channel, node: process.version, platform: process.platform, osRelease: release(),
		cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem(),
		bundleSha256: createHash('sha256').update(bundle).digest('hex'),
		baselineSha256: baseline && createHash('sha256').update(baseline).digest('hex'),
		rowCount, htmlDelay, profiles, summary, samples,
	};
	if (output) {
		await mkdir(dirname(output), { recursive: true });
		await writeFile(output, JSON.stringify(report, null, 2) + '\n');
	}
	console.log(JSON.stringify({ ...report, samples: samples.length }, null, 2));
} finally {
	await browser?.close();
	server.close();
}
