import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, release } from 'node:os';
import { dirname } from 'node:path';
import { chromium } from '@playwright/test';

const visits = Number(process.env.GYOS_MEMORY_VISITS ?? 150);
const backSteps = Number(process.env.GYOS_MEMORY_BACK ?? 20);
const rounds = Number(process.env.GYOS_MEMORY_ROUNDS ?? 2);
const rowCount = Number(process.env.GYOS_MEMORY_ROWS ?? 80);
const fragmentPairs = Number(process.env.GYOS_MEMORY_EXPECT_FRAGMENT_PAIRS ?? visits);
const publishedPath = process.env.GYOS_MEMORY_BUNDLE;
const modes = ['full', 'snapshot', 'partial'];
assert([visits, backSteps, rounds, rowCount].every(n => Number.isSafeInteger(n) && n > 0));
assert(visits >= 3 && backSteps < visits);
assert(Number.isSafeInteger(fragmentPairs) && fragmentPairs > 0);
const published = await readFile(publishedPath || new URL('../dist/gyos.auto.min.js', import.meta.url));

async function buildProbe() {
	const { rollup } = await import('rollup');
	const { default: configs } = await import('../rollup.config.js');
	const config = configs.find(item => item.output.file === 'dist/gyos.auto.min.js');
	assert(config, 'Standard minified auto entry is required');
	const { plugins, output, ...input } = config;
	const anchor = 'const historyFragments = new Map();';
	const probe = {
		name: 'router-memory-counts',
		renderChunk(code) {
			const index = code.indexOf(anchor);
			assert(index >= 0 && index === code.lastIndexOf(anchor), 'Expected one router map declaration');
			const end = index + anchor.length;
			return {
				code: code.slice(0, end) + `
					globalThis.readRouterMemory = ({ discardedEntries, discardedUrls }) => {
						const dead = new Set(discardedEntries);
						let snapshotBytes = 0, discardedSnapshots = 0, discardedSnapshotBytes = 0;
						const encoder = new TextEncoder();
						for (const [url, snapshot] of snapshots) {
							const bytes = encoder.encode(snapshot.html).byteLength;
							snapshotBytes += bytes;
							if (discardedUrls.includes(url)) {
								discardedSnapshots++;
								discardedSnapshotBytes += bytes;
							}
						}
						let fragmentEdges = 0, discardedFragmentEdges = 0;
						for (const [entry, neighbours] of historyFragments) {
							for (const neighbour of neighbours.keys()) {
								fragmentEdges++;
								if (dead.has(entry) || dead.has(neighbour)) discardedFragmentEdges++;
							}
						}
						return {
							snapshots: snapshots.size, snapshotBytes, discardedSnapshots, discardedSnapshotBytes,
							scrollEntries: scrollPositions.size,
							discardedScrollEntries: discardedEntries.filter(id => scrollPositions.has(id)).length,
							fragmentEntries: historyFragments.size, fragmentEdges, discardedFragmentEdges,
							preloads: preloadCache.size,
						};
					};
				` + code.slice(end),
				map: null,
			};
		},
	};
	const minify = plugins.findIndex(plugin => plugin.name === 'gyos-terser');
	assert(minify >= 0, 'Expected the standard build minifier');
	const bundle = await rollup({ ...input, plugins: [...plugins.slice(0, minify), probe, ...plugins.slice(minify)] });
	try {
		const { output: chunks } = await bundle.generate(output);
		assert.equal(chunks.length, 1);
		return Buffer.from(chunks[0].code);
	} finally {
		await bundle.close();
	}
}

const instrumented = await buildProbe();
const bundles = { published, instrumented };
const sessions = new Map();

