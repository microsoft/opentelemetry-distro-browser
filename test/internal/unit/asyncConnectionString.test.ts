// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { context, diag, propagation, trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api";
import { ConsoleInstrumentation } from "@opentelemetry/browser-instrumentation/experimental/console";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { isUnloading } from "../../../src/exporter/common.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  useMicrosoftOpenTelemetry,
  type IXHROverride,
  type MicrosoftOpenTelemetryBrowser,
  type MicrosoftOpenTelemetryBrowserOptions,
  type SendPOSTFunction,
} from "../../../src/index.js";
import type { AzureMonitorEnvelope } from "../../../src/exporter/telemetryModels.js";
import { installFakeClock } from "../../fixtures/clock.js";
import { getSharedRegistry } from "../../../src/shared/globalOwnership.js";

const connectionString =
  "InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://customer.example.test";
const handles: MicrosoftOpenTelemetryBrowser[] = [];

it.each([false, true])(
  "rejects invalid SDK Stats before deferred startup (enabled: %s)",
  async (enabled) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    await expect(
      useMicrosoftOpenTelemetry({
        azureMonitor: {
          connectionString: Promise.resolve(connectionString),
          sdkStats: { enabled, collectionIntervalMillis: 0 },
        },
      }),
    ).rejects.toThrow(RangeError);
    expect(fetch).not.toHaveBeenCalled();
  },
);

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.shutdown()));
  trace.disable();
  logs.disable();
  context.disable();
  propagation.disable();
  diag.disable();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function deferred() {
  let resolve!: (value: string) => void;
  let reject!: () => void;
  const promise = new Promise<string>((done, fail) => {
    resolve = done;
    reject = () => fail(new Error("private reason"));
  });
  return { promise, resolve, reject };
}

async function start(options: MicrosoftOpenTelemetryBrowserOptions) {
  const bodies: Promise<AzureMonitorEnvelope[]>[] = [];
  vi.stubGlobal("CompressionStream", undefined);
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    bodies.push(new Request(url, init).json() as Promise<AzureMonitorEnvelope[]>);
    return new Response(null);
  });
  vi.stubGlobal("fetch", fetch);
  const handle = await useMicrosoftOpenTelemetry({
    session: { enabled: false },
    userContext: { enabled: false },
    pageView: { enabled: false },
    ...options,
  });
  handles.push(handle);
  return { handle, fetch, envelopes: async () => (await Promise.all(bodies)).flat() };
}

it.each([false, true])(
  "returns before resolution and bounds traces and logs together before batching (forced override: %s)",
  async (alwaysUseXhrOverride) => {
    installFakeClock();
    const pending = deferred();
    const sendPOST = vi.fn<SendPOSTFunction>(async function (
      this: IXHROverride,
      payload,
      complete,
    ) {
      const response = await globalThis.fetch(payload.urlString, {
        method: "POST",
        headers: payload.headers,
        body:
          typeof payload.data === "string" ? payload.data : new TextDecoder().decode(payload.data),
      });
      complete(response.status, Object.fromEntries(response.headers), await response.text());
      return true;
    });
    const httpXHROverride = { sendPOST };
    const changedMethod = vi.fn<SendPOSTFunction>((_payload, complete) => complete(200, {}));
    const replacementMethod = vi.fn<SendPOSTFunction>((_payload, complete) => complete(200, {}));
    const customHeaders = [{ header: "X-Route", value: "captured" }];
    const azureMonitor = {
      connectionString: pending.promise,
      initInMemoMaxSize: 2,
      customHeaders,
      corsPolicy: "same-site" as "same-site" | "cross-origin",
      httpXHROverride,
      alwaysUseXhrOverride,
    };
    const customSpan = { onStart() {}, onEnd: vi.fn(), async forceFlush() {}, async shutdown() {} };
    const customLog = { onEmit: vi.fn(), async forceFlush() {}, async shutdown() {} };
    const starting = start({
      azureMonitor,
      spanProcessors: [customSpan],
      logRecordProcessors: [customLog],
    });
    httpXHROverride.sendPOST = changedMethod;
    azureMonitor.httpXHROverride = { sendPOST: replacementMethod };
    azureMonitor.alwaysUseXhrOverride = !alwaysUseXhrOverride;
    azureMonitor.corsPolicy = "cross-origin";
    customHeaders[0].value = "changed during initialization";
    const result = await starting;
    customHeaders.push({ header: "X-Late", value: "not captured" });
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {});
    trace.getTracer("startup").startSpan("retained span").end();
    logs.getLogger("startup").emit({ body: "retained log" });
    logs.getLogger("startup").emit({ body: "overflow" });
    expect(customSpan.onEnd).toHaveBeenCalledOnce();
    expect(customLog.onEmit).toHaveBeenCalledTimes(2);
    await result.handle.forceFlush();
    expect(result.fetch).not.toHaveBeenCalled();
    expect(sendPOST).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("Telemetry startup queue full; dropping new items");
    pending.resolve(connectionString);
    await Promise.resolve();
    await result.handle.forceFlush();
    const envelopes = await result.envelopes();
    expect(envelopes).toHaveLength(2);
    expect(envelopes.map((item) => item.iKey)).toEqual(
      Array(2).fill("00000000-0000-0000-0000-000000000000"),
    );
    expect(envelopes[0].data.baseData).toMatchObject({ name: "retained span" });
    expect(envelopes[1].data.baseData).toMatchObject({ message: "retained log" });
    logs.getLogger("startup").emit({ body: "after resolution" });
    await result.handle.forceFlush();
    expect(await result.envelopes()).toHaveLength(3);
    expect(sendPOST).toHaveBeenCalledTimes(
      alwaysUseXhrOverride ? result.fetch.mock.calls.length : 0,
    );
    for (const receiver of sendPOST.mock.contexts) expect(receiver).toBe(httpXHROverride);
    for (const [, , sync] of sendPOST.mock.calls) expect(sync).toBe(false);
    expect(changedMethod).not.toHaveBeenCalled();
    expect(replacementMethod).not.toHaveBeenCalled();
    for (const [, init] of result.fetch.mock.calls) {
      expect(new Headers(init?.headers).get("x-route")).toBe("captured");
      expect(new Headers(init?.headers).has("x-late")).toBe(false);
      expect(new Headers(init?.headers).get("x-set-cross-origin-resource-policy")).toBe(
        "same-site",
      );
    }
  },
);

