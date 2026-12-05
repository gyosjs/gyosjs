import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { chromium, firefox, webkit } from '@playwright/test';

// Served as an external script so the same recipe runs under CSP.
function stockClient(mode) {
	const observed = window.stockProbe = { attempts: [], events: 0, opens: 0, unmounts: 0 };
	Gyos.scope('StockUpdates', () => {
		let stop;
		return {
			onMount() {
				const lifetime = new AbortController();
				const stream = new EventSource('/events');
				let dirty = false;
				let running = false;
				let waiting = false;
				let timer = null;
				let endCount = 0;

				async function refresh() {
					const result = await Gyos.refresh({
						target: '#stock', background: true, strictSource: true, signal: lifetime.signal,
					});
					observed.attempts.push({ outcome: result.outcome, committed: result.committed });
					return result;
				}

				function schedule() {
					if (!dirty || running || waiting || timer !== null || lifetime.signal.aborted) return;
					timer = setTimeout(flush, 0);
				}

				async function flush() {
					timer = null;
					dirty = false;
					running = true;
					const previousEnd = endCount;
					try {
						const result = await refresh();
						if (result.outcome === 'aborted' && !result.committed && !lifetime.signal.aborted) {
							dirty = true;
							// A skipped refresh has no end hook. Wait for the busy visit
							// unless it already finished while our promise was settling.
							waiting = endCount === previousEnd;
						}
					} finally {
						running = false;
						schedule();
					}
				}

				function invalidate() {
					if (mode === 'direct') {
						void refresh();
						return;
					}
					dirty = true;
					schedule();
				}

				const unsubscribe = Gyos.onNavigationEnd(() => {
					endCount++;
					waiting = false;
					schedule();
				});
				stream.addEventListener('open', () => {
					observed.opens++;
					// Resync on every connection, including a reconnect after missed events.
					invalidate();
				});
				stream.addEventListener('stock-changed', () => {
					observed.events++;
					invalidate();
				});
				stop = () => {
					stream.close();
					unsubscribe();
					clearTimeout(timer);
					lifetime.abort();
					observed.unmounts++;
				};
			},
			onUnmount() { stop?.(); },
		};
	});
}

function latch() {
	let release;
	const ready = new Promise(resolve => { release = resolve; });
	return { ready, release };
}

async function startFixture(bundle, runtime, mode) {
	const streams = new Set();
	const gates = new Map();
	const stats = { stock: 0, reads: 0, writes: 0, connections: 0, closes: 0 };
	const csp = runtime === 'csp'
		? { 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'" }
		: {};
	const html = (title, content) => `<!doctype html><html><head><title>${title}</title>
		<script src="/runtime.js"></script><script src="/stock-client.js"></script>
		</head><body g-boost><main id="app" g-outlet>${content}</main></body></html>`;
	const server = createServer(async (request, response) => {
		const path = request.url;
		const boosted = request.headers['x-gyos-boost'] === '1';
		const stock = stats.stock;
		const send = (type, body) => response.writeHead(200, {
			'Content-Type': `${type}; charset=utf-8`,
			'Cache-Control': 'no-store',
			...csp,
		}).end(body);
		if (path === '/runtime.js') return send('text/javascript', bundle);
		if (path === '/stock-client.js') return send('text/javascript', `(${stockClient})(${JSON.stringify(mode)})`);
		if (path === '/editor' && request.method === 'POST') {
			stats.writes++;
			stats.stock++;
			for (const stream of streams) stream.write('event: stock-changed\ndata: changed\n\n');
			return response.writeHead(303, { Location: '/editor' }).end();
		}
		if (path === '/editor') {
			return send('text/html', `<!doctype html><p id="saved">${stock}</p><form method="post"><button>Save stock</button></form>`);
		}
		if (path === '/dashboard' && boosted) stats.reads++;
		const gate = gates.get(path);
		if (gate) {
			gates.delete(path);
			gate.arrived.release();
			await gate.respond.ready;
		}
		if (response.destroyed) return;
		if (path === '/events') {
			stats.connections++;
			streams.add(response);
			response.on('close', () => {
				streams.delete(response);
				stats.closes++;
			});
			response.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				...csp,
			});
			response.write('retry: 100\n: connected\n\n');
			return;
		}
		if (path === '/dashboard') {
			return send('text/html', html('Dashboard', `<section g-scope="StockUpdates">
				<p id="stock"><span>${stock}</span></p>
				<a href="/activity" g-target="#activity" g-current-state>Activity</a>
				<div id="activity">Activity idle</div><a href="/details">Details</a>
				</section>`));
		}
		if (path === '/activity') return send('text/html', '<div id="activity">Activity loaded</div>');
		if (path === '/details') return send('text/html', html('Details', '<h1>Details</h1><a href="/dashboard">Dashboard</a>'));
		response.writeHead(404).end();
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		origin: `http://127.0.0.1:${server.address().port}`,
		stats,
		streams,
		pause(path) {
			assert(!gates.has(path));
			const arrived = latch();
			const respond = latch();
			gates.set(path, { arrived, respond });
			return { arrived: arrived.ready, release: respond.release };
		},
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}

const waitForStock = (page, stock) => page.waitForFunction(value =>
	document.querySelector('#stock')?.textContent.trim() === String(value), stock);
const waitForObserved = (page, field, count) => page.waitForFunction(({ field, count }) => {
	const value = window.stockProbe?.[field];
	return (Array.isArray(value) ? value.length : value) === count;
}, { field, count });
const observe = page => page.evaluate(() => window.stockProbe);

async function waitForServer(promise, description) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), 15_000);
		})]);
	} finally {
		clearTimeout(timer);
	}
}

