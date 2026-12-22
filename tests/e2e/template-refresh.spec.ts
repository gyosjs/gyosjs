import { expect, test } from '@playwright/test';

for (const build of ['standard', 'csp']) {
	test(`${build} keeps nested keyed drafts and cancels stale writes during leave`, async ({ page }) => {
		await page.goto('/router/layout-base.html');
		await page.addScriptTag({ path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js` });
		await page.clock.install();
		await page.clock.pauseAt(new Date(Date.now() + 60_000));
		await page.evaluate(() => {
			const G = (window as any).Gyos;
			G.registerTransition('draft-out', { duration: 300 });
			G.scope('NestedDraft', () => ({
				groups: [{ id: 1, rows: [{ id: 1, title: 'A' }, { id: 2, title: 'B' }] }, { id: 2, rows: [] }]
			}));
			document.body.innerHTML = `<main g-scope="NestedDraft"><section *for="group in groups" g-key="group.id">
				<div *for="row in group.rows" g-key="row.id" g-transition="draft-out">
					<input g-model.debounce.100="row.title"><b>{row.title}</b>
				</div></section></main>`;
			G.mountAll();
			(window as any).editor = G.mountedScopes().get(document.querySelector('main'));
		});
		const input = page.locator('main input').first();
		await input.focus();
		await input.fill('draft');
		await input.evaluate((el: HTMLInputElement) => el.setSelectionRange(1, 3));
		await page.clock.runFor(40);
		await page.evaluate(() => {
			const { groups } = (window as any).editor;
			groups[0].rows.reverse();
			groups.reverse();
		});
		const moved = page.locator('main input').nth(1);
		await expect(moved).toBeFocused();
		expect(await moved.evaluate((el: HTMLInputElement) => [el.value, el.selectionStart, el.selectionEnd])).toEqual(['draft', 1, 3]);
		await page.clock.runFor(59);
		await expect(page.locator('main b')).toHaveText(['B', 'A']);
		await page.clock.runFor(1);
		await expect(page.locator('main b')).toHaveText(['B', 'draft']);
		await input.fill('discard');
		await page.evaluate(() => (window as any).editor.groups[1].rows.shift());
		await page.clock.runFor(120);
		expect(await page.evaluate(() => (window as any).editor.groups[1].rows[0].title)).toBe('draft');
		await page.clock.runFor(400);
		await expect(page.locator('main input')).toHaveCount(1);
		await expect(input).toHaveValue('draft');
	});

	test(`${build} skips equal DOM writes and restores static styles after a shorthand`, async ({ page }) => {
		await page.goto('/router/layout-base.html');
		await page.addScriptTag({ path: `dist/gyos.${build === 'csp' ? 'csp.' : ''}auto.min.js` });
		const snapshots = await page.evaluate(async () => {
			const G = (window as any).Gyos;
			G.scope('LiveStyles', () => ({ row: { on: true, styles: { margin: '4px 8px', color: 'red' }, label: 'OK', html: '<input>' } }));
			document.body.innerHTML = `<main g-scope="LiveStyles">
				<strong style="margin-left: 7px !important" :style="row.styles" :class="{on: row.on, off: !row.on}" g-text="row.label"></strong>
				<div g-html="row.html"></div></main>`;
			G.mountAll();
			const root = document.querySelector('main')!;
			const state = G.mountedScopes().get(root);
			const strong = root.querySelector('strong')!;
			const input = root.querySelector('input')!;
			input.focus();
			const initial = [strong.style.marginLeft, strong.style.marginTop];
			const observer = new MutationObserver(() => {});
			observer.observe(root, { subtree: true, attributes: true, childList: true, characterData: true });
			G.batch(() => { state.row = { ...state.row }; });
			const writes = observer.takeRecords().length;
			observer.disconnect();
			const focused = document.activeElement === input;
			G.batch(() => { state.row.styles = {}; });
			return { initial, focused, writes, restored: [strong.style.marginLeft, strong.style.getPropertyPriority('margin-left'), strong.style.marginTop] };
		});
		expect(snapshots).toEqual({ initial: ['8px', '4px'], focused: true, writes: 0, restored: ['7px', 'important', ''] });
	});
}
