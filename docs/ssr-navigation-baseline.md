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

## Mount follow-up

The detailed probe splits the default cold inner swap's mount time into scope discovery, template traversal, structural directives, attributes, text, events and effect activation. On the first instrumented constrained run, median costs included 26.3 ms for text, 26.9 ms for effect activation, 24.4 ms for events and 22.6 ms for scope discovery. The inventory fixture has one scope, ordinary SSR text and directive-based controls.

The candidate moves the existing brace check before ancestor and scope lookup in `processTextNodes`. Text with an interpolation candidate still goes through the same scope, ignore and raw-text checks. The change targets the work spent visiting literal text and whitespace.

The table compares 10 interleaved rounds per profile and bundle with `--mount-detail`. Times are medians in milliseconds.

| Profile | Bundle | Text scan | Template parse | Mount |
| --- | --- | ---: | ---: | ---: |
| Desktop | 0.6.1 probe | 4.8 | 18.8 | 29.0 |
| Desktop | Candidate probe | 0.5 | 14.7 | 25.3 |
| Constrained | 0.6.1 probe | 30.8 | 105.9 | 129.9 |
| Constrained | Candidate probe | 4.7 | 89.0 | 141.1 |

Text scanning completed faster in every paired round. Total mount had mixed results across rounds, with a higher constrained median in the candidate probe.

The published bundle and an uninstrumented candidate were then run side by side in 20 interleaved rounds per scenario, with a fresh browser context per sample. Each timing cell gives median / p95 in milliseconds.

| Profile | Boost path | Interactive 0.6.1 | Interactive candidate | Two frames 0.6.1 | Two frames candidate | Candidate faster to interactive |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Constrained | Cold | 756.5 / 1303.6 | 692.9 / 1393.3 | 831.7 / 1450.9 | 772.1 / 1556.0 | 15 / 20 |
| Constrained | Warm | 518.5 / 1131.8 | 461.4 / 1023.9 | 572.8 / 1268.6 | 526.4 / 1189.8 | 12 / 20 |
| Desktop | Warm | 88.2 / 146.3 | 92.1 / 113.5 | 119.4 / 185.4 | 116.9 / 140.9 | 15 / 20 |

Constrained time-to-interactive medians improved by about 64 ms cold and 57 ms warm. Cold p95 increased by about 90 ms. Desktop warm had a slightly higher median and a lower p95. Use the paired run for comparisons, since absolute timings varied between runs. The steady result is the reduction in text-scan time on this fixture.

To repeat the comparison, use the extracted published bundle from the commands above and build the candidate with `npm run build`.

```bash
GYOS_BENCH_BASELINE_BUNDLE=test-results/ssr-0.6.1/package/dist/gyos.auto.min.js \
GYOS_BENCH_BUNDLE=dist/gyos.auto.min.js \
GYOS_BENCH_MODES=boost-cold,boost-warm GYOS_BENCH_PROFILE=constrained \
GYOS_BENCH_SAMPLES=20 GYOS_BENCH_OUTPUT=test-results/ssr-text-constrained-ab.json \
node scripts/benchmark-ssr-navigation.mjs
```

Use `GYOS_BENCH_PROFILE=desktop` and `GYOS_BENCH_MODES=boost-warm` for the desktop comparison. For the phase comparison, copy the updated probe script into `scripts/` in a separate `v0.6.1` checkout with dev dependencies. Run `node scripts/build-ssr-navigation-probe.mjs --mount-detail` from each checkout. Point the two bundle variables at the probe files and use `GYOS_BENCH_MODES=boost-cold` with 10 samples across both profiles.

## Keyed row order during morph

Two cold full-outlet morphs update the same stock cells. One keeps the 160 keyed rows in place. The other rotates rows 1–40 behind rows 41–160. Both use the same URL and HTML byte count within each round. Each sample checks the position, stock and original DOM identity of every row, then clicks the first row's reactive control.

