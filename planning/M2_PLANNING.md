# Milestone M2 - Planning

Provide a supported browser artifact and a copy/paste setup path for applications that do not use a
bundler.

Status: in progress. The bundle, CDN and snippet have shipped. The release baseline is
`0.1.0-beta.2`; see [packaging](../docs/packaging.md#cdn-and-loader-snippet) for versioned
next/public destinations and major-alias activation requirements. Registry channel policy/repair and
release-time verification remain; a configured publish tag is not proof of registry state.

## Work items

| Item | M2 outcome | Status |
| --- | --- | --- |
| Browser bundle | Build the production browser bundle from the supported distribution for the declared browser matrix and enforce minified, gzip and Brotli budgets. | Done. UMD and IIFE SDK and instrumentation bundles, alongside CommonJS npm entries, are tested in Chromium, Firefox and WebKit (#56), with blocking budgets and an ES2022 syntax check (#84). The CDN bundle carries every instrumentation, and build tests load each CDN file in a worker realm and compare its global API with the npm exports (#112). |
| CDN publishing | Publish each release at an immutable versioned CDN URL and make the URL available with the release artifacts. Integrity, caching, CSP, cross-origin loading and load-failure checks are acceptance criteria for this deliverable. | Done. `npm run build` prepares versioned files for `js.monitor.azure.com/next/otel/` with source maps, `integrity.json` and a size badge (#112), `npm run cdn:publish` supports next/public destinations with immutable caching, and a plain HTML integration test covers SRI, CSP, cross-origin loading and load failures in Chromium, Firefox and WebKit. `0.1.0-beta.2` versioned assets are published in both destinations; major aliases still require activation and verification. The README documents CDN setup (#95). |
| Initialization snippet | Generate a concise copy/paste asynchronous snippet that loads the versioned bundle, applies connection and consent configuration, starts the distribution, and reports initialization success and failure. | Done. `getSdkLoaderScript()` on `./snippet` (#53) loads this package version's CDN bundle by default, or a caller-supplied IIFE bundle, with optional SRI, and exposes initialization as the `window.microsoftOpenTelemetry` promise. JSON settings pass sampling, Beacon, `session`, `userContext`, page-view, instrumentation and resource options, so storage consent is configurable from the snippet (#115). |
| Release notes correction | Keep release notes consistent with the latest-stable browser policy, without claiming minimum-version acceptance tests. | Done. The changelog no longer claims the reverted minimum-browser matrix; exact minimum-version support remains M1 work. |
| npm dist-tags | Publish prereleases under their intended tag and verify registry tags after each release. | Partial. `package.json` configures `beta`. A registry read on 2026-12-08 returned `alpha: 0.1.0-alpha.2`, `beta: 0.1.0-beta.2` and `latest: 0.1.0-beta.1`. The missing beta tag is repaired; the old alpha and intended pre-GA `latest` policy still need resolution. Recheck after publication or promotion rather than assuming this snapshot remains current. |

The loader's automatic integrity hash for its exact default CDN URL is implemented in unreleased
source, as is early error capture when errors are enabled. Nonce/Trusted Types support is still
proposed, not merged. [M3](M3_PLANNING.md) records those implementation boundaries; none implies
automatic major-alias resolution or activation.

M2 does not add legacy tracking APIs or speculative loader and fallback variants.