async function run(browser, bundle, runtime, scenario) {
	const mode = scenario === 'direct-busy' ? 'direct' : 'coalesced';
	const fixture = await startFixture(bundle, runtime, mode);
	const context = await browser.newContext();
	const errors = [];
	const gates = [];
	const pause = path => {
		const gate = fixture.pause(path);
		gates.push(gate);
		return { ...gate, wait: () => waitForServer(gate.arrived, path) };
	};
	try {
		const reader = await context.newPage();
		const writer = await context.newPage();
		for (const page of [reader, writer]) {
			page.setDefaultTimeout(15_000);
			page.on('pageerror', error => errors.push(error.message));
		}
		await reader.addInitScript(() => {
			window.stockCspViolations = [];
			document.addEventListener('securitypolicyviolation', event => window.stockCspViolations.push(event.effectiveDirective));
		});
		await Promise.all([reader.goto(fixture.origin + '/dashboard'), writer.goto(fixture.origin + '/editor')]);
		await waitForObserved(reader, 'attempts', 1);
		assert.equal(fixture.streams.size, 1);
		assert.equal(fixture.stats.reads, 1);
		assert.deepEqual((await observe(reader)).attempts, [{ outcome: 'success', committed: true }]);
		const initialHistory = await reader.evaluate(() => history.length);
		async function save(stock) {
			await writer.getByRole('button', { name: 'Save stock' }).click();
			await writer.waitForFunction(value => document.querySelector('#saved')?.textContent === String(value), stock);
		}

		let expectedReads;
		let expectedStock;
		switch (scenario) {
			case 'idle':
				await save(1);
				await waitForStock(reader, 1);
				await waitForObserved(reader, 'attempts', 2);
				expectedReads = 1;
				expectedStock = '1';
				break;
			case 'direct-busy':
			case 'coalesced-busy': {
				const visit = pause('/activity');
				await Promise.all([visit.wait(), reader.getByRole('link', { name: 'Activity' }).click()]);
				await save(1);
				await waitForObserved(reader, 'attempts', 2);
				assert.deepEqual((await observe(reader)).attempts.at(-1), { outcome: 'aborted', committed: false });
				if (mode === 'coalesced') {
					await save(2);
					await save(3);
					await waitForObserved(reader, 'events', 3);
					assert.equal((await observe(reader)).attempts.length, 2);
				}
				assert.equal(fixture.stats.reads, 1);
				visit.release();
				await reader.getByText('Activity loaded').waitFor();
				if (mode === 'coalesced') {
					await waitForStock(reader, 3);
					await waitForObserved(reader, 'attempts', 3);
				}
				expectedReads = mode === 'direct' ? 0 : 1;
				expectedStock = mode === 'direct' ? '0' : '3';
				break;
			}
			case 'events-during-fetch': {
				const refresh = pause('/dashboard');
				await save(1);
				await refresh.wait();
				await save(2);
				await save(3);
				await waitForObserved(reader, 'events', 3);
				assert.equal(fixture.stats.reads, 2);
				refresh.release();
				await waitForStock(reader, 3);
				await waitForObserved(reader, 'attempts', 3);
				expectedReads = 2;
				expectedStock = '3';
				break;
			}
			case 'leave-and-return': {
				const visit = pause('/details');
				const disconnected = new Promise(resolve => [...fixture.streams][0].once('close', resolve));
				await Promise.all([visit.wait(), reader.getByRole('link', { name: 'Details' }).click()]);
				await save(1);
				await waitForObserved(reader, 'attempts', 2);
				visit.release();
				await reader.getByRole('heading', { name: 'Details' }).waitFor();
				await waitForServer(disconnected, 'the dashboard SSE connection to close');
				assert.equal((await observe(reader)).unmounts, 1);
				assert.equal(fixture.streams.size, 0);
				await save(2);
				assert.equal(fixture.stats.reads, 1);
				// Back restores a fresh dashboard scope and its stream.
				await reader.goBack({ waitUntil: 'commit' });
				await waitForObserved(reader, 'opens', 2);
				await waitForStock(reader, 2);
				await waitForObserved(reader, 'attempts', 3);
				assert.equal(fixture.streams.size, 1);
				await save(3);
				await waitForStock(reader, 3);
				await waitForObserved(reader, 'attempts', 4);
				expectedReads = 3; // Back, subscription open, and the next invalidation.
				expectedStock = '3';
				break;
			}
			case 'reconnect': {
				const reconnect = pause('/events');
				[...fixture.streams][0].end();
				await reconnect.wait();
				assert.equal(fixture.streams.size, 0);
				await save(1);
				reconnect.release();
				await waitForObserved(reader, 'opens', 2);
				await waitForStock(reader, 1);
				await waitForObserved(reader, 'attempts', 2);
				assert.equal((await observe(reader)).events, 0);
				assert.equal(fixture.streams.size, 1);
				expectedReads = 1;
				expectedStock = '1';
				break;
			}
		}
		const result = await reader.evaluate(() => ({
			...window.stockProbe,
			path: location.pathname,
			stock: document.querySelector('#stock')?.textContent.trim(),
			title: document.title,
			historyLength: history.length,
		}));
		assert.equal(result.path, '/dashboard');
		assert.equal(result.title, 'Dashboard');
		assert.equal(result.stock, expectedStock);
		assert.equal(result.historyLength - initialHistory, scenario === 'leave-and-return' ? 1 : 0);
		assert.equal(fixture.stats.reads - 1, expectedReads);
		assert.deepEqual(errors, []);
		assert.deepEqual(await reader.evaluate(() => window.stockCspViolations), []);
		const { stock: serverStock, ...stats } = fixture.stats;
		return { scenario, ...result, ...stats, serverStock, openStreams: fixture.streams.size };
	} catch (error) {
		throw new Error(`SSE case ${scenario} failed: ${JSON.stringify({ ...fixture.stats, errors })}`, { cause: error });
	} finally {
		for (const gate of gates) gate.release();
		await context.close();
		fixture.close();
	}
}

const engines = { chromium, firefox, webkit };
const name = process.env.GYOS_BENCH_BROWSER || 'chromium';
const runtime = process.env.GYOS_PROBE_RUNTIME || 'standard';
assert(engines[name], 'Use chromium, firefox or webkit.');
assert(['standard', 'csp'].includes(runtime), 'Use standard or csp.');
const filename = runtime === 'csp' ? 'gyos.csp.auto.min.js' : 'gyos.auto.min.js';
const bundle = await readFile(resolve(process.env.GYOS_PROBE_DIST || 'dist', filename));
const options = process.platform === 'win32' && name === 'chromium' ? { channel: 'chrome' } : {};
const browser = await engines[name].launch(options);
try {
	console.log(JSON.stringify({ browser: name, version: browser.version(), runtime,
		bundleSha256: createHash('sha256').update(bundle).digest('hex') }));
	for (const scenario of ['idle', 'direct-busy', 'coalesced-busy', 'events-during-fetch', 'leave-and-return', 'reconnect']) {
		console.log(JSON.stringify(await run(browser, bundle, runtime, scenario)));
	}
} finally {
	await browser.close();
}
