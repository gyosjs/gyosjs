import { test, expect } from '@playwright/test';
import type { NavigationContext } from '../../src/core/router/router';

// Locally generated PCM; no server media, credentials or external requests.
function sound() {
	const rate = 8000, samples = rate * 12, wav = Buffer.alloc(44 + samples);
	wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
	wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate, 28); wav.writeUInt16LE(1, 32);
	wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(samples, 40);
	wav.fill(128, 44);
	return wav;
}

for (const mode of ['inner', 'replace', 'morph', 'page-outlet']) {
	for (const interrupted of [false, true]) {
		test(`${mode === 'page-outlet' ? 'shell player outside the outlet' : `body ${mode}`} preserves playing audio across ${interrupted ? 'aborted' : 'completed'} slow scripts`, async ({ page, browserName }) => {
			test.skip(process.platform === 'win32' && browserName === 'webkit', 'Windows WebKit cannot play the PCM fixture (NotSupportedError); Linux CI exercises playback.');
			let release!: () => void, requested!: () => void;
			const gate = new Promise<void>(resolve => { release = resolve; });
			const pending = new Promise<void>(resolve => { requested = resolve; });
			const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
			await page.route('**/persist-media/**', async route => {
				const path = new URL(route.request().url()).pathname;
				if (path.endsWith('.wav')) {
					const wav = sound();
					const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range || '');
					const start = range ? Number(range[1]) : 0;
					const end = range?.[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
					return route.fulfill({ status: range ? 206 : 200, contentType: 'audio/wav',
						headers: { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${wav.length}` } : {}) },
						body: wav.subarray(start, end + 1) });
				}
				if (path.endsWith('.js')) {
					requested(); await gate;
					return route.fulfill({ contentType: 'text/javascript', body: 'window.mediaScriptLoaded = true;' });
				}
				const pageControls = `<button id="play" onclick="document.querySelector('audio').play()">Play</button>
					${path.endsWith('/next') ? '<script src="/persist-media/slow.js"></script>' : ''}`;
				const player = `<section id="player" g-persist="audio-player">
					<audio id="audio" loop src="/persist-media/sound.wav"></audio>
					<input id="seek" type="range" aria-label="Seek">
					</section><div id="toast" g-persist="toast" role="status" hidden></div>`;
				const outlet = mode === 'page-outlet' ? '' : 'g-outlet g-snapshot';
				const content = mode === 'page-outlet'
					? `<main id="page-outlet" g-outlet g-snapshot>${pageControls}</main>${player}`
					: pageControls + player;
				return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><html><head><meta charset="utf-8">
					<script src="/gyos-dist/gyos.csp.auto.min.js"></script></head><body g-boost ${outlet}>${content}</body></html>` });
			});
			await page.goto('/persist-media/start');
			await page.locator('#play').click();
			await page.locator('audio').evaluate((a: HTMLAudioElement) => a.play());
			await expect.poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThan(0);
			await page.evaluate(({ mode }) => {
				const w = window as any;
				w.originalAudio = document.querySelector('audio'); w.pauses = 0;
				w.mediaNavigations = [];
				w.Gyos.onNavigationEnd((context: NavigationContext) => {
					const audio = document.querySelectorAll('audio');
					w.mediaNavigations.push({
						path: new URL(context.url).pathname,
						outcome: context.outcome,
						committed: context.committed,
						count: audio.length,
						same: audio[0] === w.originalAudio,
						paused: w.originalAudio.paused,
						pauses: w.pauses,
					});
				});
				if (mode === 'page-outlet') {
					w.originalSeek = document.querySelector('#seek');
					w.originalSeek.focus({ preventScroll: true });
				}
				w.originalAudio.addEventListener('pause', () => w.pauses++);
				w.navigationAbort = new AbortController();
				w.Gyos.navigate('/persist-media/next', { swap: mode === 'page-outlet' ? 'inner' : mode, signal: w.navigationAbort.signal }).then((result: any) => { w.navigationResult = result; });
			}, { mode });
			await pending;
			try {
				await page.waitForTimeout(400);
				expect(await page.evaluate(() => {
					const w = window as any; return { connected: w.originalAudio.isConnected, paused: w.originalAudio.paused };
				})).toEqual({ connected: true, paused: false });
				if (interrupted) await page.evaluate(() => (window as any).navigationAbort.abort());
			} finally { release(); }
			await expect.poll(() => page.evaluate(() => (window as any).navigationResult?.outcome)).toBe(interrupted ? 'aborted' : 'success');
			expect(await page.evaluate(() => {
				const w = window as any;
				return { same: document.querySelector('audio') === w.originalAudio, paused: w.originalAudio.paused, pauses: w.pauses };
			})).toEqual({ same: true, paused: false, pauses: 0 });
			if (mode === 'page-outlet') {
				await expect(page.locator('#seek')).toBeFocused();
				expect(await page.locator('#seek').evaluate(node => node === (window as any).originalSeek)).toBe(true);
				await expect(page.locator('#toast')).toBeHidden();
			}
			if (!interrupted) {
				// Browser history updates the URL before Gyos reconnects the parked player.
				const expectFinishedPlayback = (index: number, path: string) =>
					expect.poll(() => page.evaluate(index => (window as any).mediaNavigations[index], index))
						.toEqual({ path, outcome: 'success', committed: true, count: 1, same: true, paused: false, pauses: 0 });

				await page.goBack();
				await expectFinishedPlayback(1, '/persist-media/start');
				await page.goForward();
				await expectFinishedPlayback(2, '/persist-media/next');
				if (mode === 'page-outlet') await expect(page.locator('#seek')).toBeFocused();
			}
			expect(errors).toEqual([]);
		});
	}
}