it("applies updateCfg request settings while pending and uses them after resolution", async () => {
  installFakeClock();
  const pending = deferred();
  const sendPOST = vi.fn<SendPOSTFunction>(async function (this: IXHROverride, payload, complete) {
    const response = await globalThis.fetch(payload.urlString, {
      method: "POST",
      headers: payload.headers,
      body:
        typeof payload.data === "string" ? payload.data : new TextDecoder().decode(payload.data),
    });
    complete(response.status, Object.fromEntries(response.headers), await response.text());
    return true;
  });
  const httpXHROverride = { sendPOST };
  const result = await start({
    azureMonitor: {
      connectionString: pending.promise,
      initInMemoMaxSize: 10,
    },
  });

  await result.handle.updateCfg({
    azureMonitor: {
      customHeaders: [{ header: "X-Updated", value: "captured" }],
      corsPolicy: "cross-origin",
      httpXHROverride,
      alwaysUseXhrOverride: true,
    },
  });

  trace.getTracer("pending-update").startSpan("updated span").end();
  logs.getLogger("pending-update").emit({ body: "updated log" });
  await result.handle.forceFlush();
  expect(result.fetch).not.toHaveBeenCalled();
  expect(sendPOST).not.toHaveBeenCalled();

  pending.resolve(connectionString);
  await Promise.resolve();
  await result.handle.forceFlush();

  const envelopes = await result.envelopes();
  expect(envelopes).toHaveLength(2);
  expect(envelopes.map((item) => item.data.baseType).sort()).toEqual([
    "MessageData",
    "RemoteDependencyData",
  ]);
  expect(sendPOST).toHaveBeenCalled();
  for (const receiver of sendPOST.mock.contexts) expect(receiver).toBe(httpXHROverride);
  for (const [, init] of result.fetch.mock.calls) {
    expect(new Headers(init?.headers).get("x-updated")).toBe("captured");
    expect(new Headers(init?.headers).get("x-set-cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
  }
});

it("keeps startup request-setting handling tolerant for malformed optional values", async () => {
  const result = await start({
    azureMonitor: {
      connectionString: Promise.resolve(connectionString),
      corsPolicy: "unsupported" as unknown as "same-origin",
      httpXHROverride: { sendPOST: true } as unknown as IXHROverride,
      alwaysUseXhrOverride: "true" as unknown as boolean,
    },
  });

  trace.getTracer("startup-invalid-ignore").startSpan("span").end();
  logs.getLogger("startup-invalid-ignore").emit({ body: "log" });
  await result.handle.forceFlush();

  const envelopes = await result.envelopes();
  expect(envelopes).toHaveLength(2);
  for (const [, init] of result.fetch.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get("x-set-cross-origin-resource-policy")).toBeNull();
  }
});

it.each([false, true])(
  "keeps invalid-header failure in deferred startup (corrected: %s)",
  async (corrected) => {
    installFakeClock();
    const pending = deferred();
    const onEmit = vi.fn();
    const result = await start({
      azureMonitor: {
        connectionString: pending.promise,
        customHeaders: [{ header: "bad name", value: "private-value" }],
      },
      logRecordProcessors: [{ onEmit, async forceFlush() {}, async shutdown() {} }],
    });
    logs.getLogger("deferred-invalid-header").emit({ body: "before" });
    expect(onEmit).toHaveBeenCalledOnce();
    if (corrected) await result.handle.updateCfg({ azureMonitor: { customHeaders: undefined } });
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {});
    pending.resolve(connectionString);
    await Promise.resolve();
    await result.handle.forceFlush();
    logs.getLogger("deferred-invalid-header").emit({ body: "after" });
    await result.handle.forceFlush();
    expect(onEmit).toHaveBeenCalledTimes(2);
    if (corrected) expect(await result.envelopes()).toHaveLength(2);
    else {
      expect(result.fetch).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "Telemetry startup failed or timed out; dropping 1 buffered items",
      );
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private-value");
  },
);

