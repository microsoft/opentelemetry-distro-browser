// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { validateSamplingPercentage } from "../sampling.js";
import { snapshotHttpXHROverride, type IXHROverride } from "../exporter/httpXHROverride.js";
import {
  normalizeCorsPolicy,
  normalizeCustomHeaders,
  type IngestionRequestSettings,
} from "../exporter/requestSettings.js";

/**
 * Supported runtime updates. Explicit undefined restores the corresponding native default.
 * @public
 */
export interface MicrosoftOpenTelemetryBrowserConfigurationUpdate {
  /** Finite percentage from 0 through 100. Omission retains the current value when merging. */
  samplingPercentage?: number | undefined;
  /** Session lifetimes in seconds. Zero disables the corresponding expiration check. */
  session?:
    | {
        inactivityTimeout?: number | undefined;
        maxDuration?: number | undefined;
      }
    | undefined;
  /** Application Insights inactivity lifetime in milliseconds; zero restores 30 minutes. */
  sessionRenewalMs?: number | undefined;
  /** Application Insights maximum lifetime in milliseconds; zero restores 24 hours. */
  sessionExpirationMs?: number | undefined;
  /** Request settings for subsequent ingestion attempts. Undefined resets all request settings. */
  azureMonitor?:
    | {
        disableBeacon?: boolean | undefined;
        corsPolicy?: "same-origin" | "same-site" | "cross-origin" | undefined;
        /** Replaces the complete header list; undefined clears custom headers. */
        customHeaders?: readonly { readonly header: string; readonly value: string }[] | undefined;
        /** Captures the method and receiver before queueing. Undefined removes the override. */
        httpXHROverride?: IXHROverride | undefined;
        alwaysUseXhrOverride?: boolean | undefined;
      }
    | undefined;
  /** Application Insights alias for azureMonitor.disableBeacon. Defaults to false. */
  onunloadDisableBeacon?: boolean | undefined;
  /** Stops new calls collected by registered fetch instrumentations. Defaults to false. */
  disableFetchTracking?: boolean | undefined;
  /** Stops new requests collected by registered XHR instrumentations. Defaults to false. */
  disableAjaxTracking?: boolean | undefined;
}

/**
 * Result of a runtime update. No-op updates retain the current revision.
 * @public
 */
export interface MicrosoftOpenTelemetryBrowserConfigurationUpdateResult {
  readonly revision: number;
  readonly changedPaths: readonly string[];
}

const defaults = { inactivityTimeout: 1800, maxDuration: 86400 };
type Lifetimes = typeof defaults;
type MutableRequestSettings = {
  -readonly [K in keyof IngestionRequestSettings]?: IngestionRequestSettings[K];
};
interface CapturedUpdate extends Partial<Lifetimes>, MutableRequestSettings {
  samplingPercentage?: number | undefined;
  disableBeacon?: boolean;
  disableFetchTracking?: boolean;
  disableAjaxTracking?: boolean;
}

const networkGates = ["disableFetchTracking", "disableAjaxTracking"] as const;
const requestFields = [
  "disableBeacon",
  "corsPolicy",
  "customHeaders",
  "httpXHROverride",
  "alwaysUseXhrOverride",
] as const;

function captureHeaders(value: unknown): IngestionRequestSettings["customHeaders"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new TypeError("azureMonitor.customHeaders must be an array.");
  const entries: { header: string; value: string }[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError("azureMonitor.customHeaders entries must be data properties.");
    }
    const entry = fields(descriptor.value, "azureMonitor.customHeaders.", ["header", "value"]);
    if (typeof entry.header !== "string" || typeof entry.value !== "string") {
      throw new TypeError("Custom header names and values must be strings.");
    }
    entries.push({ header: entry.header, value: entry.value });
  }
  const headers = normalizeCustomHeaders(entries);
  return Object.keys(headers).length ? headers : undefined;
}

function captureOverride(value: unknown): IXHROverride | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") {
    throw new TypeError("azureMonitor.httpXHROverride must provide sendPOST.");
  }
  let owner: object | null = value;
  while (owner) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, "sendPOST");
    if (descriptor) {
      if (!("value" in descriptor) || typeof descriptor.value !== "function") break;
      return snapshotHttpXHROverride(value as IXHROverride);
    }
    owner = Object.getPrototypeOf(owner) as object | null;
  }
  throw new TypeError("azureMonitor.httpXHROverride.sendPOST must be a function data property.");
}

function sameRequestSetting(key: (typeof requestFields)[number], left: unknown, right: unknown) {
  if (left === right) return true;
  if (key !== "customHeaders" || !left || !right) return false;
  const a = left as Readonly<Record<string, string>>;
  const b = right as Readonly<Record<string, string>>;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((name) => a[name] === b[name])
  );
}

