# OpenTelemetry Browser Distribution Implementation Plan

**Status:** Active
**Approach:** Greenfield browser distribution built on upstream OpenTelemetry APIs
**Release baseline:** `@microsoft/opentelemetry-browser@0.1.0-beta.2`; see [release notes](../CHANGELOG.md)
**Prior evidence:** Multi-instance browser PoC in [`../poc/`](../poc/)
**Historical upstream alignment:** 2026-09-10 against
[`open-telemetry/opentelemetry-browser`](https://github.com/open-telemetry/opentelemetry-browser)
`main` @ `c0df3d6`; not a verification of today's upstream revision
**Implementation review:** 2026-12-08 against this repository's `main`

This document holds the *why*. Everything else has its own document.

The published baseline and current source are different: API 1.10.0, SDK 3.1.1, browser SDK 0.9.1
and browser instrumentations 0.12.1 are pinned on `main`, alongside additions listed under
[Unreleased](../CHANGELOG.md#unreleased). The [dependency policy](../docs/dependency-policy.md)
records the current compatibility boundary. Do not infer publication or GA acceptance from merged
implementation; [M4](M4_PLANNING.md) separates remaining decisions, validation and release gates.

| Document | What it covers |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Global bridge, instance model, routing provider, instrumentation bridge, context, export, package layout, public API |
| [`REQUIREMENTS.md`](REQUIREMENTS.md) | The requirement set: lifecycle, correctness, configuration, performance, packaging, security, diagnostics, testing |
| [`M0_PLANNING.md`](M0_PLANNING.md) | The shipped alpha and beta: what landed and the M0 decisions |
| [`M1_PLANNING.md`](M1_PLANNING.md) | Customer-visible browser telemetry, reliability, privacy, multi-instance isolation and browser support |
| [`M2_PLANNING.md`](M2_PLANNING.md) | Supported browser bundle, CDN publishing and initialization snippet |
| [`M3_PLANNING.md`](M3_PLANNING.md) | Advanced configuration, optional integrations, loader and delivery parity, and remaining Application Insights JavaScript feature gaps |
| [`M4_PLANNING.md`](M4_PLANNING.md) | General availability of `1.0.0` by February 2027 and migration from ApplicationInsights-JS |
| [`../APPINSIGHTS_MIGRATION.md`](../APPINSIGHTS_MIGRATION.md) | ApplicationInsights-JS migration paths, intentional exclusions and current gaps |
| [`../docs/packaging.md`](../docs/packaging.md) | Production artifacts, size budgets and measurement commands |
| [`../poc/SIZE_REPORT.md`](../poc/SIZE_REPORT.md) | Historical PoC bundle size measurements, not production distribution sizes |

## 1. Goal

A vendor-neutral OpenTelemetry distribution for browser applications, built on
upstream `@opentelemetry/api` and SDK contracts, solving the browser-specific
problems: composition, multi-instance isolation, instrumentation ownership,
lifecycle, performance and packaging.

Azure Monitor, OTLP and other destinations are exporters on the standard pipeline,
with Azure Monitor first-class.

Applications keep using normal OpenTelemetry APIs. Upstream instrumentations,
processors, exporters, samplers and propagators connect directly where the
contracts permit, and through narrow adapters only where a browser or
multi-instance boundary requires one.

## 2. Product Principles

| Principle | Decision |
|---|---|
| Upstream API first | `@opentelemetry/api` is the canonical API. No parallel tracing API, no duplicated OTel interfaces. |
| Signal choice follows upstream | Browser occurrences are **log records carrying a top-level `eventName`**. Spans are reserved for operations with real duration and backend correlation, primarily fetch/XHR. |
| Logs are a phase-1 signal | The Logs API and a routed `LoggerProvider` are core architecture, not a deferred signal. |
| No client-side aggregation | Emit high-fidelity events; let the backend derive metrics. No browser Metrics SDK ahead of an upstream decision. |
| Vendor neutral | Core packages carry no backend schema, connection strings or destination assumptions. |
| Multi-instance, one global router | One global routing provider routes acquisition to isolated instance providers; a tracer or logger stays bound to the instance chosen at `getTracer()` / `getLogger()` time. |
| Standard extensions, narrow bridges | Adapters only for lifecycle, routing, shared browser patches, or incompatible third-party contracts. |
| Explicit ownership, no silent fallback | Every patch, listener, processor and provider has an owner and a cleanup path. Routing, duplicate-global and lifecycle failures are diagnosed clearly. |
| Greenfield | Build on upstream packages and on the lessons of `ApplicationInsights-JS`, not on an SDK architecture designed for different constraints. |

## 3. PoC Findings

The multi-instance PoC is the evidence base. Full assertion list in
[`poc/README.md`](../poc/README.md).

**Settled.** One provider per signal can be registered with the
then-separate `@opentelemetry/api` and `@opentelemetry/api-logs` packages and route to multiple logical
SDK instances. Instance selection happens during `getTracer()` / `getLogger()`
via an upstream `Context` value, and the returned tracer or logger keeps that
instance permanently - including when two consumers share a scope and when
upstream instrumentations are initialized inside an instance boundary.
Parent-child survives `await` with an explicit `Context`. Per-instance
`forceFlush()` and idempotent `shutdown()` work, with telemetry-after-shutdown
rejected with a diagnostic rather than silently dropped. W3C Trace Context and
Baggage round-trip across an instance boundary, and a pre-existing global OTel
SDK is detected, not overwritten.

**Original constraint, addressed in M1.** Independently wrapping a browser global
couples instances. Production registration now shares the method patch and fans out to
instance-owned subscribers for the pinned upstream modules. In
`@opentelemetry/browser-instrumentation` the shared-patch modules are
`navigation`, `console`, `fetch` and `xhr`; the rest attach isolated listeners or
observers and route cleanly.

**The PoC did not cover.** Automatic async context propagation; production export
over a real transport; duplicate `@opentelemetry/api` packages, iframes, workers,
and module federation. Milestone documents record the current ownership and
status of this work.

## 4. Upstream Browser Alignment

The original review was against `open-telemetry/opentelemetry-browser` `main` @ `c0df3d6` on
2026-09-10. That review is historical, not verification of today's upstream. In the
current pinned cohort:

- Trace and Logs APIs come from `@opentelemetry/api` 1.10.0; the Logs SDK is stable at 3.1.1.
- Browser packages remain experimental and bring in `@opentelemetry/browser-api` transitively.
- The nine browser preset option interfaces are distribution-owned. Direct native registration
  still exposes a pinned experimental compatibility surface that needs an explicit GA decision.
- Native providers/configuration bind on first enable; the distribution bridges that lifecycle
  without replacing upstream collection logic. Reuse after removal requires fresh native objects.

Re-verify upstream behavior when changing pins; see the [upgrade policy](../docs/dependency-policy.md).

The original review established the logs-first model for browser occurrences:
`logger.emit({ eventName, severityNumber, attributes })`, with fetch/XHR retained as CLIENT spans
and no browser Metrics SDK ahead of an upstream decision. The Events API was removed; `eventName`
is a top-level log field, not an `event.name` attribute. Browser instrumentation direction is tracked
in `open-telemetry/opentelemetry-browser`, not assumed from the old span-based document-load and
user-interaction packages.

The distribution now correlates page views, spans and logs through a shared page operation while
preserving explicit context. Its page-view conventions remain distribution-owned, and unstable
upstream event fields still need the M4 telemetry contract. Old observations about separate Logs
API packages, unstable Logs SDK versions, or the absence of a browser API package are superseded
by the pinned cohort above. Async parenting remains explicit rather than using Zone.js.

## 5. Scope

M0 ([`M0_PLANNING.md`](M0_PLANNING.md)) is a single-instance subset of the initial
release, and it has shipped.

**Initial release.** A global multi-instance routing layer over
`@opentelemetry/api`, with isolated per-instance tracing **and logging**
pipelines behind the existing `useMicrosoftOpenTelemetry(options)` initializer
and `forceFlush()`/`shutdown()` lifecycle handle (plus M1 `userContext` controls). Manual tracing through the
OTel API and manual events through the Logs API with a top-level `eventName`.
Routed event-based instrumentation covering the upstream occurrence set, plus
span-based fetch/XHR with W3C Trace Context and Baggage propagation. Supported
ways to attach upstream processors and exporters for both signals and to
initialize upstream instrumentations, with safe ownership rules for shared
patches. `session.id` and page context on both signals. OTLP trace and log export
as the vendor-neutral reference path. ESM-first packages and bundles from one
source, with browser integration, compatibility, lifecycle, performance and
bundle tests.

**Later.** Browser metrics remain deferred until upstream settles its browser metrics decision and
aggregation, cardinality and export semantics. Advanced ApplicationInsights-JS parity is owned by
[M3](M3_PLANNING.md). General availability and migration from ApplicationInsights-JS are owned by
[M4](M4_PLANNING.md).

**Non-goals.** Reimplementing the OTel API or SDK. Building an Application
Insights SDK, or making a legacy AI API the primary surface. Adding built-in
`Request-Id` or `Request-Context` propagation alongside or instead of W3C Trace Context. Coupling core
routing to a backend or wire format. Transparently supporting every browser
instrumentation in the first release, or claiming arbitrary multi-instance
auto-instrumentation is safe before shared patch behavior is proven. Hiding
unavoidable global OTel constraints from users. No `track*` surface or compatibility shim is
published by this repository. A separately scoped shim and its relationship to GA or legacy SDK
deprecation require the [M4 scope decision](M4_PLANNING.md#decisions-and-execution-order).

## 6. Open Decisions

Milestone-scoped decisions live in the milestone that owns them:
[`M0_PLANNING.md`](M0_PLANNING.md),
[`M1_PLANNING.md`](M1_PLANNING.md),
[`M2_PLANNING.md`](M2_PLANNING.md),
[`M3_PLANNING.md`](M3_PLANNING.md) and
[`M4_PLANNING.md`](M4_PLANNING.md). What remains here is owned by no single milestone.

M4 now owns the GA-blocking M3 subset, exception defaults, any separate compatibility-shim
requirement, the experimental native-registration boundary, and upstream servicing/contingency.
Those are open decisions, not missing implementations to assume are all required.

- **Whether to expand property mangling.** CDN bundles already shorten `_`-prefixed private members
  with SWC, preserving cross-bundle members explicitly; ESM size-check bundles do not mangle
  properties. Any broader use needs measured savings and compatibility evidence. See
  [packaging](../docs/packaging.md) for the current boundaries.
