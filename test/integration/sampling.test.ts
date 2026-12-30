// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { context, diag, propagation, ROOT_CONTEXT, trace, TraceFlags } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api";
import type { LogRecordProcessor } from "@opentelemetry/sdk-logs";
import { afterEach, expect, it, vi } from "vitest";
import type { AzureMonitorEnvelope } from "../../src/exporter/telemetryModels.js";
import { AZURE_MONITOR_SAMPLE_RATE, getSamplingScore, isTraceSampled } from "../../src/sampling.js";
import { useMicrosoftOpenTelemetry, type MicrosoftOpenTelemetryBrowser } from "../../src/index.js";
import { createInMemoryPipeline, createSpanContext } from "../fixtures/telemetry.js";
import { createMockIngestionEndpoint } from "../fixtures/azureMonitor.js";
import { withoutSdkStats } from "../fixtures/sdkStats.js";

const connectionString =
  "InstrumentationKey=00000000-0000-0000-0000-000000000000;" +
  "IngestionEndpoint=https://example.test";
let handle: MicrosoftOpenTelemetryBrowser | undefined;

afterEach(async () => {
  try {
    await handle?.shutdown();
  } finally {
    handle = undefined;
    trace.disable();
    logs.disable();
    propagation.disable();
    context.disable();
    diag.disable();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

async function decodeRequest(init: RequestInit | undefined): Promise<AzureMonitorEnvelope[]> {
  let stream = new Blob([init?.body as Uint8Array<ArrayBuffer>]).stream();
  if (new Headers(init?.headers).get("content-encoding") === "gzip") {
    stream = stream.pipeThrough(new DecompressionStream("gzip"));
  }
  return new Response(stream).json();
}

function traceIdSampledAt(percentage: number): string {
  for (let value = 1; ; value++) {
    const traceId = value.toString(16).padStart(32, "0");
    if (isTraceSampled(traceId, percentage)) return traceId;
  }
}

it.each([undefined, 0, 25, 100])(
  "exports distinct metric observations at sampling %s while preserving sibling logs and explicit context",
  async (samplingPercentage) => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", withoutSdkStats(ingestion.fetch));
    const pipeline = createInMemoryPipeline();
    const parent = { ...createSpanContext(), traceFlags: TraceFlags.NONE };
    const expLog = vi.fn(() => ({ logs: ["exception-only data"] }));
    handle = await useMicrosoftOpenTelemetry({
      ...pipeline.options,
      samplingPercentage,
      azureMonitor: { connectionString: ingestion.connectionString },
      pageView: { enabled: false },
      expCfg: { inclScripts: true, expLog },
    });
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {});
    const logger = logs.getLogger("metric-integration");
    for (const value of [0, -42.5, 42]) {
      logger.emit({
        eventName: "browser.custom_metric",
        context: trace.setSpanContext(ROOT_CONTEXT, parent),
        attributes: {
          "browser.custom_metric.name": "checkout.duration",
          "browser.custom_metric.value": value,
          "exception.type": "not-an-exception",
          tenant: "contoso",
          items: 2,
        },
      });
    }
    logger.emit({
      eventName: "browser.custom_metric",
      context: trace.setSpanContext(ROOT_CONTEXT, parent),
      attributes: {
        "browser.custom_metric.name": "batch.total",
        "browser.custom_metric.value": 100,
        "browser.custom_metric.sample_count": 4,
        "browser.custom_metric.min": 10,
        "browser.custom_metric.max": 40,
        items: 2,
      },
    });
    logger.emit({ eventName: "ordinary.event", attributes: { value: 42 } });
    logger.emit({
      eventName: "browser.custom_metric",
      attributes: { "browser.custom_metric.name": "invalid" },
    });
    await handle.forceFlush();
    const metrics = ingestion.requests
      .flatMap((request) => request.envelopes)
      .filter((envelope) => envelope.data.baseType === "MetricData");
    expect(metrics.map((envelope) => envelope.data.baseData)).toEqual([
      ...[0, -42.5, 42].map((value) => ({
        ver: 2,
        metrics: [{ name: "checkout.duration", kind: 0, value }],
        properties: { tenant: "contoso", items: "2" },
      })),
      {
        ver: 2,
        metrics: [{ name: "batch.total", kind: 0, value: 100, count: 4, min: 10, max: 40 }],
        properties: { items: "2" },
      },
    ]);
    for (const metric of metrics) {
      expect(metric.tags["ai.operation.id"]).toBe(parent.traceId);
      expect(metric.tags["ai.operation.parentId"]).toBe(parent.spanId);
      expect(metric.sampleRate).toBe(samplingPercentage === 25 ? 25 : undefined);
    }
    const records = pipeline.logExporter.getFinishedLogRecords();
    expect(records).toHaveLength(6);
    expect(
      records.find((record) => record.attributes["browser.custom_metric.sample_count"] === 4)
        ?.attributes.items,
    ).toBe(2);
    expect(expLog).not.toHaveBeenCalled();
    expect(
      records.every(
        (record) =>
          record.attributes.exceptionLog === undefined &&
          record.attributes.exceptionScripts === undefined,
      ),
    ).toBe(true);
    expect(warn).toHaveBeenCalledWith("Custom metric dropped; invalid fields.");
    expect(
      records.every((record) => record.attributes[AZURE_MONITOR_SAMPLE_RATE] === undefined),
    ).toBe(true);
    if (samplingPercentage === 0) {
      expect(ingestion.requests.flatMap((request) => request.envelopes)).toHaveLength(4);
    }
  },
);

it.each([undefined, 0, 25, 100])(
  "omits only SDK exception attachments when a caller converts an exception to a metric at sampling %s",
  async (samplingPercentage) => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", withoutSdkStats(ingestion.fetch));
    vi.spyOn(document, "scripts", "get").mockReturnValue(
      [] as unknown as HTMLCollectionOf<HTMLScriptElement>,
    );
    const pipeline = createInMemoryPipeline();
    const expLog = vi.fn(() => ({ logs: ["SDK exception context"] }));
    const convert: LogRecordProcessor = {
      onEmit(record) {
        if (record.body === "ordinary exception") return;
        if (record.body === "replace log") {
          record.setAttribute("exceptionLog", "caller replacement logs");
        }
        if (record.body === "replace scripts") {
          record.setAttribute("exceptionScripts", "caller replacement scripts");
        }
        record.eventName = "browser.custom_metric";
        record.setAttributes({
          "browser.custom_metric.name": "converted.exception",
          "browser.custom_metric.value": 42,
        });
      },
      async forceFlush() {},
      async shutdown() {},
    };
    handle = await useMicrosoftOpenTelemetry({
      ...pipeline.options,
      logRecordProcessors: [convert, pipeline.logProcessor],
      azureMonitor: { connectionString: ingestion.connectionString },
      samplingPercentage,
      pageView: { enabled: false },
      expCfg: { inclScripts: true, expLog },
    });
    const logger = logs.getLogger("converted-exception-metrics");
    for (const body of [
      "SDK only",
      "caller log",
      "caller scripts",
      "caller both",
      "replace log",
      "replace scripts",
      "ordinary exception",
    ]) {
      logger.emit({
        eventName: "exception",
        body,
        attributes: {
          case: body,
          items: 2,
          ...(body === "caller log" || body === "caller both"
            ? { exceptionLog: "caller logs" }
            : {}),
          ...(body === "caller scripts" || body === "caller both"
            ? { exceptionScripts: "caller scripts" }
            : {}),
        },
      });
    }
    await handle.forceFlush();

    const envelopes = ingestion.requests.flatMap((request) => request.envelopes);
    const metrics = envelopes.filter((envelope) => envelope.data.baseType === "MetricData");
    const expectedDimensions = [
      {},
      { exceptionLog: "caller logs" },
      { exceptionScripts: "caller scripts" },
      { exceptionLog: "caller logs", exceptionScripts: "caller scripts" },
      { exceptionLog: "caller replacement logs" },
      { exceptionScripts: "caller replacement scripts" },
    ];
    expect(metrics.map((metric) => metric.data.baseData)).toEqual(
      expectedDimensions.map((dimensions, index) => ({
        ver: 2,
        metrics: [{ name: "converted.exception", kind: 0, value: 42 }],
        properties: {
          case: [
            "SDK only",
            "caller log",
            "caller scripts",
            "caller both",
            "replace log",
            "replace scripts",
          ][index],
          items: "2",
          ...dimensions,
        },
      })),
    );
    expect(
      metrics.every((metric) => metric.sampleRate === (samplingPercentage === 25 ? 25 : undefined)),
    ).toBe(true);
    const records = pipeline.logExporter.getFinishedLogRecords();
    expect(records).toHaveLength(7);
    expect(records.map((record) => record.attributes.exceptionLog)).toEqual([
      "SDK exception context",
      "caller logs",
      "SDK exception context",
      "caller logs",
      "caller replacement logs",
      "SDK exception context",
      "SDK exception context",
    ]);
    expect(records.map((record) => record.attributes.exceptionScripts)).toEqual([
      "[]",
      "[]",
      "caller scripts",
      "caller scripts",
      "[]",
      "caller replacement scripts",
      "[]",
    ]);
    expect(records.every((record) => record.attributes.items === 2)).toBe(true);
    if (samplingPercentage === undefined || samplingPercentage === 100) {
      expect(
        envelopes.find((envelope) => envelope.data.baseType === "ExceptionData")?.data.baseData
          .properties,
      ).toMatchObject({ exceptionLog: "SDK exception context", exceptionScripts: "[]" });
    }
    expect(expLog).toHaveBeenCalledTimes(5);
  },
);

