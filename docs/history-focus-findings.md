# Focus and form fields on Back and Forward

This probe extends the stocktake benchmark. It records focus, selection, input value, node identity, scroll, history length, server reads and POST count. The fixture sets two distinct unsent values and selection ranges in the inspection fields on Products and Saved. It then traverses Back through Edit to Products and Forward to Saved. The stocktake form sends a separate POST.

## Reproduce

Use Node 22 with the Playwright browsers installed. Set `GYOS_BENCH_FOCUS=1` to run the additional focus cases. The existing benchmark modes remain available when the variable is omitted.

```sh
npm run build
GYOS_BENCH_FOCUS=1 GYOS_BENCH_SAMPLES=2 node scripts/benchmark-router-history.mjs test-results/history-focus.json
```

`GYOS_BENCH_BROWSER` accepts `chromium`, `firefox`, or `webkit`. Set `GYOS_PROBE_RUNTIME=csp` for the CSP bundle or point `GYOS_PROBE_DIST` at the extracted npm `package/dist` directory. The fixture uses an external stylesheet for both builds and reports policy violations during the checked history visits. The output distinguishes `pageshow.persisted` from zero GETs. A browser can reuse an HTTP response and still rebuild the document.

`sameAsOriginal` compares the control with the reference saved on the destination page before leaving. `sameAsDeparture` compares with the control live immediately before the most recent history hop. Two different pages can have an input with the same ID. Partial morph may keep the currently live control across a hop while the destination's original control is already gone.

## What the cases test

| Case | What it distinguishes |
| --- | --- |
| Native navigation and Chromium controls with BFCache disabled | Browser-restored form state, document identity and actual requests. The added `no-store` control forces a request in the measured Chromium runs. |
| Boost full outlet with snapshot or fetch | Scope and fields are rebuilt from HTML. HTML freshness and live form state are separate observations. |
| Full outlet with `g-persist` | The same input can keep value and selection even if focus is lost while its island is moved. |
| Partial reactive target | The compatible input inside the target survives the history morph in the measured layout. A second case keeps the input outside the target. The fixture checks that the restored panel still responds to its Gyos event binding. |
| App-owned draft and focus | The app restores field values from session storage and focuses a separate action using `onAfterNavigate`. The case checks both the restored draft and the deliberate focus. |
| Field removed from the server response | The probe reports the field as absent on Back. This is a separate case from rebuilding a similarly identified field. |

## Results on 0.6.0

There were 104 measured excursions using Chrome 158, Firefox 141 and WebKit 26, with two runs per case and both published 0.6.0 bundles. For the two measured landings, focus, node identity, value, selection, history length and GET counts agreed across rounds and bundles within each engine.

The measured Products Back and Saved Forward visits returned to Y=640 and Y=920. Each excursion sent exactly one POST. The Boost visits kept the history length unchanged during Back/Forward. The table reports HTML GETs for each of those two landings. Scope assertions and CSP checks passed with the published bundles.

| Case | Focus on landing | Draft and selection | GETs per landing |
| --- | --- | --- | ---: |
| Native Chromium with BFCache | Inspection input | Original document and field, including each route's distinct draft and selection | 0 |
| Native without BFCache | Body | Rebuilt field with the route's draft restored by the browser. Selection was collapsed, with engine-dependent caret position | 0 or 1 |
| Boost full outlet, snapshot | Body | Rebuilt blank input, default caret. Products showed 13 units from the snapshot | 0 |
| Boost full outlet, fetch | Body | Rebuilt blank input, default caret. Products showed the server's 14 units | 1 |
| Boost full outlet, persist | Body | Same live node, latest shared draft and selection retained | 1 |
| Boost partial reactive, inside or outside target | Inspection input | Same live node as at departure, with the latest shared draft and selection | 1 |
| Boost app-owned | Page action | Rebuilt input with its route's draft restored by app code | 1 |
| Boost removed input on Products | Body | Inspection field absent on Back to Products | 1 |

In native Firefox, neither second visit reported BFCache and no GET was observed at these landings. Native WebKit fetched the HTML and also reported no BFCache. The no-store Chromium control fetched the HTML and still recovered the value. The Edit entry scroll was not controlled as a fixed measurement anchor. Timing data is recorded for reproduction and was not used to claim a speed change.

## Scope of any follow-up

Prototype restoration for the **same live focused control in a `g-persist` island**. Capture focus before parking the node and consider restoring only after the live swap and scope cleanup have settled. Restore focus with `preventScroll` if the control returns in the committed target and focus has fallen back to the document. Preserve a destination focus choice made by the app. In a focused regression, cover preserved and missing targets, a destination widget that claims focus, and abort after commit. Verify selection, scroll and existing persisted media behavior.

The relevant path is `detachPersist` and `mergePersistIntoLive` in [persist.ts](../src/core/router/persist.ts), coordinated with commit and finalization in [router.ts](../src/core/router/router.ts). The existing [keyed placement guard](../src/template/structurals/keyed-placement.ts) is precedent for restoring focus to an owned node only after focus has fallen back to the document.

Defer automatic restoration for newly created controls and per-entry form values. An ID can identify distinct controls across routes. Browser behavior for reconstructed native documents varies. App-owned drafts should keep their own storage policy. The experiment uses history traversal through Playwright and two fixed scroll anchors, so it does not establish the default focus order for every keyboard workflow.
