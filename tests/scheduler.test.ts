import { describe, expect, it, vi } from 'vitest';
import { batch, computed, effect, signal } from '../src/reactivity/signal';

describe('scheduler across nested notifications', () => {
	for (const mode of ['batch', 'queued'] as const) {
		for (const observer of ['subscriber', 'effect', 'computed'] as const) {
			it(`defers reentrant writes after a nested batch settles a pending ${observer} (${mode})`, async () => {
				const trigger = signal(0), count = signal(0);
				const values: number[] = [];
				const stopTrigger = trigger.subscribe(() => batch(() => count(2)));
				const derived = computed(() => count() * 10);
				const record = (n: number) => {
					values.push(n);
					if (n === 2) batch(() => count(3));
				};
				const stop = observer === 'subscriber' ? count.subscribe(() => record(count()))
					: observer === 'computed' ? derived.subscribe(() => record(derived() / 10))
					: effect(() => { const n = count(); if (n) record(n); });
				try {
					const update = () => { trigger(1); count(1); };
					if (mode === 'batch') batch(update);
					else { update(); await Promise.resolve(); }
					expect(count.peek).toBe(3);
					expect(values).toEqual([2]);
					await Promise.resolve();
					expect(values).toEqual([2, 3]);
				} finally { stop(); stopTrigger(); }
			});
		}
	}

	it('keeps follow-up writes in the next microtask independently of fan-out', async () => {
		const source = signal(0), target = signal(0);
		const events: string[] = [];
		const stops = [
			source.subscribe(() => { events.push('write'); target(source()); }),
			source.subscribe(() => events.push('observe')),
			target.subscribe(() => events.push('follow-up')),
		];
		try {
			source(1); source(2);
			await Promise.resolve();
			expect(events).toEqual(['write', 'observe']);
			await Promise.resolve();
			expect(events).toEqual(['write', 'observe', 'follow-up']);
		} finally { stops.forEach(stop => stop()); }
	});

	it('requests one flush for a synchronous burst, including a pending write settled by batch', async () => {
		const source = signal(0);
		const seen: number[] = [];
		const stop = effect(() => { seen.push(source()); });
		const queue = vi.spyOn(globalThis, 'queueMicrotask');
		try {
			for (let n = 1; n <= 100; n++) source(n);
			batch(() => source(101));
			source(102);
			expect(queue).toHaveBeenCalledTimes(1);
			expect(seen).toEqual([0, 101]);
			await Promise.resolve();
			expect(seen).toEqual([0, 101, 102]);
		} finally { queue.mockRestore(); stop(); }
	});

	it('cancels a deferred self-write on disposal without repeating cleanup', async () => {
		const start = signal(0), value = signal(0);
		const cleanups: number[] = [];
		const stopStart = start.subscribe(() => batch(() => value(2)));
		const stop = effect(() => {
			const n = value();
			if (n === 2) batch(() => value(3));
			return () => { cleanups.push(n); };
		});
		try {
			batch(() => { start(1); value(1); });
			stop();
			await Promise.resolve();
			expect(cleanups).toEqual([0, 2]);
		} finally { stopStart(); stop(); }
	});

	it('revalidates shared branches after a partial read, a branch switch and resubscription', async () => {
		const a = signal(1), b = signal(2), useA = signal(true);
		const choose = computed(() => useA() ? a() : b());
		let read: () => number = choose;
		for (let i = 0; i < 8; i++) {
			const previous = read;
			const left = computed(() => previous() + 1), right = computed(() => previous() - 1);
			read = computed(() => (left() + right()) / 2);
		}
		const seen: number[] = [];
		const watch = () => effect(() => { seen.push(read()); });
		const stop = watch();
		try {
			a(2);
			batch(() => {
				a(3); expect(choose.peek).toBe(3);
				useA(false); expect(read()).toBe(2);
				batch(() => b(4));
			});
			expect(seen).toEqual([1, 4]);
			a(7); await Promise.resolve();
			expect(seen).toEqual([1, 4]);
		} finally { stop(); }
		b(5);
		const resume = watch();
		try {
			batch(() => b(6));
			expect(seen).toEqual([1, 4, 5, 6]);
		} finally { resume(); }
	});
});