it("keeps bound metric loggers isolated across instances and runtime sampling updates", async () => {
  const ingestion = createMockIngestionEndpoint();
  vi.stubGlobal("fetch", withoutSdkStats(ingestion.fetch));
  const firstPipeline = createInMemoryPipeline();
  handle = await useMicrosoftOpenTelemetry({
    ...firstPipeline.options,
    azureMonitor: { connectionString: ingestion.connectionString },
    samplingPercentage: 0,
    pageView: { enabled: false },
  });
  const firstLogger = logs.getLogger("bound-metric");
  const secondPipeline = createInMemoryPipeline();
  let secondLogger!: typeof firstLogger;
  const second = await useMicrosoftOpenTelemetry({
    ...secondPipeline.options,
    azureMonitor: {
      connectionString: ingestion.connectionString.replace(
        "00000000-0000-0000-0000-000000000000",
        "11111111-1111-1111-1111-111111111111",
      ),
    },
    samplingPercentage: 100,
    pageView: { enabled: false },
    instrumentations: [
      {
        setTracerProvider() {},
        setLoggerProvider(provider) {
          secondLogger = provider.getLogger("bound-metric");
        },
        getConfig: () => ({ enabled: true }),
        enable() {},
        disable() {},
      },
    ],
  });
  const emit = (logger: typeof firstLogger, name: string) =>
    logger.emit({
      eventName: "browser.custom_metric",
      attributes: { "browser.custom_metric.name": name, "browser.custom_metric.value": 1 },
    });
  try {
    emit(firstLogger, "first.zero");
    emit(secondLogger, "second.full");
    await handle.updateCfg({ samplingPercentage: 25 });
    emit(firstLogger, "first.quarter");
    await handle.updateCfg({ samplingPercentage: 100 });
    await Promise.all([handle.forceFlush(), second.forceFlush()]);
    const metrics = ingestion.requests.flatMap((request) => request.envelopes);
    expect(metrics).toHaveLength(3);
    expect(
      metrics.filter((metric) => metric.iKey.startsWith("0000")).map((metric) => metric.sampleRate),
    ).toEqual([undefined, 25]);
    expect(metrics.filter((metric) => metric.iKey.startsWith("1111"))).toHaveLength(1);
    expect(firstPipeline.logExporter.getFinishedLogRecords()).toHaveLength(2);
    expect(secondPipeline.logExporter.getFinishedLogRecords()).toHaveLength(1);
  } finally {
    await second.shutdown();
  }
});

