import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	test(`${build} cancels a deferred scope effect when a nested batch is followed by cleanup`, async ({ page }) => {
		if (build === 'csp') await page.goto('/csp.html');
		else {
			await page.setContent('<!doctype html><html><body></body></html>');
			await page.addScriptTag({ path: 'dist/gyos.auto.min.js' });
		}
		const result = await page.evaluate(async () => {
			const G = (window as any).Gyos;
			const trigger = G.signal(0), value = G.signal(0);
			const doubled = G.computed(() => value() * 2);
			const seen: number[] = [], cleanups: number[] = [];
			const stop = trigger.subscribe(() => G.batch(() => value(2)));
			const root = document.createElement('section');
			root.setAttribute('g-scope', 'BatchCleanup');
			document.body.appendChild(root);
			G.scope('BatchCleanup', () => ({
				onMount() {
					this.$effect(() => {
						const n = doubled();
						seen.push(n);
						if (n === 4) G.batch(() => value(3));
						return () => { cleanups.push(n); };
					});
				}
			}));
			G.mount(root);
			G.batch(() => { trigger(1); value(1); });
			G.cleanup(root, true);
			stop();
			await Promise.resolve();
			return { seen, cleanups, value: doubled() };
		});
		expect(result).toEqual({ seen: [0, 4], cleanups: [0, 4], value: 6 });
	});

	test(`${build} updates membership and sparse array bindings without replacing the container`, async ({ page }) => {
		if (build === 'csp') await page.goto('/csp.html');
		else {
			await page.setContent('<!doctype html><html><body></body></html>');
			await page.addScriptTag({ path: 'dist/gyos.auto.min.js' });
		}
		const values = await page.evaluate(async () => {
			const Gyos = (window as any).Gyos;
			const root = document.createElement('section');
			root.setAttribute('g-scope', 'PresenceRegression');
			root.innerHTML = `<output>{'active' in flags ? 'yes' : 'no'} / {items.filter(keep).length}</output>`;
			document.body.appendChild(root);
			Gyos.scope('PresenceRegression', () => ({ flags: {}, items: new Array(3), keep: (value: unknown) => !!value }));
			Gyos.mount(root);
			const state = Gyos.mountedScopes().get(root);
			const read = () => root.textContent;
			const snapshots = [read()];
			state.flags.active = undefined;
			state.items[1] = 'first';
			await Promise.resolve();
			snapshots.push(read());
			Gyos.batch(() => { delete state.flags.active; delete state.items[1]; });
			snapshots.push(read());
			state.items[1] = 'again';
			await Promise.resolve();
			snapshots.push(read());
			Gyos.cleanup(root);
			state.flags.active = true;
			state.items[2] = 'after cleanup';
			await Promise.resolve();
			snapshots.push(read());
			return snapshots;
		});
		expect(values).toEqual(['no / 0', 'yes / 1', 'no / 0', 'no / 1', 'no / 1']);
	});

	test(`${build} bundle keeps computed reads current and DOM effects scheduled`, async ({ page }) => {
		const errors: string[] = [];
		page.on('pageerror', error => errors.push(error.message));
		page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
		if (build === 'csp') await page.goto('/csp.html');
		else {
			await page.setContent('<!doctype html><html><body></body></html>');
			await page.addScriptTag({ path: 'dist/gyos.auto.min.js' });
		}

		const snapshots = await page.evaluate(async () => {
			const Gyos = (window as any).Gyos;
			const count = Gyos.signal(2);
			const doubled = Gyos.computed(() => count() * 2);
			const root = document.createElement('section');
			root.setAttribute('g-scope', 'ComputedRegression');
			root.innerHTML = '<output>{count()} / {doubled()}</output>';
			document.body.appendChild(root);
			Gyos.scope('ComputedRegression', { count, doubled });
			Gyos.mount(root);
			const snapshot = () => ({ value: doubled(), text: root.querySelector('output')!.textContent });
			const initial = snapshot();
			count(3);
			const immediate = snapshot();
			await Promise.resolve();
			const deferred = snapshot();
			let insideBatch;
			Gyos.batch(() => { count(4); insideBatch = snapshot(); count(5); });
			const afterBatch = snapshot();
			Gyos.cleanup(root);
			count(6);
			await Promise.resolve();
			const disposed = snapshot();
			root.remove();
			return { initial, immediate, deferred, insideBatch, afterBatch, disposed };
		});
		expect(snapshots).toEqual({
			initial: { value: 4, text: '2 / 4' },
			immediate: { value: 6, text: '2 / 4' },
			deferred: { value: 6, text: '3 / 6' },
			insideBatch: { value: 8, text: '3 / 6' },
			afterBatch: { value: 10, text: '5 / 10' },
			disposed: { value: 12, text: '5 / 10' }
		});
		expect(errors).toEqual([]);
	});
}
