import { afterEach, describe, expect, it, vi } from 'vitest';
import Gyos, { type ComponentContext } from '../src/index';

afterEach(() => {
	Gyos.cleanup();
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

describe('scope signal', () => {
	it('finishes observer cleanup before abort even on a lazy first read', () => {
		const log: string[] = [];
		Gyos.scope('ObserveAbort', {
			onMount(ctx) {
				ctx.$effect(() => () => {
					log.push(ctx.signal.aborted ? 'already aborted' : 'dispose');
					ctx.signal.addEventListener('abort', () => log.push('abort'));
				});
			},
			onUnmount() { log.push('unmount'); }
		});
		document.body.innerHTML = '<main g-scope="ObserveAbort"></main>';
		Gyos.mountAll();
		Gyos.cleanup();
		expect(log).toEqual(['dispose', 'abort', 'unmount']);
	});

	it('is lazy and a first read after teardown returns a stable aborted signal', () => {
		const Native = AbortController;
		const created = vi.fn();
		vi.stubGlobal('AbortController', class extends Native {
			constructor() { super(); created(); }
		});
		let old!: ComponentContext;
		Gyos.scope('LazySignal', ctx => { old = ctx; return {}; });
		document.body.innerHTML = '<main g-scope="LazySignal"></main>';
		Gyos.mountAll();
		Gyos.cleanup();
		expect(created).not.toHaveBeenCalled();
		expect(old.signal.aborted).toBe(true);
		expect(old.signal).toBe(old.signal);
		expect(created).toHaveBeenCalledTimes(1);
	});

	it('keeps native identity, cancels listeners before onUnmount and is idempotent', () => {
		const log: string[] = [];
		let signal!: AbortSignal;
		Gyos.scope('Listener', ctx => {
			signal = ctx.signal;
			signal.addEventListener('abort', () => log.push('abort'));
			window.addEventListener('scope-ping', () => log.push('ping'), { signal });
			return {
				saved: signal,
				onMount(current) { log.push(current.signal === this.saved ? 'same' : 'different'); },
				onUnmount() { log.push(ctx.signal.aborted ? 'disposed' : 'alive'); }
			};
		});
		document.body.innerHTML = '<main g-scope="Listener"></main>';
		Gyos.mountAll();
		expect(signal).toBeInstanceOf(AbortSignal);
		window.dispatchEvent(new Event('scope-ping'));
		Gyos.cleanup();
		Gyos.cleanup();
		window.dispatchEvent(new Event('scope-ping'));
		expect(log).toEqual(['same', 'ping', 'abort', 'disposed']);
	});

	it('separates siblings sharing state and unmounts child signals with their parent', () => {
		const signals: AbortSignal[] = [];
		Gyos.scope('SharedSignals', { onMount(ctx) { signals.push(ctx.signal); } });
		document.body.innerHTML = '<main g-scope="{}"><i g-scope="SharedSignals"></i><i g-scope="SharedSignals"></i></main>';
		Gyos.mountAll();
		const first = document.querySelector('i')!;
		Gyos.cleanup(first);
		expect(signals.map(s => s.aborted)).toEqual([true, false]);
		Gyos.mount(first);
		expect(new Set(signals).size).toBe(3);
		Gyos.cleanup(document.querySelector('main')!);
		expect(signals.map(s => s.aborted)).toEqual([true, true, true]);
	});

	it('keeps the replacement mount registered when an abort listener remounts the same host', () => {
		const signals: AbortSignal[] = [];
		document.body.innerHTML = '<main g-scope="ReplaceOnAbort"></main>';
		const el = document.querySelector('main')!;
		Gyos.scope('ReplaceOnAbort', { onMount(ctx) { signals.push(ctx.signal); } });
		Gyos.mount(el);
		signals[0].addEventListener('abort', () => Gyos.mount(el));
		Gyos.cleanup(el);
		expect(Gyos.mountedScopes().has(el)).toBe(true);
		expect(signals.map(s => s.aborted)).toEqual([true, false]);
		Gyos.cleanup(el);
		expect(signals[1].aborted).toBe(true);
	});

	it('uses a new mount context when g-scope-persist restores the cached object', () => {
		const signals: AbortSignal[] = [];
		const factory = vi.fn((ctx: ComponentContext) => ({
			original: ctx.signal,
			onMount(current: ComponentContext) { signals.push(current.signal); }
		}));
		Gyos.scope('CacheSignals', factory);
		document.body.innerHTML = '<section g-scope="CacheSignals" g-scope-persist="cached-signal"></section>';
		Gyos.mountAll();
		const root = document.querySelector('section')!;
		const state = Gyos.mountedScopes().get(root);
		Gyos.cleanup(root);
		Gyos.mount(root);
		expect(factory).toHaveBeenCalledTimes(1);
		expect(Gyos.mountedScopes().get(root)).toBe(state);
		expect(state.original).toBe(signals[0]);
		expect(signals.map(s => s.aborted)).toEqual([true, false]);
	});

	it('only creates a lifetime on hydration, never for canceled hydration', () => {
		const signals: AbortSignal[] = [];
		Gyos.scope('DeferredSignal', ctx => { signals.push(ctx.signal); return {}; });
		document.body.innerHTML = '<main g-scope="DeferredSignal" g-hydrate="interaction"></main>';
		const el = document.querySelector('main')!;
		Gyos.mount(el);
		Gyos.cleanup(el);
		el.dispatchEvent(new Event('mouseenter'));
		expect(signals).toEqual([]);
		Gyos.mount(el);
		el.dispatchEvent(new Event('mouseenter'));
		expect(signals.map(s => s.aborted)).toEqual([false]);
		Gyos.cleanup(el);
		expect(signals[0].aborted).toBe(true);
	});

	it('releases the registered lifetime if a directive throws during initial parsing', () => {
		let old!: ComponentContext;
		Gyos.directive('fail-signal-mount', { mounted() { throw new Error('parse failed'); } });
		Gyos.scope('BadTemplate', ctx => { old = ctx; return {}; });
		document.body.innerHTML = '<main g-scope="BadTemplate"><i g-fail-signal-mount></i></main>';
		expect(() => Gyos.mountAll()).toThrow('parse failed');
		expect(old.signal.aborted).toBe(true);
		expect(Gyos.mountedScopes().size).toBe(0);
	});

	it.each(['throw', 'invalid', 'cleanup'])('ends a factory lifetime on %s before registration', mode => {
		const el = document.createElement('section');
		document.body.append(el);
		let signal!: AbortSignal;
		Gyos.scope(el, ctx => {
			signal = ctx.signal;
			if (mode === 'throw') throw new Error('factory failed');
			if (mode === 'invalid') return null as any;
			Gyos.cleanup(el);
			return {};
		});
		if (mode === 'throw') expect(() => Gyos.mount(el)).toThrow('factory failed');
		else Gyos.mount(el);
		expect(signal.aborted).toBe(true);
		expect(Gyos.mountedScopes().has(el)).toBe(false);
	});
});