it("exports automatic page-visit metrics even when their page views are sampled out", async () => {
  const ingestion = createMockIngestionEndpoint();
  vi.stubGlobal("fetch", withoutSdkStats(ingestion.fetch));
  const originalUrl = location.href;
  let pageReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    pageReady = resolve;
  });
  handle = await useMicrosoftOpenTelemetry({
    azureMonitor: { connectionString: ingestion.connectionString },
    samplingPercentage: 0,
    storage: { enabled: false },
    pageView: { autoTrackPageVisitTime: true, applyCustomLogRecordData: () => pageReady() },
  });
  try {
    await ready;
    history.pushState(null, "", `${location.pathname}${location.search}#metric-visit`);
    await vi.waitFor(async () => {
      await handle!.forceFlush();
      const envelopes = ingestion.requests.flatMap((request) => request.envelopes);
      expect(envelopes).toHaveLength(1);
      expect(envelopes[0].data).toMatchObject({
        baseType: "MetricData",
        baseData: { metrics: [{ name: "PageVisitTime", count: 1 }] },
      });
      expect(envelopes[0].tags["ai.operation.id"]).toBeDefined();
      expect(envelopes[0].tags).not.toHaveProperty("ai.operation.parentId");
    });
  } finally {
    await handle.shutdown();
    history.replaceState(null, "", originalUrl);
  }
});

