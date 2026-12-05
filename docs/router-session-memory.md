# Router memory in a long Boost session

This benchmark follows 150 distinct URLs on an SSR inventory page with 80 rows. It then goes Back 20 times, visits one entry with Forward and returns to the branch point with Back. A fresh navigation from that point discards the 20-entry forward branch. The fixture checks that Chromium removed those entries, that the router rendered the expected page and that all navigations stayed in the same document.

The three modes use full-outlet navigation, full-outlet navigation with `g-snapshot`, and a static partial swap targeting the inventory section. The server returns complete HTML with `Cache-Control: no-store` in all modes. The inventory section is static so the router can retain it as a DOM fragment. Hover preload is idle and the harness records scroll entries at the default position.

## Results on 0.6.2

Measured with headless Chrome 158.0.8127.108 and Node 22.12.0 on Windows 11 with an Intel i5-10210U. The official standard auto bundle had SHA-256 `523a800c76357bf0b81f2c4bb874b55e6081493ef6f80b911adc04e756de1261`. Destination HTML was about 8.35 kB. Deltas are from the initial page after GC.

| Mode | JS heap delta after 150 (MiB) | Embedder heap delta after 150 (MiB) | Extra DOM nodes after 150 | Browser entries after 150 | GETs across 20 Back hops |
| --- | ---: | ---: | ---: | ---: | ---: |
| Full outlet | 0.62–1.37 | 0.58–0.85 | 2 | 49 | 20 |
| Full outlet with snapshot | 0.64 | 0.11–0.20 | 2 | 49 | 0 |
| Static partial | 0.85 | 24.34 | 266,100 | 49 | 0 |

Static partials added 88,700, 177,400 and 266,100 nodes at 50, 100 and 150 visits. The diagnostic build counted 100, 200 and 300 cached directional fragments at the same checkpoints. The forward and repeat Back hops each cost one GET in full-outlet mode and zero in the two cached modes.

Chromium exposed 49 entries through DevTools after 150 visits in every run. After branching it exposed 30, and the 20 discarded forward URLs were absent. The router still held the following data in both diagnostic runs.

| Mode | Scroll entries (discarded) | HTML snapshots (discarded) | Snapshot bytes (discarded) | Directional fragments (touching discarded entries) |
| --- | ---: | ---: | ---: | ---: |
| Full outlet | 150 (20) | 0 (0) | 0 (0) | 0 (0) |
| Full outlet with snapshot | 150 (20) | 151 (20) | 1,254,100 (167,120) | 0 (0) |
| Static partial | 150 (20) | 0 (0) | 0 (0) | 302 (40) |

The static partial case still held 24.30–24.40 MiB of extra embedder heap after branching. Ordinary full-outlet navigation retained scroll metadata and refetched HTML on Back. For an eviction experiment, the first target is the cached DOM for static partials. Track recent adjacent Back/Forward hits, scroll restoration and the server fallback when a fragment is absent. Include branch changes, repeated URLs and existing persisted-island tests before changing cache policy.

## Pruning fragments from the discarded forward branch

After a successful Gyos push, the candidate checks which previous forward entry keys disappeared from the browser's Navigation API. It removes cached fragments in both directions for the discarded entries it can identify. Browser entry keys distinguish two visits to the same URL. Browsers with no Navigation API continue to use the existing fragment cache. [Navigation API](https://developer.mozilla.org/en-US/docs/Web/API/Navigation_API)

The same 12-session benchmark was repeated on the same fixture. The published bundle showed 267,877 extra nodes and 24.37–24.43 MiB of extra embedder heap after the branch. The instrumented candidate showed 232,397 extra nodes and 21.17–21.19 MiB. That corresponds to 35,480 fewer retained nodes and about 3.2 MiB less embedder heap in this fixture. Both candidate runs kept 262 of the original 302 directional fragments, with zero tied to the discarded branch. Before the branch, both builds had 266,100 extra nodes at the 150-visit checkpoint.

The benchmark now also traverses the new branch after recording its heap. Partial mode restores the same page and the two scroll positions at 530 and 780 pixels with zero GETs in both directions. A browser regression covers reusing the discarded URL with updated server HTML, then traversing the remaining branch.

## Limiting cached static partials

The candidate retains the last 32 cached partial transitions, with one fragment per direction. Adding a pair over the limit evicts the earliest pair. The same limit applies on browsers without the Navigation API. The branch cleanup also removes the discarded pairs from this budget before recording the new transition.

After eviction, Gyos uses the existing HTML snapshot or GET path. It matches the historical region before applying the partial swap. If the region cannot be matched, Gyos lets the browser load the destination normally. A fetched region reflects server HTML at revisit time.

The 150-visit benchmark was repeated with 40 Back hops. The following measurements are from the published 0.6.2 bundle and the instrumented candidate, both after 150 sequential visits and before the first Back hop.

| Static partial metric | Published 0.6.2 | Candidate |
| --- | ---: | ---: |
| Extra DOM nodes after GC | 266,100 | 56,768 |
| Extra embedder heap after GC | 24.35–24.38 MiB | 5.31–5.74 MiB |
| GETs for the nearest 32 Back hops | 0 | 0 |
| GETs for the following 8 Back hops | 0 | 8 |

The candidate held 64 directional fragments at each checkpoint from 50 through 150 visits. Once the fixture branched 40 steps back, it dropped the 64 fragments on the discarded forward branch and recorded two for the new transition. Traversing that new transition restored the page and scroll in both directions with zero GETs. Use `GYOS_MEMORY_BACK=40` and `GYOS_MEMORY_EXPECT_FRAGMENT_PAIRS=32` with the reproduction command to repeat the comparison.

## Measurement

Each mode runs in two fresh browser contexts against the official `0.6.2` bundle. Two more runs per mode use a diagnostic build of the same source to count router map entries. The diagnostic code reads sizes and counts at checkpoints after the memory counters have been recorded. The harness disables view transitions, lets two animation frames pass and requests two garbage collections at each checkpoint.

The harness reads the JS heap, embedder heap and DOM-node counts through Chrome DevTools Protocol. Embedder heap and node counts describe retained browser-side objects in the renderer observed by DevTools. Snapshot bytes measure the stored HTML payload in UTF-8. The two-run ranges describe this fixture on this machine.

## Reproduce

From the `v0.6.2` source with the benchmark script and dev dependencies present, unpack the published browser bundle and run the benchmark.

```bash
mkdir -p test-results/router-memory
npm pack gyosjs@0.6.2 --pack-destination test-results/router-memory
tar -xf test-results/router-memory/gyosjs-0.6.2.tgz -C test-results/router-memory package/dist/gyos.auto.min.js
GYOS_MEMORY_BUNDLE=test-results/router-memory/package/dist/gyos.auto.min.js \
GYOS_MEMORY_OUTPUT=test-results/router-memory/0.6.2.json \
node scripts/benchmark-router-memory.mjs
```

The script uses installed Chrome on Windows and Playwright Chromium elsewhere. Install the latter with `npx playwright install chromium` or set `GYOS_BENCH_CHANNEL=chrome` to use installed Chrome. Set `GYOS_MEMORY_VISITS=6 GYOS_MEMORY_BACK=2 GYOS_MEMORY_ROUNDS=1` for a quick check.
