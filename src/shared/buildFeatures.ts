// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type * as OpenTelemetryApi from "@opentelemetry/api";

/** Replaced with false when building the self-contained CDN bundles. */
export const CUSTOMER_SDK_STATS_ENABLED = true;

/** Replaced with false when building the self-contained CDN bundles. */
export const CLICK_ANALYTICS_ENABLED = true;

/** Only the CommonJS npm initializer needs to connect early ESM API handles. */
export const COMMONJS_API_BRIDGE_ENABLED = false;

/** Replaced with a Node-only loader in the CommonJS npm initializer. */
export const loadEsmApi = (): Promise<typeof OpenTelemetryApi> | undefined => undefined;