it("retains a page view, child span, and correlated log with one effective rate", async () => {
  const pipeline = createInMemoryPipeline();
  const pageTraceId = traceIdSampledAt(25);
  const pageBytes = Uint8Array.from(pageTraceId.match(/../g)!, (byte) => Number.parseInt(byte, 16));
  const crypto = globalThis.crypto;
  let pageViewCreated = false;
  vi.stubGlobal("crypto", {
    ...crypto,
    getRandomValues: <T extends ArrayBufferView>(target: T): T => {
      if (!pageViewCreated && target.byteLength === 16) {
        new Uint8Array(target.buffer, target.byteOffset, target.byteLength).set(pageBytes);
        return target;
      }
      return crypto.getRandomValues(target);
    },
  });
  const requests: Promise<AzureMonitorEnvelope[]>[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((_input, init) => {
    requests.push(decodeRequest(init));
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  vi.stubGlobal("fetch", withoutSdkStats(fetch));
  let pageReady!: () => void;
  const emitted = new Promise<void>((resolve) => {
    pageReady = resolve;
  });

  handle = await useMicrosoftOpenTelemetry({
    ...pipeline.options,
    samplingPercentage: 25,
    azureMonitor: { connectionString },
    pageView: {
      applyCustomLogRecordData: () => {
        pageViewCreated = true;
        pageReady();
      },
    },
  });
  await emitted;
  trace.getTracer("sampling-integration").startSpan("page-child").end();
  logs.getLogger("sampling-integration").emit({ eventName: "page-log" });
  await handle.forceFlush();

  const envelopes = (await Promise.all(requests)).flat();
  const pageGroup = envelopes.filter(
    (envelope) => envelope.tags["ai.operation.id"] === pageTraceId,
  );
  expect(pageGroup.map((envelope) => envelope.data.baseType)).toEqual(
    expect.arrayContaining(["PageViewData", "RemoteDependencyData", "EventData"]),
  );
  expect(pageGroup).not.toHaveLength(0);
  expect(pageGroup.every((envelope) => envelope.sampleRate === 25)).toBe(true);
  const callerLog = pipeline.logExporter
    .getFinishedLogRecords()
    .find((record) => record.eventName === "page-log");
  expect(callerLog).toBeDefined();
  expect(callerLog?.attributes[AZURE_MONITOR_SAMPLE_RATE]).toBeUndefined();
});

it.each([undefined, 50])(
  "exports attributes added by caller log processors to Azure Monitor (sampling %s)",
  async (samplingPercentage) => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const requests: Promise<AzureMonitorEnvelope[]>[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((_input, init) => {
      requests.push(decodeRequest(init));
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    vi.stubGlobal("fetch", withoutSdkStats(fetch));
    const enrich: LogRecordProcessor = {
      onEmit: (record) => record.setAttribute("app.tenant", "contoso"),
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    };

    handle = await useMicrosoftOpenTelemetry({
      ...(samplingPercentage === undefined ? {} : { samplingPercentage }),
      azureMonitor: { connectionString },
      logRecordProcessors: [enrich],
      spanProcessors: [],
      pageView: { enabled: false },
    });
    logs.getLogger("sampling-integration").emit({ eventName: "enriched-log" });
    await handle.forceFlush();

    const envelopes = (await Promise.all(requests)).flat();
    const event = envelopes.find((envelope) => envelope.data.baseType === "EventData");
    expect(event?.data.baseData?.["properties"]).toEqual(
      expect.objectContaining({ "app.tenant": "contoso" }),
    );
  },
);

it("rejects an unsampled page group only from Azure Monitor log export", async () => {
  const pipeline = createInMemoryPipeline();
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", withoutSdkStats(fetch));
  let pageReady!: () => void;
  const emitted = new Promise<void>((resolve) => {
    pageReady = resolve;
  });

  handle = await useMicrosoftOpenTelemetry({
    ...pipeline.options,
    samplingPercentage: 0,
    azureMonitor: { connectionString },
    pageView: { applyCustomLogRecordData: () => pageReady() },
  });
  await emitted;
  trace.getTracer("sampling-integration").startSpan("rejected-child").end();
  logs.getLogger("sampling-integration").emit({ eventName: "caller-visible-log" });
  await handle.forceFlush();

  expect(fetch).not.toHaveBeenCalled();
  expect(pipeline.spanExporter.getFinishedSpans()).toEqual([]);
  expect(pipeline.logExporter.getFinishedLogRecords().map((record) => record.eventName)).toEqual(
    expect.arrayContaining(["browser.page_view", "caller-visible-log"]),
  );
});

it("samples unrelated root trace IDs at approximately the configured percentage", async () => {
  const pipeline = createInMemoryPipeline();
  handle = await useMicrosoftOpenTelemetry({
    ...pipeline.options,
    samplingPercentage: 25,
    pageView: { enabled: false },
  });

  for (let index = 0; index < 1_000; index++) {
    trace.getTracer("sampling-distribution").startSpan(`root-${index}`).end();
  }
  await handle.forceFlush();

  const sampled = pipeline.spanExporter.getFinishedSpans();
  expect(sampled.length).toBeGreaterThan(180);
  expect(sampled.length).toBeLessThan(320);
  expect(sampled.every((span) => getSamplingScore(span.spanContext().traceId) < 25)).toBe(true);
});
