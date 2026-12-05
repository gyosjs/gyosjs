# Back and Forward after a write

The fixture serves HTML over loopback and uses a normal form POST followed by a 303 redirect. Each run opens Products with stock **13**, saves **14** on Edit, then navigates Back through Edit to Products and Forward to Saved. The Products entry starts at scroll Y=640 and the Saved entry at Y=920. A fixed input is focused on departure. The fixture keeps that focus during the navigation click and uses `g-noscroll` on those clicks so it can measure scroll restoration separately.

## Results

Measured on Windows with core `353e0ff`. The runtime reports `0.5.7` and the fixture uses the standard auto bundle. Its SHA-256 is `63cfe700255ec5b30cdad0f094bd7dd16fd14fac07bbd60a37545b2b9a266b48`. These are loopback timings, measured from the Back call to the destination outlet and two animation frames. The small samples describe this fixture.

| Browser | Runs per mode | Native Back to Products | Boost with snapshot | Boost with fetch |
| --- | ---: | --- | --- | --- |
| Chrome 158.0.8127.108 | 5 | 13 units, 0 GET, 79 ms median | 13 units, 0 GET, 66 ms | 14 units, 1 GET, 81 ms |
| Firefox 141.0 | 3 | 13 units, 0 GET, 129 ms | 13 units, 0 GET, 47 ms | 14 units, 1 GET, 78 ms |
| WebKit 26.0 | 3 | 14 units, 1 GET, 62 ms | 13 units, 0 GET, 84 ms | 14 units, 1 GET, 105 ms |

- **Chrome cache control.** With BFCache disabled, the native `no-cache` variant still displayed 13 with zero Products requests. With BFCache disabled and `no-store` on the HTML, native displayed 14 with one GET in all five runs. The browser's history behavior also varied across engines.
- **Latency.** Adding 80 ms before each HTML GET in Chrome gave an 80 ms Back median with snapshots and 147 ms with fetching, over three runs per mode.
- **Forward and position.** Boost returned to Y=640 on Products and Y=920 on Saved in all runs. Snapshot restores issued zero HTML GETs on both landings. The fetch variant issued one GET at each landing. Native Chrome preserved the focused input on the runs whose `pageshow` reported BFCache. Both Boost variants restored scroll with focus on the body. Forward to Saved displayed 14 in every mode, and the full excursion sent exactly one POST.
- **Explicit refresh.** After Back restored 13 with a snapshot, `Gyos.refresh()` made one Products GET and showed 14 while keeping history length and scroll Y=640. This was consistent in all 14 snapshot runs.

The fixture uses full-outlet navigation. Partial fragment restore and focus on persisted elements need their own checks before a change to the history contract.

The [0.6.0 focus follow-up](./history-focus-findings.md) separates rebuilt fields, surviving partial controls and persisted islands. It records draft retention and selection alongside focus and GET counts.

## Reproduce

Build the core, then run the benchmark with the project’s Playwright browser binaries available. On Windows the Chromium run uses installed Chrome. The script starts its own loopback server and records incoming HTML requests.

```sh
npm run build
node scripts/benchmark-router-history.mjs test-results/history-chromium.json
```

`GYOS_BENCH_BROWSER` selects `chromium`, `firefox`, or `webkit`. `GYOS_BENCH_SAMPLES` defaults to five runs per mode. `GYOS_BENCH_HTML_DELAY` adds a delay in milliseconds before each HTML GET response. Use a separate output file per run.

## What determines freshness

In the router, `g-snapshot` on the live swap target controls whether the incoming successful HTML is saved. On a full-outlet history visit, the router checks its URL snapshot before fetching. The fixture uses `Cache-Control: no-cache` unless indicated otherwise. That header does not change Gyos’s snapshot selection. Successful writes clear earlier hover preloads. History snapshots and saved partial fragments have their own lookup paths. [Router source](../src/core/router/router.ts)

## Decision

Keep the current default for layouts using `g-snapshot`. For a full-outlet flow that requires a new request on Back/Forward, use outlets without `g-snapshot` throughout that flow. Use `Gyos.refresh()` when an explicit action should fetch the current URL without adding a history entry or moving the viewport.

If an application needs snapshot restoration for ordinary Back/Forward and fresh HTML specifically after a write, prototype an opt-in policy. Its acceptance criteria should cover redirect-after-POST, full and partial history restores, multiple entries at the same URL, and scroll during refetch. A single successful save must remain a single POST throughout history traversal. Rendering an old snapshot before revalidation could visibly flash stale state and mount the same UI twice. Use an explicit freshness policy if the flow requires fresh data on first display.