Times below are median / p95 in milliseconds over 12 rounds per case using the detailed 0.6.1 probe. Case order alternates between rounds. Each sample issues one destination GET.

| Profile | Destination order | Morph alone | Click to interactive |
| --- | --- | ---: | ---: |
| Desktop | Stable | 23.0 / 34.0 | 144.2 / 181.2 |
| Desktop | Rotated | 41.4 / 60.1 | 163.3 / 197.8 |
| Constrained | Stable | 117.4 / 236.2 | 742.4 / 969.7 |
| Constrained | Rotated | 159.7 / 220.5 | 768.1 / 912.9 |

Rotation added 42.3 ms to the constrained morph median in this run. The stable case itself still cost 117.4 ms. The constrained p95 changed direction, and with 12 observations it represents the slowest sample.

A separate desktop run on the published 0.6.1 bundle counted direct row insertions on the original table body. Both stable samples recorded zero. Both rotated samples recorded 120, all reusing the original rows. The forward morph loop moves rows 41–160 ahead of row 1 and rescans the parent's children after each move. This rotation admits 40 moves by placing rows 1–40 at the end. A candidate can test fewer moves or cheaper bookkeeping against both orders. The measurements do not attribute the entire timing difference to DOM insertions.

Use the same detailed 0.6.1 probe described above to reproduce the phase timings.

```bash
GYOS_BENCH_BUNDLE=/path/to/0.6.1/gyos.ssr-probe.min.js \
GYOS_BENCH_MODES=boost-morph-stable,boost-morph-cold GYOS_BENCH_SAMPLES=12 \
GYOS_BENCH_OUTPUT=test-results/morph-order-phases.json node scripts/benchmark-ssr-navigation.mjs
```

For move counts, use the published bundle with the same modes and set `GYOS_BENCH_COUNT_MOVES=1`, `GYOS_BENCH_PROFILE=desktop` and `GYOS_BENCH_SAMPLES=2`. The sample field `rowInsertions` records the observer count.

### Minimal row placement

The candidate applies the same longest increasing subsequence calculation used by keyed `*for` when a `tbody` contains a permutation of uniquely keyed rows and the browser provides `Element.moveBefore()`. It keeps the longest ordered subsequence in place and moves the other rows before the recursive morph continues. Stable order skips the calculation. Changes to the row set, mixed siblings and persisted rows follow the regular morph path.

An interleaved A/B run compared minified standard builds before and after this change. Every sample checked row identity, order, stock and reactive click behavior. The move counts came from a separate observer run, with two samples per case and build. Times are median / p95 in milliseconds, with 12 samples per case and build.

| Desktop order | Baseline moves | Candidate moves | Baseline click to interactive | Candidate click to interactive |
| --- | ---: | ---: | ---: | ---: |
| Stable | 0 | 0 | 148.7 / 169.9 | 146.6 / 163.4 |
| Rotated | 120 | 40 | 176.8 / 218.8 | 146.5 / 172.5 |

On the constrained profile, the instrumented runs isolated the morph phase. Times are median / p95 in milliseconds, with ten samples per case and build.

| Constrained order | Baseline morph | Candidate morph |
| --- | ---: | ---: |
| Stable | 104.6 / 256.6 | 112.9 / 506.8 |
| Rotated | 202.5 / 386.0 | 110.1 / 171.2 |

The rotated morph median fell by 46% and the candidate was faster in all ten pairs. Stable-order timings split five to five, with a slower maximum in the candidate. With ten samples the reported p95 equals the maximum. Both stable cases performed zero row moves.

To repeat the comparison, build the regular bundle and the SSR probe from both checkouts. Set `GYOS_BENCH_BASELINE_BUNDLE` and `GYOS_BENCH_BUNDLE` to their respective output files and use the two morph modes above. Run the regular bundles with the desktop profile and the probes with the constrained profile. Write each result with `GYOS_BENCH_OUTPUT`. Enable `GYOS_BENCH_COUNT_MOVES=1` for the separate move-count run.