it("retains metric exemption and emission-time metadata through deferred destination startup", async () => {
  const pending = deferred();
  const result = await start({
    azureMonitor: { connectionString: pending.promise },
    samplingPercentage: 0,
  });
  const logger = logs.getLogger("deferred-metrics");
  const emit = (value: number) =>
    logger.emit({
      eventName: "browser.custom_metric",
      attributes: {
        "browser.custom_metric.name": "checkout.duration",
        "browser.custom_metric.value": value,
      },
    });
  emit(1);
  logger.emit({ body: "sampled out at zero" });
  await result.handle.updateCfg({ samplingPercentage: 25 });
  emit(2);
  await result.handle.updateCfg({ samplingPercentage: 100 });
  pending.resolve(connectionString);
  await Promise.resolve();
  await result.handle.forceFlush();
  const envelopes = await result.envelopes();
  expect(envelopes.map((envelope) => envelope.data.baseData)).toEqual(
    [1, 2].map((value) => ({ ver: 2, metrics: [{ name: "checkout.duration", kind: 0, value }] })),
  );
  expect(envelopes.map((envelope) => envelope.sampleRate)).toEqual([undefined, 25]);
});

it.each([false, true])(
  "rejects malformed metrics after caller enrichment before shared startup queueing (throwing diagnostics: %s)",
  async (diagnosticsThrow) => {
    const pending = deferred();
    const observed: string[] = [];
    const result = await start({
      azureMonitor: { connectionString: pending.promise, initInMemoMaxSize: 2 },
      instrumentations: [new ConsoleInstrumentation({ logMethods: ["warn"] })],
      logRecordProcessors: [
        {
          onEmit(record) {
            observed.push(String(record.body));
            if (record.body === "repaired") record.setAttribute("browser.custom_metric.value", 100);
            if (record.body === "invalidated")
              record.setAttribute("browser.custom_metric.value", NaN);
          },
          async forceFlush() {},
          async shutdown() {},
        },
      ],
    });
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {
      console.warn("metric validation diagnostic");
      if (diagnosticsThrow) throw new Error("Diagnostic logger failed");
    });
    const logger = logs.getLogger("startup-validation");
    for (const body of ["missing", "invalidated", "missing"]) {
      logger.emit({
        eventName: "browser.custom_metric",
        body,
        attributes: {
          "browser.custom_metric.name": body,
          ...(body === "invalidated" ? { "browser.custom_metric.value": 1 } : {}),
        },
      });
    }
    trace.getTracer("startup-validation").startSpan("retained span").end();
    logger.emit({
      eventName: "browser.custom_metric",
      body: "repaired",
      attributes: {
        "browser.custom_metric.name": "repaired",
        "browser.custom_metric.sample_count": 4,
      },
    });
    expect(observed).toEqual(["missing", "invalidated", "missing", "repaired"]);
    expect(warn).toHaveBeenCalledTimes(3);
    pending.resolve(connectionString);
    await Promise.resolve();
    await result.handle.forceFlush();
    const envelopes = await result.envelopes();
    expect(envelopes.map((envelope) => envelope.data.baseType)).toEqual([
      "RemoteDependencyData",
      "MetricData",
    ]);
    expect(envelopes[1].data.baseData).toMatchObject({
      metrics: [{ name: "repaired", kind: 0, value: 100, count: 4 }],
    });
    expect(warn).not.toHaveBeenCalledWith("Telemetry startup queue full; dropping new items");
  },
);