function render(session, pageNumber) {
	const rows = Array.from({ length: rowCount }, (_, index) => `
		<tr id="sku-${index}"><td>SKU-${index}</td><td>Inventory item ${index}</td>
		<td>${pageNumber + index % 19}</td><td>Warehouse ${index % 4}</td></tr>`).join('');
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Inventory</title>
		<script src="/runtime/${session.bundle}"></script>
		<style>body{min-height:2400px}td{padding:3px}html{scroll-behavior:auto}</style>
		</head><body g-boost><main g-outlet ${session.mode === 'snapshot' ? 'g-snapshot' : ''}>
		<section id="stock">
		<h1 data-page="${pageNumber}">Stock page ${pageNumber}</h1><table><tbody>${rows}</tbody></table>
		</section></main></body></html>`;
}

const server = createServer((req, res) => {
	const [prefix, id, page] = new URL(req.url, 'http://localhost').pathname.slice(1).split('/');
	if (prefix === 'runtime' && Object.hasOwn(bundles, id)) {
		return res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'public, max-age=3600' }).end(bundles[id]);
	}
	const session = sessions.get(id);
	if (!session || req.method !== 'GET' || !/^\d+$/.test(page ?? '')) return res.writeHead(404).end();
	session.gets++;
	const html = render(session, Number(page));
	session.responseBytes = Buffer.byteLength(html);
	return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
});

async function measure(browser, mode, bundle, round) {
	const id = `${mode}-${bundle}-${round}`;
	const session = { mode, bundle, gets: 0, responseBytes: 0 };
	sessions.set(id, session);
	const origin = `http://127.0.0.1:${server.address().port}`;
	const route = index => `${origin}/inventory/${id}/${index}`;
	const context = await browser.newContext({ viewport: { width: 1100, height: 720 }, reducedMotion: 'reduce' });
	try {
		// Schedule each swap directly and let GC settle between checkpoints.
		await context.addInitScript(() => {
			Object.defineProperty(document, 'startViewTransition', { value: undefined });
		});
		const page = await context.newPage();
		const errors = [];
		page.on('pageerror', error => errors.push(error.message));
		const cdp = await context.newCDPSession(page);
		assert.equal((await page.goto(route(0))).status(), 200);
		const settings = await page.evaluate(() => {
			window.historyProbe = { completions: 0 };
			Gyos.onAfterNavigate(() => { window.historyProbe.completions++; });
			return { version: Gyos.version, timeOrigin: performance.timeOrigin };
		});
		const history = await cdp.send('Page.getNavigationHistory');
		const firstIndex = history.currentIndex;
		const entries = new Map();
		const checkpoints = [];
		const discard = { discardedEntries: [], discardedUrls: [] };

		const checkpoint = async label => {
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
			await cdp.send('HeapProfiler.collectGarbage');
			await cdp.send('HeapProfiler.collectGarbage');
			const { usedSize, embedderHeapUsedSize } = await cdp.send('Runtime.getHeapUsage');
			const dom = await cdp.send('Memory.getDOMCounters');
			const browserHistory = await cdp.send('Page.getNavigationHistory');
			const router = bundle === 'instrumented' ? await page.evaluate(input => window.readRouterMemory(input), discard) : null;
			checkpoints.push({
				label, usedSize, embedderHeapUsedSize, dom, router, gets: session.gets,
				historyEntries: browserHistory.entries.length - firstIndex,
				historyIndex: browserHistory.currentIndex - firstIndex,
			});
		};

		const navigate = async index => {
			await page.evaluate(async ({ url, target }) => {
				await Gyos.navigate(url, { target, scroll: false });
			}, { url: route(index), target: mode === 'partial' ? '#stock' : undefined });
			const result = await page.evaluate(() => ({
				id: history.state?.gyosEntryId, page: Number(document.querySelector('#stock h1').dataset.page),
				timeOrigin: performance.timeOrigin,
			}));
			assert.equal(result.page, index);
			assert.equal(page.url(), route(index));
			assert.equal(result.timeOrigin, settings.timeOrigin);
			assert(result.id, 'Expected a Gyos history entry');
			entries.set(index, result.id);
		};

		const hop = async (direction, index) => {
			const before = session.gets;
			const complete = await page.evaluate(direction => {
				const next = window.historyProbe.completions + 1;
				history[direction]();
				return next;
			}, direction);
			await page.waitForFunction(complete => window.historyProbe.completions >= complete, complete);
			assert.equal(page.url(), route(index));
			assert.equal(await page.locator('#stock h1').getAttribute('data-page'), String(index));
			assert.equal(await page.evaluate(() => performance.timeOrigin), settings.timeOrigin);
			return session.gets - before;
		};

		await checkpoint('initial');
		const stops = new Set([Math.floor(visits / 3), Math.floor(visits * 2 / 3), visits]);
		for (let index = 1; index <= visits; index++) {
			await navigate(index);
			if (stops.has(index)) await checkpoint(`after-${index}`);
		}
		assert.equal(session.gets, visits + 1);
		const backGets = [];
		const branchAt = visits - backSteps;
		for (let index = visits - 1; index >= branchAt; index--) backGets.push(await hop('back', index));
		await checkpoint('after-back');
		const forwardGets = await hop('forward', branchAt + 1);
		const revisitGets = await hop('back', branchAt);
		for (let index = branchAt + 1; index <= visits; index++) {
			discard.discardedUrls.push(route(index));
			discard.discardedEntries.push(entries.get(index));
		}
		await page.evaluate(() => window.scrollTo(0, 530));
		await navigate(visits + 1);
		await checkpoint('after-branch');
		const branched = await cdp.send('Page.getNavigationHistory');
		assert.equal(branched.entries.filter(entry => discard.discardedUrls.includes(entry.url)).length, 0);
		const expectedGets = mode === 'full' ? 1 : 0;
		const cachedHops = mode === 'partial' && bundle === 'instrumented' ? fragmentPairs : visits;
		assert(backGets.every((count, index) => count === (index < cachedHops ? expectedGets : 1)));
		const expectedRevisitGets = mode === 'partial' && backSteps > cachedHops ? 1 : expectedGets;
		assert.equal(forwardGets, expectedRevisitGets);
		assert.equal(revisitGets, expectedRevisitGets);
		await page.evaluate(() => window.scrollTo(0, 780));
		const branchBackGets = await hop('back', branchAt);
		assert.equal(await page.evaluate(() => window.scrollY), 530);
		const branchForwardGets = await hop('forward', visits + 1);
		assert.equal(await page.evaluate(() => window.scrollY), 780);
		assert.equal(branchBackGets, expectedGets);
		assert.equal(branchForwardGets, expectedGets);
		assert.deepEqual(errors, []);
		return {
			mode, bundle, round, version: settings.version, responseBytes: session.responseBytes,
			backGets, forwardGets, revisitGets, branchBackGets, branchForwardGets, checkpoints,
		};
	} finally {
		sessions.delete(id);
		await context.close();
	}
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
	for (const [bundle, source] of Object.entries(bundles)) {
		for (let round = 1; round <= rounds; round++) {
			for (const mode of modes) {
				const sample = await measure(browser, mode, bundle, round);
				samples.push(sample);
				console.error(bundle, mode, round, createHash('sha256').update(source).digest('hex').slice(0, 10));
			}
		}
	}
	const report = {
		browser: browser.version(), channel, platform: process.platform, osRelease: release(),
		cpu: cpus()[0]?.model, node: process.version, visits, backSteps, rounds, rowCount, fragmentPairs,
		bundleSha256: Object.fromEntries(Object.entries(bundles).map(([name, bytes]) =>
			[name, createHash('sha256').update(bytes).digest('hex')])),
		samples,
	};
	const json = JSON.stringify(report, null, 2) + '\n';
	const output = process.env.GYOS_MEMORY_OUTPUT;
	if (output) {
		await mkdir(dirname(output), { recursive: true });
		await writeFile(output, json);
	} else {
		console.log(json);
	}
} finally {
	await browser?.close();
	server.close();
}
