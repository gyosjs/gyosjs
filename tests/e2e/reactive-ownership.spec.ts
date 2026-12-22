import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	test(`${build} keeps the active editor and keyed rows stable while editing a shared store`, async ({ page }) => {
		await page.goto('/router/layout-base.html');
		await page.addScriptTag({ path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js` });
		await page.evaluate(() => {
			const G = (window as any).Gyos;
			const cart = G.store('EditableCart', { items: [{ id: 1, title: 'A' }, { id: 2, title: 'B' }] });
			const root = document.createElement('main');
			root.id = 'edit-cart';
			root.setAttribute('g-scope', 'CartOwner');
			root.innerHTML = '<input *for="row in cart.items" g-model="row.title"><b *for="row in cart.items" g-key="row.id">{row.title}</b>';
			document.body.append(root);
			G.scope('CartOwner', () => ({ cart }));
			G.mount(root);
		});
		const first = page.locator('#edit-cart input').first();
		const row = page.locator('#edit-cart b').first();
		const original = await row.elementHandle();
		await first.focus();
		await page.keyboard.press('End');
		await page.keyboard.type('123');
		await expect(first).toBeFocused();
		await expect(first).toHaveValue('A123');
		await expect(row).toHaveText('A123');
		expect(await original!.evaluate(el => el.isConnected)).toBe(true);
		await page.evaluate(() => { (window as any).Gyos.store('EditableCart').items[0].id = 3; });
		expect(await original!.evaluate(el => el.isConnected)).toBe(false);
		await page.evaluate(() => { (window as any).Gyos.store('EditableCart').items.reverse(); });
		await expect(page.locator('#edit-cart b')).toHaveText(['B', 'A123']);
	});

	test(`${build} releases stopped observer payloads and former store versions with a live child`, async ({ page, browserName }) => {
		test.skip(browserName !== 'chromium', 'Explicit GC requires Chromium DevTools.');
		await page.goto('/router/layout-base.html');
		await page.addScriptTag({ path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js` });
		await page.evaluate(() => {
			const G = (window as any).Gyos;
			const root = document.createElement('section');
			root.setAttribute('g-scope', 'ActiveEditor');
			document.body.append(root);
			G.scope('ActiveEditor', () => ({ items: [{ title: 'A' }] }));
			G.mount(root);
			const state = G.mountedScopes().get(root);
			const refs: any[] = [];
			const keep = (window as any).__editor = { state, refs, stops: [] as any[] };
			const observe = () => {
				const payload = { count: 0 };
				refs.push(new (globalThis as any).WeakRef(payload));
				const stop = state.$watch('items', () => payload.count++, { deep: true });
				const dispose = state.$effect(() => { payload.count += state.items.length; });
				stop(); dispose();
				keep.stops.push(stop, dispose);
			};
			for (let i = 0; i < 8; i++) observe();
			const store = G.store('OldCart', { row: { id: 1 } });
			keep.row = store.row;
			refs.push(new (globalThis as any).WeakRef(store[Symbol.for('gyos_scope_version')]));
			G.removeStore('OldCart');
		});
		const cdp = await page.context().newCDPSession(page);
		await cdp.send('HeapProfiler.collectGarbage');
		await cdp.send('HeapProfiler.collectGarbage');
		const result = await page.evaluate(() => {
			const editor = (window as any).__editor;
			editor.row.id++;
			editor.stops.forEach((stop: any) => stop());
			return [editor.row.id, editor.state.items.length, editor.refs.filter((ref: any) => ref.deref()).length];
		});
		expect(result).toEqual([2, 1, 0]);
	});
}
