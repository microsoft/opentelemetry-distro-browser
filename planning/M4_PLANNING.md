# Milestone M4 - Planning

Release `@microsoft/opentelemetry-browser` `1.0.0` as a generally available, supported SDK by
February 2027, and make it the recommended replacement for ApplicationInsights-JS.

GA does not wait for upstream. `@opentelemetry/browser-instrumentation`, `@opentelemetry/browser-sdk`
and the browser semantic conventions remain experimental or development stability. The Logs API
and SDK are now stable in the pinned API 1.10.0 / SDK 3.1.1 cohort. The
distribution owns its own stability contract: its public API, emitted telemetry and Azure Monitor
output stay stable across upstream upgrades, and upstream changes are absorbed inside the package.

Status: in progress, not GA-ready. Reviewed against `main` on 2026-12-08. The published baseline is
`0.1.0-beta.2`; the [changelog](../CHANGELOG.md) distinguishes it from unreleased implementation.
Implementation, publication and acceptance sign-off are separate states: neither merged code nor a
closed tracking item establishes production acceptance or approval of the `1.0.0` contract.

## GA exit criteria

| Area | GA requirement | Status |
| --- | --- | --- |
| Public API independent of upstream experimental types | Keep supported preset options distribution-owned, review every public entry point and explicitly approve or remove experimental upstream types before freezing `1.0.0` under semantic versioning. | Partial. The nine preset option interfaces are distribution-owned in unreleased source. `BrowserNativeInstrumentation` still exposes pinned experimental upstream classes in the root and instrumentation API reports. Record that compatibility boundary and the final API review; replacing preset options alone is not a full API freeze. |
| Stable telemetry contract | Document and version emitted event names, attributes and Azure Monitor envelope fields, and gate upgrades with instrumentation-to-envelope contract tests. Distribution-owned instrumentation uses the internal semantic-conventions map; upstream instrumentation output needs its own compatibility boundary. | Partial. The beta event catalogue, exporter mapping tests and browser ingestion tests exist. The versioned GA contract and comprehensive instrumentation-to-envelope upgrade gate remain. |
| Upstream dependency strategy | Extend the [dependency policy](../docs/dependency-policy.md) for GA: contract tests gate upgrades, a servicing branch receives security fixes, and an approved architecture decision defines when an upstream module is vendored or patched if upstream breaks or stalls. | Partial. Exact pins, cohort upgrades and distribution-owned preset options exist. Assign ownership and approve the servicing and upstream-contingency policy before GA. |
| M1 and M2 complete | Exact supported browser versions declared and tested, the server-rooted page trace, and registry dist-tag verification. | Partial. Server-rooted initial page traces are implemented in unreleased source. Exact minimum browser versions remain open. On 2026-12-08, npm has `beta: 0.1.0-beta.2`, `latest: 0.1.0-beta.1` and `alpha: 0.1.0-alpha.2`; channel repair/policy and release-time verification remain. |
| GA scope of M3 | Decide which remaining [M3](M3_PLANNING.md) capabilities block GA and which are deferred or excluded. | Decision required. Diagnostics, cookies, Click Analytics and debug tooling have implementation; full transport tuning, a general telemetry kill switch, offline persistence, frameworks and metrics do not. Decide the exception-collection default and remaining SDK Stats coverage. Do not equate complete ApplicationInsights-JS parity with the core GA scope. |
| Security, privacy and compliance | Threat model and security review; privacy review of collected fields, identifiers and browser storage; naming and export approvals. | Acceptance remains open. Cookie registration is recorded separately, but does not establish completion of all reviews. The review must cover cookie-first persistence, independent Web Storage/cookie controls, deferred writes, optional enrichment, diagnostics and remote configuration. |
| CDN file names and version aliases | Finalize CDN names and update policy before `1.0.0`. IIFE uses `<module>.<version>.min.js`; UMD uses `<module>.<version>.umd.min.js`. Preserve existing URLs. Decide whether to add minor aliases and make the snippet auto-update with automatic integrity resolution (see [M3](M3_PLANNING.md)). | Partial. Major aliases, 30-minute caching and explicit public promotion are implemented for the next/public destinations, but beta.2 aliases still require activation and verification. The default snippet selects an immutable full version under `next/otel/`; it does not resolve alias manifests automatically. See [packaging](../docs/packaging.md#major-version-aliases-and-promotion). |
| Release | Publish `1.0.0` through the release pipeline to npm `latest`, and verify immutable files in both public `scripts/otel/` and default-loader `next/otel/` CDN destinations, with SBOM and integrity metadata. Follow [publication and activation guidance](../docs/packaging.md#cdn-and-loader-snippet). Document versioning, deprecation, rollback and servicing. | Pending. Beta publication and CDN tooling exist; `1.0.0` publication and its policy/sign-off evidence do not. Release automation changes do not prove live tags or CDN promotion. |
| Performance and reliability | Publish performance results, run long-session soak tests for memory, listener and timer leaks, and approve `1.0.0` size budgets. | Partial. Performance tooling and blocking minified/gzip/Brotli budgets exist. Published results, long-session acceptance and GA budget approval remain. |
| Production validation | At least one first-party application in production, at scale, with its integration signed off. | Pending. Record application/version, browser coverage, production observations, defects and integration-owner acceptance. Ingestion acceptance alone is not production sign-off. |
| Portal experiences | Verify Users, Sessions, Funnels, Failures, Performance, end-to-end transactions, transaction search and browser timings. | Pending. Attach experience-level evidence and track each missing field or broken experience; successful ingestion alone is insufficient. |
| Documentation and support | Microsoft Learn documentation, configuration reference, troubleshooting guide, support routing and issue triage. | Partial. Repository configuration, event, migration and generated API references exist. Learn publication, troubleshooting, GA support commitments and triage ownership remain. |

## Decisions and execution order

1. Agree the GA scope, including exception defaults, remaining M3 capabilities and whether a separate
   ApplicationInsights-JS compatibility shim is a GA prerequisite. Core `track*` APIs remain excluded.
   Shim delivery, coexistence validation and legacy SDK deprecation are different outcomes; no
   deprecation date or shim compatibility commitment is established by this plan.
2. Freeze the public API and emitted telemetry contract against a release candidate. Give the
   upstream-contingency and servicing policy an owner and approval record.
3. Validate that candidate in a production application, the portal experiences, coexistence/data
   comparisons and long sessions. Complete security/privacy reviews and customer/support guidance
   in parallel; link evidence rather than treating implementation status as acceptance.
4. Publish only after the agreed gates are signed off, then verify npm tags, both immutable CDN
   destinations and any explicitly activated aliases. Keep a documented rollback path.

The GA scope decision, exception default and upstream-contingency policy need explicit tracking.
Existing implementation tasks must distinguish delivered scope from deferred or intentionally
excluded behavior; for example, the default Azure Monitor pipeline does not expose full transport
tuning, and built-in legacy correlation remains excluded.

## Migration from ApplicationInsights-JS

GA requires validated migration paths, with exclusions and data differences documented before
cutover. ApplicationInsights-JS 3.4.5 is the planning reference. Applications move to OpenTelemetry
APIs and W3C-compatible backends. Core `track*` APIs and built-in legacy correlation are out of
scope; a separately scoped shim requires the decision above. The
[migration guide](../APPINSIGHTS_MIGRATION.md) separates exclusions from current gaps.

| Item | M4 outcome | Status |
| --- | --- | --- |
| Configuration mapping | Document the distribution option, or the OpenTelemetry way to get the same result, for the ApplicationInsights-JS settings most customers use. This is not a one-to-one mapping of every option: start small and add settings only when customers need them. | Partial. The guide and configuration reference cover common differences and exclusions. Complete and validate the customer-driven mapping, including unsupported settings. |
| API migration guide | Show OpenTelemetry replacements for supported `track*` use cases, identity, lifecycle and plugin APIs. General metrics export and manual `startTrackPage` / `stopTrackPage` equivalents are unavailable. | Partial. Initial mappings are documented. End-to-end migration validation remains. |
| User and session continuity | Reuse valid existing `ai_user` and unexpired `ai_session` cookies within the configured domain/path and lifetime policy. | Implemented. Default cookie continuity exists; Application Insights suffix-style custom naming is implemented in unreleased source. No AI-JS localStorage backup import or delayed-consent continuity is promised. Validate the application's actual names and consent timing before cutover. |
| Coexistence on one page | Run alongside ApplicationInsights-JS 2.x and 3.x, loaded through the snippet or npm, without duplicate `fetch` and XHR collection, double `traceparent` injection, duplicate page views or broken correlation. | Not started |
| Snippet conversion | Convert an ApplicationInsights-JS snippet configuration to the distribution loader's JSON settings. | Not started |
| Side-by-side data comparison | Send both SDKs from one application to one resource, compare `pageViews`, `dependencies`, `exceptions`, `customEvents` and `browserTimings` field by field, and publish the known differences. | Not started |
| Frameworks and Click Analytics | Validate migration paths for React, Angular and Click Analytics, documenting output differences rather than assuming legacy field-for-field parity. | Partial. npm Click Analytics and its differences are documented; framework integration and end-to-end migration acceptance remain. React work is proposed, not merged. |
| Migration documentation | A migration guide on Microsoft Learn and an approved support statement for ApplicationInsights-JS. | Partial. A repository migration guide exists. Learn publication, validated examples and the support/deprecation statement remain. |