/** Captures own data properties before queuing, without invoking application getters. */
export function fields(
  value: unknown,
  path: string,
  allowed: readonly string[],
): Record<string, unknown> {
  const prototype: unknown =
    value && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${path} must be a plain object.`);
  }
  const result = Object.create(null) as Record<string, unknown>;
  for (const key of Reflect.ownKeys(value as object)) {
    if (typeof key !== "string" || !allowed.includes(key)) {
      throw new TypeError(`Unsupported configuration path: ${path}${String(key)}.`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new TypeError(`${path}${key} must be a data property.`);
    }
    result[key] = descriptor.value as unknown;
  }
  return result;
}

function capture(
  patch: MicrosoftOpenTelemetryBrowserConfigurationUpdate,
  deferHeaderErrors = false,
): CapturedUpdate {
  const input = fields(patch, "", [
    "samplingPercentage",
    "session",
    "sessionRenewalMs",
    "sessionExpirationMs",
    "azureMonitor",
    "onunloadDisableBeacon",
    ...networkGates,
  ]);
  const result: CapturedUpdate = {};
  for (const key of networkGates) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    if (value !== undefined && typeof value !== "boolean") {
      throw new TypeError(`${key} must be a boolean.`);
    }
    result[key] = value ?? false;
  }
  if (Object.hasOwn(input, "samplingPercentage")) {
    const value = input.samplingPercentage;
    if (value !== undefined && typeof value !== "number") {
      throw new TypeError("samplingPercentage must be a number.");
    }
    result.samplingPercentage = value === undefined ? undefined : validateSamplingPercentage(value);
  }
  const session = Object.hasOwn(input, "session")
    ? input.session === undefined
      ? { inactivityTimeout: undefined, maxDuration: undefined }
      : fields(input.session, "session.", Object.keys(defaults))
    : {};
  for (const key of Object.keys(defaults) as (keyof Lifetimes)[]) {
    const alias = key === "inactivityTimeout" ? "sessionRenewalMs" : "sessionExpirationMs";
    function duration(value: unknown, name: string): number {
      if (value === undefined) return defaults[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new RangeError(
          `${name} must be a finite, nonnegative number of ${name === alias ? "milliseconds" : "seconds"}.`,
        );
      }
      if (name !== alias || value === 0) return name === alias ? defaults[key] : value;
      const seconds = value / 1000;
      if (seconds === 0) throw new RangeError(`${name} is too small to represent in seconds.`);
      return seconds;
    }
    if (Object.hasOwn(session, key)) result[key] = duration(session[key], `session.${key}`);
    if (Object.hasOwn(input, alias)) {
      const value = duration(input[alias], alias);
      if (Object.hasOwn(result, key) && result[key] !== value) {
        throw new TypeError(`Conflicting configuration paths: session.${key} and ${alias}.`);
      }
      result[key] = value;
    }
  }
  const azureMonitor = Object.hasOwn(input, "azureMonitor")
    ? input.azureMonitor === undefined
      ? Object.fromEntries(requestFields.map((key) => [key, undefined]))
      : fields(input.azureMonitor, "azureMonitor.", requestFields)
    : {};
  if (Object.hasOwn(azureMonitor, "corsPolicy")) {
    const value = azureMonitor.corsPolicy;
    result.corsPolicy = normalizeCorsPolicy(value);
    if (value !== undefined && result.corsPolicy === undefined) {
      throw new TypeError(
        "azureMonitor.corsPolicy must be same-origin, same-site or cross-origin.",
      );
    }
  }
  if (Object.hasOwn(azureMonitor, "customHeaders")) {
    try {
      result.customHeaders = captureHeaders(azureMonitor.customHeaders);
    } catch (error) {
      if (!deferHeaderErrors) throw error;
      result.customHeaders = null;
    }
  }
  if (Object.hasOwn(azureMonitor, "httpXHROverride"))
    result.httpXHROverride = captureOverride(azureMonitor.httpXHROverride);
  if (Object.hasOwn(azureMonitor, "alwaysUseXhrOverride")) {
    const value = azureMonitor.alwaysUseXhrOverride;
    if (value !== undefined && typeof value !== "boolean")
      throw new TypeError("azureMonitor.alwaysUseXhrOverride must be a boolean.");
    result.alwaysUseXhrOverride = value || undefined;
  }
  for (const [source, key, path] of [
    [azureMonitor, "disableBeacon", "azureMonitor.disableBeacon"],
    [input, "onunloadDisableBeacon", "onunloadDisableBeacon"],
  ] as const) {
    if (!Object.hasOwn(source, key)) continue;
    const value = source[key];
    if (value !== undefined && typeof value !== "boolean") {
      throw new TypeError(`${path} must be a boolean.`);
    }
    const normalized = value ?? false;
    if (result.disableBeacon !== undefined && result.disableBeacon !== normalized) {
      throw new TypeError(
        "Conflicting configuration paths: azureMonitor.disableBeacon and onunloadDisableBeacon.",
      );
    }
    result.disableBeacon = normalized;
  }
  return result;
}

function snapshot(
  update: CapturedUpdate,
  previous?: {
    readonly samplingPercentage: number | undefined;
    readonly session: Lifetimes;
    readonly azureMonitor: IngestionRequestSettings;
    readonly disableFetchTracking: boolean;
    readonly disableAjaxTracking: boolean;
  },
) {
  return Object.freeze({
    disableFetchTracking: update.disableFetchTracking ?? previous?.disableFetchTracking ?? false,
    disableAjaxTracking: update.disableAjaxTracking ?? previous?.disableAjaxTracking ?? false,
    samplingPercentage: Object.hasOwn(update, "samplingPercentage")
      ? update.samplingPercentage
      : previous?.samplingPercentage,
    session: Object.freeze({
      inactivityTimeout:
        update.inactivityTimeout ??
        previous?.session.inactivityTimeout ??
        defaults.inactivityTimeout,
      maxDuration: update.maxDuration ?? previous?.session.maxDuration ?? defaults.maxDuration,
    }),
    azureMonitor: Object.freeze<IngestionRequestSettings>({
      disableBeacon: update.disableBeacon ?? previous?.azureMonitor.disableBeacon ?? false,
      ...Object.fromEntries(
        requestFields.slice(1).flatMap((key) => {
          const value = Object.hasOwn(update, key) ? update[key] : previous?.azureMonitor[key];
          return value === undefined ? [] : [[key, value]];
        }),
      ),
    }),
  });
}

/** Instance controller; publishing validated lifetime policies never touches sessions or storage. */
export function createRuntimeConfiguration(
  initial: MicrosoftOpenTelemetryBrowserConfigurationUpdate,
  isStopped: () => boolean,
  applyNetworkGates?: (next: ReturnType<typeof snapshot>) => void,
  protectSampling = false,
  deferHeaderErrors = false,
) {
  let current = snapshot(capture(initial, deferHeaderErrors));
  let revision = 0;
  let queue = Promise.resolve();
  const protectedPaths = new Set<string>(protectSampling ? ["samplingPercentage"] : []);
  const syncPaths = ["samplingPercentage", ...networkGates];

  function enqueue<T>(operation: () => T): Promise<T> {
    const result = queue.then(() => {
      if (isStopped()) throw new Error("Telemetry instance is stopped.");
      return operation();
    });
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  function update(
    patch: MicrosoftOpenTelemetryBrowserConfigurationUpdate,
    mergeExisting = true,
    accept?: () => boolean,
    excluded: ReadonlySet<string> = new Set(),
  ): Promise<MicrosoftOpenTelemetryBrowserConfigurationUpdateResult> {
    let update: CapturedUpdate;
    try {
      if (typeof mergeExisting !== "boolean") {
        throw new TypeError("mergeExisting must be a boolean.");
      }
      update = capture(patch);
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new TypeError("Invalid configuration.", { cause: error }),
      );
    }
    return enqueue(() => {
      if (accept) {
        if (!accept())
          return Object.freeze({ revision, changedPaths: Object.freeze([] as string[]) });
        for (const key of syncPaths) {
          if (protectedPaths.has(key) || excluded.has(key))
            delete update[key as keyof CapturedUpdate];
        }
      }
      const next = snapshot(update, mergeExisting ? current : undefined);
      const changedPaths: string[] = [];
      if (next.samplingPercentage !== current.samplingPercentage)
        changedPaths.push("samplingPercentage");
      for (const key of Object.keys(defaults) as (keyof Lifetimes)[]) {
        if (next.session[key] !== current.session[key]) changedPaths.push(`session.${key}`);
      }
      for (const key of requestFields) {
        if (!sameRequestSetting(key, next.azureMonitor[key], current.azureMonitor[key]))
          changedPaths.push(`azureMonitor.${key}`);
      }
      const gatesChanged = networkGates.filter((key) => next[key] !== current[key]);
      changedPaths.push(...gatesChanged);
      if (gatesChanged.length) applyNetworkGates?.(next);
      if (isStopped()) throw new Error("Telemetry instance is stopped.");
      if (accept && !accept()) {
        if (gatesChanged.length) applyNetworkGates?.(current);
        return Object.freeze({ revision, changedPaths: Object.freeze([] as string[]) });
      }
      if (changedPaths.length) {
        current = next;
        revision++;
      }
      if (!accept) {
        for (const key of syncPaths) {
          if (!mergeExisting || Object.hasOwn(update, key)) protectedPaths.add(key);
        }
      }
      return Object.freeze({
        revision,
        changedPaths: Object.freeze(changedPaths),
      });
    });
  }

  return {
    snapshot: () => current,
    enqueue,
    updateCfg: (patch: MicrosoftOpenTelemetryBrowserConfigurationUpdate, mergeExisting = true) =>
      update(patch, mergeExisting),
    receive: (
      patch: MicrosoftOpenTelemetryBrowserConfigurationUpdate,
      accept: () => boolean,
      excluded: ReadonlySet<string>,
    ) => {
      try {
        return update(fields(patch, "cfg.", syncPaths), true, accept, new Set(excluded));
      } catch (error) {
        return Promise.reject(
          error instanceof Error
            ? error
            : new TypeError("Invalid synchronized configuration.", { cause: error }),
        );
      }
    },
  };
}
