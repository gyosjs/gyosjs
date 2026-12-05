# Refreshing server-rendered regions

This probe uses two regions on a Gyos Boost dashboard, one for available stock and one for open orders. A separate Details link drives full navigation. Playwright serves deterministic server-rendered HTML and holds selected responses so the request order can be reproduced without network timing assumptions.

## Reproduce

Build the core and run the probe from the repository root with the project’s Playwright browser binaries available.

```sh
npm run build
node scripts/probe-region-refresh.mjs test-results/regions-chromium-standard.json
```

`GYOS_BENCH_BROWSER` selects `chromium`, `firefox`, or `webkit`. `GYOS_PROBE_RUNTIME` selects `standard` or `csp`. The default uses installed Chrome on Windows, with the standard bundle. JSON output records requests, hook outcomes, committed HTML, title, and history changes. The commit-phase test dispatches a click from the document while a partial script remains pending, so pointer handling during the visual transition is outside that test.

## Observations

Measured on core `a9e85ae`. All nine scenarios returned the same outcomes and request counts in Chrome 158.0.8127.108, Firefox 141.0, and WebKit 26.0 with both standard and CSP bundles (54 observations). Each dashboard starts at stock 10 and orders 20. The updated response includes stock 11 and orders 21.

| Scenario | Requests and outcome |
| --- | --- |
| Await each sibling refresh | Two dashboard GETs. Both regions update to 11 and 21. The page title and history entry stay in place. |
| Refresh the common wrapper | One dashboard GET. Both regions update to 11 and 21. The page title and history entry stay in place. |
| Start the second sibling refresh while the first GET waits | Two dashboard GETs. Stock refresh reports `aborted` with `committed: false`. Only orders updates. |
| Click Details while the stock GET waits | Stock refresh aborts. Details commits and adds one history entry. |
| Start refresh while the Details GET waits | Details reports `aborted` with `committed: false`. The browser stays on Dashboard while stock updates. |
| Skip background refresh while a link visit is pending | Only the Details GET starts. Details commits and adds one history entry. The fixture tracks the active link's signal through navigation hooks. |
| Click while a partial commit waits on a script | Details sends its GET after the partial commit finishes. Both commits succeed in order. |
| Refresh with bare fragment HTML | The stock region accepts the fragment and retains the dashboard title and URL. |
| Refresh with a full Sign in page lacking `#stock` | The sign-in form appears inside `#stock`, and the refresh reports `success` with `committed: true`. The title, URL, and adjacent orders region still belong to Dashboard. |

`refresh()` uses the shared router transaction. A newer request can cancel an older one before commit, regardless of target. During commit it waits for the current transaction. Separately, the explicit selector verifies the live target. Incoming markup follows ID matching, then falls back to an outlet or the response body. The fallback supports intentional fragments and explains why a full response with no matching ID can populate a region. [Router implementation](../src/core/router/router.ts)

## Decisions

**Adopt the existing API for related regions.** Give the common container a stable ID and call `Gyos.refresh({ target: '#regions' })`. Use sequential refreshes for separate targets when each response must commit. Committing two independent updates with one wrapper recreates its descendants, so keep widgets that need to retain state outside that wrapper or give them a matching `g-persist` placeholder.

**Prototype background priority and strict response matching as separate core changes.** A background refresh must never cancel a pending user navigation, must be discardable on route exit, and should avoid unnecessary network work when the foreground is busy. The smallest prototype can start with a single queued or skipped background refresh. A strict source-match prototype should reject a full response without the requested region before cleanup. An intentional bare fragment must remain possible for existing callers. Measure the effect on scripts, POST redirects, and lifecycle before changing defaults.

**Defer concurrent regional commits and built-in Live.** The grouped refresh and a small caller-side guard already handle the related-region case measured here. A separate SSE or WebSocket transport is unnecessary for testing the refresh contract. The fixture models an externally triggered call to `refresh()` directly.

## Background refresh prototype

The prototype is based on core `f89b19f` (0.5.8). It exercises an opt-in on the existing refresh call:

```js
const result = await Gyos.refresh({ target: '#stock', background: true });
```

The normal refresh retains the shared router behavior measured above. With the opt-in, a busy router returns `outcome: 'aborted'` and `committed: false` to the caller before fetching or running navigation hooks. The same outcome covers a fetch cancelled by a newer visit. The opt-in keeps failures local and skips the progress bar and view transition. A request that has already started swapping the DOM finishes its normal commit and cleanup before a waiting link visit starts.

| Opt-in scenario | Measured result |
| --- | --- |
| Refresh the grouped regions while idle | One GET updates both regions. The dashboard title, path, and history length are preserved. |
| Start a second background refresh while stock waits | One GET updates stock. The orders refresh resolves as aborted. |
| Start a background refresh while Details waits | One GET for Details. The refresh resolves as aborted and Details adds one history entry. |
| Click Details while the background GET waits | The background GET is cancelled before the swap. Details commits. |
| Start a background refresh while a form POST waits | One POST commits the saved page. The refresh resolves as aborted. |
| Click Details while the background commit waits for a script | A real pointer click reaches the link. Details waits for the DOM commit. A refresh requested from the end hook also yields to the waiting link. |

Chrome 158, Firefox 141, and WebKit 26 produced the same outcomes with standard and CSP bundles. The probe reran the nine original cases and asserted the six opt-in cases above for each combination (90 observations). It measured request order, outcomes, and DOM state. Unit tests also exercise HTTP, network and non-HTML responses, checking that the visible region stays in place and the returned context records the failure.

**Recommendation.** Keep the priority behavior opt-in and review it independently of source matching. A response can still render unexpected HTML when the chosen region is missing, as in the sign-in case above. A future strict source-match contract needs its own fixture for both full documents and intentionally bare fragments.

## Source matching prototype

This second opt-in applies to an explicit live target on `refresh()`. It can be used independently of background priority.

```js
const result = await Gyos.refresh({
  target: '#stock',
  strictSource: true,
  background: true
});
```

A full document is identified by the router's existing leading HTML doctype or opening `<html>` marker. The response can use the same CSS selector to identify the source, including a data attribute when the region lacks an ID. A complete response with no matching element returns `invalid-response` before swap hooks, scope cleanup, or snapshot writes. The returned context retains the HTTP status and final response URL.

| Response fixture | Result with source matching enabled |
| --- | --- |
| Full dashboard with the matching wrapper | Both regions update using one GET. |
| Bare `<p>Stock 11</p>` fragment | Stock updates while the dashboard title, URL, and orders stay in place. |
| Full Sign in page missing `#stock` | HTTP 200 with `invalid-response`, `committed: false`, and `fallback: false`. The existing stock stays mounted. The result is the same with background priority enabled. |
| Bare Sign in markup without the document markers | The response is treated as a fragment and renders in the target. This shape is also valid for normal fragment endpoints. |

All 20 probe cases had identical outcomes across Chromium, Firefox, and WebKit with both standard and CSP bundles (120 observations).

The unit regression models a redirected `Response` with a final sign-in URL and checks that rejection preserves the existing live child and previously saved snapshot. A separate Chromium smoke test followed an HTTP 302 to Sign in on a loopback server. It received the final URL in the result and kept the original dashboard title, URL, history length, and stock node. A server that sends sign-in markup as a bare fragment would need to distinguish it in its response contract if clients must reject that shape.

**Recommendation.** Keep `background` and `strictSource` as separate opt-ins so an app can select scheduling, source matching, or both. Retain the existing fallback for callers that intentionally consume fragments or alternate layouts.