it.each(["timeout", "rejected", "invalid"] as const)(
  "disables Azure Monitor after %s and ignores late resolution",
  async (failure) => {
    const clock = installFakeClock();
    const pending = deferred();
    const result = await start({
      azureMonitor: { connectionString: pending.promise, initTimeOut: 10 },
    });
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {});
    logs.getLogger("failure").emit({ body: "buffered" });
    if (failure === "timeout") await clock.advance(10);
    else if (failure === "rejected") pending.reject();
    else pending.resolve("invalid");
    await Promise.resolve();
    expect(warn).toHaveBeenCalledWith(
      "Telemetry startup failed or timed out; dropping 1 buffered items",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private reason");
    pending.resolve(connectionString);
    await Promise.resolve();
    logs.getLogger("failure").emit({ body: "after failure" });
    await result.handle.forceFlush();
    expect(result.fetch).not.toHaveBeenCalled();
  },
);

it.each(["rejected", "invalid", "timeout"] as const)(
  "reports early %s after installing diagnostics on a fresh page",
  async (failure) => {
    const clock = installFakeClock();
    diag.disable();
    getSharedRegistry().diagInitialized = false;
    const originalWarn = diag.warn.bind(diag);
    const warn = vi.spyOn(diag, "warn").mockImplementation((...args) => {
      // DiagConsoleLogger captures console methods at module load; observe the public dispatch
      // instead and require a real diagnostic registration before allowing the warning through.
      expect(getSharedRegistry().diagInitialized).toBe(true);
      originalWarn(...args);
    });
    const resource = resourceFromAttributes({});
    resource.waitForAsyncAttributes = async () => {
      if (failure === "timeout") await clock.advance(10);
      expect(warn).not.toHaveBeenCalled();
    };
    const result = await start({
      resource,
      azureMonitor: {
        connectionString:
          failure === "rejected"
            ? Promise.reject(new Error("private rejection reason"))
            : failure === "invalid"
              ? Promise.resolve("private invalid connection string")
              : new Promise<string>(() => {}),
        initTimeOut: 10,
      },
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Telemetry startup failed or timed out; dropping 0 buffered items",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
    logs.getLogger("early failure").emit({ body: "dropped" });
    await result.handle.forceFlush();
    expect(result.fetch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(["traces", "logs"] as const)(
  "keeps an explicitly disabled %s signal off",
  async (signal) => {
    const result = await start({
      azureMonitor: { connectionString: Promise.resolve(connectionString) },
      ...(signal === "traces" ? { spanProcessors: [] } : { logRecordProcessors: [] }),
    });
    trace.getTracer("disabled").startSpan("span").end();
    logs.getLogger("disabled").emit({ body: "log" });
    await result.handle.forceFlush();
    const envelopes = await result.envelopes();
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].data.baseType).toBe(
      signal === "traces" ? "MessageData" : "RemoteDependencyData",
    );
  },
);

it("cancels pending resolution on shutdown", async () => {
  installFakeClock();
  const pending = deferred();
  const result = await start({ azureMonitor: { connectionString: pending.promise } });
  logs.getLogger("stop").emit({ body: "pending" });
  await result.handle.shutdown();
  pending.resolve(connectionString);
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
  expect(result.fetch).not.toHaveBeenCalled();
});

it("coalesces pending flushes without waiting for the connection string", async () => {
  installFakeClock();
  const pending = deferred();
  const result = await start({ azureMonitor: { connectionString: pending.promise } });
  logs.getLogger("flush").emit({ body: "retained" });
  const first = result.handle.forceFlush();
  expect(result.handle.forceFlush()).toBe(first);
  await first;
  expect(result.fetch).not.toHaveBeenCalled();
  pending.resolve(connectionString);
  await Promise.resolve();
  await result.handle.forceFlush();
  expect(await result.envelopes()).toHaveLength(1);
});

it("retains the queue on page hide and releases unload state before resolution", async () => {
  const clock = installFakeClock();
  const pending = deferred();
  const result = await start({ azureMonitor: { connectionString: pending.promise } });
  logs.getLogger("pagehide").emit({ body: "retained" });
  globalThis.dispatchEvent(new Event("pagehide"));
  await clock.advance(0);
  expect(isUnloading()).toBe(false);
  expect(result.fetch).not.toHaveBeenCalled();
  pending.resolve(connectionString);
  await Promise.resolve();
  await result.handle.forceFlush();
  expect(await result.envelopes()).toHaveLength(1);
});

it("cancels pending startup when resource initialization fails", async () => {
  installFakeClock();
  const pending = deferred();
  const resource = resourceFromAttributes({});
  resource.waitForAsyncAttributes = async () => {
    throw new Error("resource failed");
  };
  await expect(
    start({ azureMonitor: { connectionString: pending.promise }, resource }),
  ).rejects.toThrow("resource failed");
  pending.resolve(connectionString);
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("cleans up exporters resolved before a subsequent initialization failure", async () => {
  installFakeClock();
  const resource = resourceFromAttributes({});
  resource.waitForAsyncAttributes = async () => {
    throw new Error("resource failed");
  };
  await expect(
    start({ azureMonitor: { connectionString: Promise.resolve(connectionString) }, resource }),
  ).rejects.toThrow("resource failed");
  expect(vi.getTimerCount()).toBe(0);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it("keeps buffers independent when the first instance stops before resolution", async () => {
  installFakeClock();
  const firstPromise = deferred();
  const secondPromise = deferred();
  const first = await start({ azureMonitor: { connectionString: firstPromise.promise } });
  const cachedLogger = logs.getLogger("first");
  cachedLogger.emit({ body: "discard first" });
  const second = await start({ azureMonitor: { connectionString: secondPromise.promise } });
  await first.handle.shutdown();
  cachedLogger.emit({ body: "stale first" });
  logs.getLogger("second").emit({ body: "retain second" });
  firstPromise.resolve(connectionString);
  secondPromise.resolve(connectionString);
  await Promise.resolve();
  await second.handle.forceFlush();
  const envelopes = await second.envelopes();
  expect(envelopes).toHaveLength(1);
  expect(envelopes[0].data.baseData).toMatchObject({ message: "retain second" });
  await second.handle.shutdown();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([0, 100])(
  "preserves %s percent sampling before and after resolution",
  async (samplingPercentage) => {
    const pending = deferred();
    const result = await start({
      azureMonitor: { connectionString: pending.promise },
      samplingPercentage,
    });
    trace.getTracer("sampling").startSpan("before").end();
    logs.getLogger("sampling").emit({ body: "before" });
    pending.resolve(connectionString);
    await Promise.resolve();
    trace.getTracer("sampling").startSpan("after").end();
    logs.getLogger("sampling").emit({ body: "after" });
    await result.handle.forceFlush();
    expect(await result.envelopes()).toHaveLength(samplingPercentage === 0 ? 0 : 4);
  },
);

it.each([undefined, 100])(
  "preserves emission-time sampling across updates while a destination is pending: %s",
  async (samplingPercentage) => {
    const pending = deferred();
    const result = await start({
      azureMonitor: { connectionString: pending.promise },
      samplingPercentage,
    });
    const tracer = trace.getTracer("dynamic-startup");
    const logger = logs.getLogger("dynamic-startup");
    tracer.startSpan("before update").end();
    logger.emit({ body: "before update" });
    await result.handle.updateCfg({ samplingPercentage: 0 });
    tracer.startSpan("disabled while pending").end();
    logger.emit({ body: "disabled while pending" });

    pending.resolve(connectionString);
    await Promise.resolve();
    await result.handle.forceFlush();
    expect((await result.envelopes()).map((envelope) => envelope.data.baseData)).toEqual([
      expect.objectContaining({ name: "before update" }),
      expect.objectContaining({ message: "before update" }),
    ]);

    logger.emit({ body: "disabled after resolution" });
    await result.handle.updateCfg({ samplingPercentage: 100 });
    tracer.startSpan("enabled after resolution").end();
    logger.emit({ body: "enabled after resolution" });
    await result.handle.forceFlush();
    expect((await result.envelopes()).map((envelope) => envelope.data.baseData)).toEqual([
      expect.objectContaining({ name: "before update" }),
      expect.objectContaining({ message: "before update" }),
      expect.objectContaining({ name: "enabled after resolution" }),
      expect.objectContaining({ message: "enabled after resolution" }),
    ]);
  },
);

it("flushes resolved processors during idempotent shutdown", async () => {
  installFakeClock();
  const result = await start({
    azureMonitor: { connectionString: Promise.resolve(connectionString) },
  });
  trace.getTracer("shutdown").startSpan("final span").end();
  logs.getLogger("shutdown").emit({ body: "final log" });
  const shutdown = result.handle.shutdown();
  expect(result.handle.shutdown()).toBe(shutdown);
  await shutdown;
  expect(await result.envelopes()).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});
