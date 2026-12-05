# SSR navigation baseline on GyosJS 0.6.1

## Published bundle results

The run recorded 300 samples in headless Chrome 158.0.8127.108 with Node 22.12.0 on Windows 11 and an Intel i5-10210U. The standard minified auto bundle had SHA-256 `1c48b61206ce685c43e9ea54985612efc4f5710aee2dc74142a9366105b004a4`. Every sample reported runtime version `0.6.1`, and destination HTML was about 31 KB. [GyosJS v0.6.1](https://github.com/gyosjs/gyosjs/releases/tag/v0.6.1)

Each timing cell gives median / p95 in milliseconds across 25 samples. GET counts are for the destination HTML at the origin server. The long task column counts samples with at least one long task during the measured interval.

| Profile | Navigation | Interactive | Two frames | HTML wait | GETs before / after activation | Samples with long tasks |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Desktop | Native cold | 132.1 / 158.3 | 146.7 / 172.5 | 63.9 / 73.8 | 0 / 1 | 1 / 25 |
| Desktop | Native warm | 52.4 / 82.8 | 73.7 / 101.4 | 8.6 / 15.0 | 1 / 0 | 0 / 25 |
| Desktop | Boost cold | 142.8 / 161.9 | 172.0 / 194.0 | 60.7 / 68.3 | 0 / 1 | 20 / 25 |
| Desktop | Boost warm | 90.6 / 131.0 | 119.6 / 164.6 | 7.0 / 10.7 | 1 / 0 | 15 / 25 |
| Desktop | Boost hover | 94.0 / 118.8 | 119.8 / 149.7 | 0.0 / 0.0 | 1 / 0 | 17 / 25 |
| Desktop | Boost cold morph | 169.5 / 207.7 | 198.6 / 229.9 | 59.4 / 68.3 | 0 / 1 | 25 / 25 |
| Constrained | Native cold | 529.8 / 643.5 | 592.2 / 839.5 | 283.9 / 298.7 | 0 / 1 | 25 / 25 |
| Constrained | Native warm | 310.8 / 476.7 | 435.8 / 633.4 | 10.5 / 20.1 | 1 / 0 | 25 / 25 |
| Constrained | Boost cold | 638.6 / 854.1 | 699.6 / 919.1 | 302.4 / 331.5 | 0 / 1 | 25 / 25 |
| Constrained | Boost warm | 371.9 / 507.7 | 432.7 / 569.2 | 29.3 / 63.3 | 1 / 0 | 25 / 25 |
| Constrained | Boost hover | 364.1 / 642.0 | 413.2 / 703.8 | 0.0 / 0.0 | 1 / 0 | 25 / 25 |
| Constrained | Boost cold morph | 791.0 / 960.2 | 845.3 / 1050.9 | 305.2 / 327.3 | 0 / 1 | 25 / 25 |

A completed hover preload moves the HTML GET ahead of activation. On the constrained profile, Boost's median time to interactive drops by 274.5 ms, or 43%, compared with a cold Boost click. The measured median from starting the hover action until the response finished was 451 ms. A user who clicks while that response is still in flight can encounter additional wait.

Native has a lower median time to interactive for both same-cache comparisons in both profiles. The largest constrained gap is 108.8 ms for cold navigation. Even with HTML already available on hover, the constrained Boost path takes a median of 364.1 ms to become interactive. Its median combined duration of overlapping long tasks is 253 ms.

## Phase timings

The probe was built from release commit `b85919d`. Each cell gives median / p95 in milliseconds across 12 samples. Import and morph are measured within the DOM swap, so their times are already included in that column.

| Profile | Swap mode | Parse HTML | Cleanup | DOM swap | Import | Morph | Mount |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Desktop | Inner | 2.8 / 3.9 | 5.0 / 7.3 | 4.4 / 11.8 | 1.0 / 4.4 | — | 28.1 / 49.7 |
| Desktop | Morph | 2.1 / 4.4 | 5.0 / 10.5 | 37.4 / 76.8 | 1.0 / 1.8 | 36.2 / 75.2 | 19.8 / 50.7 |
| Constrained | Inner | 11.1 / 15.1 | 17.0 / 44.0 | 10.1 / 27.0 | 2.7 / 13.1 | — | 113.0 / 209.8 |
| Constrained | Morph | 12.9 / 23.0 | 25.3 / 56.5 | 209.5 / 384.3 | 4.1 / 9.9 | 205.2 / 377.8 | 127.0 / 185.8 |

Mount is the largest measured client phase in the default inner swap. The constrained morph case spends a median of 205.2 ms in the morph walk for this row reorder. These intervals leave time for other work, including transition scheduling, resource reconciliation, history work, scroll and rendering. The next experiment should break down `mountTree` and `processParse` on the default path, then test a targeted improvement against this baseline. Keyed morph deserves a separate experiment with the same table and with stable row order so its result reflects the cost of moving rows.

## Workload and method

- The localhost Node fixture renders a complete inventory page for each origin GET. Both pages contain a 160-row server-rendered table, keyed rows, per-row reactive controls, and the same stylesheet and GyosJS bundle. The destination rotates one quarter of the row sequence and updates stock quantities. A sample checks the destination URL, title, row order, reactive output and button state.
- Native cases load GyosJS for local reactivity and leave link interception off. Boost cases use a full outlet swap. The morph case changes the swap mode on the same link and response. Chromium still schedules its view transition with the fixture stylesheet setting the group animation duration to zero.
- Every sample starts in a fresh browser context. Cold means the destination has never been requested in that context. Warm means one prior visit seeds the browser HTTP cache before loading the start page. Hover means a real pointer hover triggers `g-preload` and the response finishes before activation. Every sample activates the link with Enter. The harness asserts the server's destination GET count around activation. The start page uses `no-store` and the destination has a private five-minute cache lifetime.
- Timing starts at the captured click event. Interactive ends after Gyos mounts the page, using `DOMContentLoaded` after auto-init for native and `onAfterNavigate` for Boost. The frame measurement waits two animation frames as a rendering proxy. HTML wait is the portion of delivery from click until Resource/Navigation Timing's `responseEnd`, so hover can pay that time before click. Long tasks are Chromium Long Tasks API entries overlapping click through the frame measurement in the destination document.
- Each profile discards its first round, rotates the mode order between rounds and reports nearest-rank median and p95. Server-side delay is 45 ms for each destination GET. The constrained profile uses 4× CPU throttling and adds 100 ms of simulated network latency at 200,000 B/s down and 93,750 B/s up. HTTP is local and the fixture serves uncompressed HTML.
- The latency run uses the published standard minified auto bundle. A second run uses the same Rollup entry and minifier with local timing marks. The marks measure parse, outgoing cleanup, DOM swap and mount and expose import and morph as parts of swap. Swap ends at the commit callback and excludes subsequent head and script work. The profiling bundle lives under `test-results/`.

## Reproduce

Run from the core repository root with Node and the project's dev dependencies. The script uses installed Chrome on Windows and Playwright Chromium elsewhere. Install the bundled browser with `npx playwright install chromium`, or set `GYOS_BENCH_CHANNEL=chrome` to use installed Chrome on other platforms.

```bash
mkdir -p test-results/ssr-0.6.1
npm pack gyosjs@0.6.1 --pack-destination test-results/ssr-0.6.1
tar -xf test-results/ssr-0.6.1/gyosjs-0.6.1.tgz -C test-results/ssr-0.6.1 package/dist/gyos.auto.min.js
GYOS_BENCH_BUNDLE=test-results/ssr-0.6.1/package/dist/gyos.auto.min.js \
GYOS_BENCH_OUTPUT=test-results/ssr-navigation-0.6.1.json \
node scripts/benchmark-ssr-navigation.mjs

node scripts/build-ssr-navigation-probe.mjs
GYOS_BENCH_BUNDLE=test-results/gyos.ssr-probe.min.js \
GYOS_BENCH_MODES=boost-cold,boost-morph-cold \
GYOS_BENCH_SAMPLES=12 \
GYOS_BENCH_OUTPUT=test-results/ssr-navigation-0.6.1-phases.json \
node scripts/benchmark-ssr-navigation.mjs
```

Repeat a candidate run with `GYOS_BENCH_BUNDLE` set to its locally built bundle. Keep profiles, fixture and hardware fixed for comparisons. For a faster local check, set `GYOS_BENCH_SAMPLES=1` and `GYOS_BENCH_PROFILE=desktop`. The benchmark JSON includes individual samples, runtime and browser versions, and the bundle SHA-256.
