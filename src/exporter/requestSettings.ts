// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { IXHROverride } from "./httpXHROverride.js";

/** Captured, normalized settings shared by one instance's ingestion senders. */
export interface IngestionRequestSettings {
  readonly disableBeacon: boolean;
  readonly corsPolicy?: "same-origin" | "same-site" | "cross-origin" | undefined;
  /** Null retains a deferred startup header failure until destination initialization. */
  readonly customHeaders?: Readonly<Record<string, string>> | null | undefined;
  readonly httpXHROverride?: IXHROverride | undefined;
  readonly alwaysUseXhrOverride?: boolean | undefined;
}

/** Match startup header normalization, including duplicate and SDK-owned header handling. */
export function normalizeCustomHeaders(
  entries: readonly { readonly header: string; readonly value: string }[],
): Readonly<Record<string, string>> {
  const headers = new Headers();
  for (const { header, value } of entries) {
    if (typeof header !== "string" || typeof value !== "string") {
      throw new TypeError("Custom header names and values must be strings.");
    }
    headers.set(header, value);
  }
  headers.delete("content-type");
  headers.delete("content-encoding");
  return Object.freeze(Object.fromEntries(headers));
}

/** Unsupported startup values have always been ignored. Runtime updates validate separately. */
export function normalizeCorsPolicy(value: unknown): IngestionRequestSettings["corsPolicy"] {
  return value === "same-origin" || value === "same-site" || value === "cross-origin"
    ? value
    : undefined;
}
