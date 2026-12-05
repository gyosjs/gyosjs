# Server events and stock refresh

The fixture serves a dashboard and a stock editor from a local HTTP server. A save in the editor increments stock, emits a `stock-changed` event over SSE, and redirects the editor to its updated page. The dashboard tab uses the event to fetch server-rendered HTML through the published GyosJS 0.6.0 API.

```js
await Gyos.refresh({ target: '#stock', background: true, strictSource: true });
```

## Reproduce

Run the probe with built bundles and Playwright browser binaries installed.

```sh
npm run build
node scripts/probe-live-stock.mjs
```

`GYOS_BENCH_BROWSER` selects Chromium, Firefox, or WebKit using lowercase names. `GYOS_PROBE_RUNTIME` selects `standard` or `csp`. Point `GYOS_PROBE_DIST` at the extracted npm `package/dist` directory to use published bundles. The probe prints JSON lines with bundle identity, refresh outcomes, request counts, and stream lifecycle counts. Server gates control when the selected requests complete.

## Results

All six scenarios produced the same outcomes and request counts in Chrome 158, Firefox 141, and WebKit 26 with both published 0.6.0 bundles (36 runs). The CSP fixture allowed same-origin scripts and connections, with no dynamic evaluation, and recorded no policy violations. Counts exclude the initial GET after the stream opens. The server owns the latest stock value in every case.

| Scenario | Dashboard GETs | Result |
| --- | ---: | --- |
| One save while the dashboard is idle | 1 | Stock updates from 0 to 1. |
| Direct refresh while a partial Activity visit is pending | 0 | Refresh reports `aborted` and the dashboard remains at 0 while the server has 1. |
| Three saves while the partial Activity visit is pending | 1 | The scope keeps the pending update and reads the latest stock after the visit ends. |
| Two more saves during a held refresh | 2 total | The first GET returns its earlier HTML. One follow-up GET brings stock to 3. |
| Leave for Details with a pending update, then use Back | 0 on Details | The stream closes and the pending update is discarded. Back fetches the dashboard and opens one new stream. Further saves update the new scope. |
| One save while the stream is disconnected | 1 | The first refresh on reconnect reads current stock. No event replay is needed for this state. |

## Composition

Keep the subscription in a dashboard scope outside the swapped region. The [fixture client](../scripts/probe-live-stock.mjs) uses the scope lifetime to own the stream, timer, abort signal, and navigation-end subscription. Each event sets a dirty flag. An aborted refresh before commit leaves the flag set so the next navigation end can wake it up. A timer schedules the next attempt after the current router work. An event that arrives during a GET schedules one follow-up read. Unmount discards the dirty flag with the rest of that scope.

Refreshing on each stream open adds one GET on the first connection and each reconnect. It covers changes between SSR and subscription and changes made while the stream was disconnected. The fixture resyncs current state and does not measure event replay or production proxy behavior. Network, HTTP, and response-matching errors need a separate application policy. This recipe does not retry those errors in a loop.

**Decision.** Document this as a 0.6.0 integration. The observed cases use one page-owned stream, one dirty flag and the existing router. Revisit a core API when another SSR use case shows repeated lifecycle or coordination problems.
