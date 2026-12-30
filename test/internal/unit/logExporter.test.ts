// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import type { ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { beginUnloading, endUnloading } from "../../../src/exporter/common.js";
import {
  MAX_BEACON_BODY_SIZE,
  MAX_PENDING_KEEPALIVE_BODY_SIZE,
} from "../../../src/exporter/constants.js";
import type { SendPOSTFunction } from "../../../src/index.js";
import { AzureMonitorLogRecordExporter } from "../../../src/exporter/log.js";
import { createMockIngestionEndpoint } from "../../fixtures/azureMonitor.js";
import { installFakeClock } from "../../fixtures/clock.js";
import { createReadableLogRecord } from "../../fixtures/telemetry.js";

const connectionString =
  "InstrumentationKey=00000000-0000-0000-0000-000000000000;IngestionEndpoint=https://example.test";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function exportLogs(
  exporter: AzureMonitorLogRecordExporter,
  logs: ReadableLogRecord[],
): Promise<{ code: ExportResultCode }> {
  return new Promise((resolve) => exporter.export(logs, resolve));
}

function makePayloadAttributes(totalLength: number, fill: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (let remaining = totalLength, index = 0; remaining > 0; index++) {
    const length = Math.min(8 * 1024, remaining);
    attributes[`payload.${index}`] = fill.repeat(length);
    remaining -= length;
  }
  return attributes;
}

function totalPropertyLength(properties: Record<string, string> | undefined): number {
  return Object.values(properties ?? {}).reduce((total, value) => total + value.length, 0);
}

describe("AzureMonitorLogRecordExporter", () => {
  it("exports caller metric attachments without reading an incompatible distribution registry", async () => {
    const key = Symbol.for("@microsoft/opentelemetry-browser");
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    const readAttachments = vi.fn(() => {
      throw new Error("Foreign attachment registry");
    });
    const registry = {
      version: 3,
      get exceptionAttachments() {
        return readAttachments();
      },
    };
    Object.defineProperty(globalThis, key, { configurable: true, value: registry });
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", ingestion.fetch);
    const exporter = new AzureMonitorLogRecordExporter({
      connectionString: ingestion.connectionString,
    });
    try {
      expect(
        await exportLogs(exporter, [
          createReadableLogRecord({
            eventName: "browser.custom_metric",
            attributes: {
              "browser.custom_metric.name": "caller.metric",
              "browser.custom_metric.value": 42,
              exceptionLog: "caller logs",
              exceptionScripts: "[]",
            },
          }),
        ]),
      ).toEqual({ code: ExportResultCode.SUCCESS });
      expect(ingestion.requests[0].envelopes[0].data.baseData.properties).toEqual({
        exceptionLog: "caller logs",
        exceptionScripts: "[]",
      });
      expect(readAttachments).not.toHaveBeenCalled();
      expect(Reflect.get(globalThis, key)).toBe(registry);
    } finally {
      await exporter.shutdown();
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  it("isolates malformed metrics and exports repeated measurements without mutation or aggregation", async () => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", ingestion.fetch);
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {});
    const exporter = new AzureMonitorLogRecordExporter({
      connectionString: ingestion.connectionString,
    });
    const metric = (value: number) =>
      createReadableLogRecord({
        eventName: "browser.custom_metric",
        attributes: {
          "browser.custom_metric.name": "checkout.duration",
          "browser.custom_metric.value": value,
        },
      });
    const records = [
      metric(0),
      metric(NaN),
      metric(-42.5),
      createReadableLogRecord({ body: "ordinary log" }),
    ];
    const original = records.map((record) => ({ ...record.attributes }));
    try {
      expect(await exportLogs(exporter, records)).toEqual({ code: ExportResultCode.SUCCESS });
      const envelopes = ingestion.requests.flatMap((request) => request.envelopes);
      expect(envelopes.map((envelope) => envelope.data.baseType)).toEqual([
        "MetricData",
        "MetricData",
        "MessageData",
      ]);
      expect(envelopes.slice(0, 2).map((envelope) => envelope.data.baseData)).toEqual([
        { ver: 2, metrics: [{ name: "checkout.duration", kind: 0, value: 0 }] },
        { ver: 2, metrics: [{ name: "checkout.duration", kind: 0, value: -42.5 }] },
      ]);
      expect(warn).toHaveBeenCalledExactlyOnceWith("Custom metric dropped; invalid fields.");
      expect(records.map((record) => record.attributes)).toEqual(original);
      ingestion.requests.splice(0);
      expect(await exportLogs(exporter, [metric(Infinity)])).toEqual({
        code: ExportResultCode.SUCCESS,
      });
      expect(ingestion.requests).toEqual([]);
    } finally {
      await exporter.shutdown();
    }
  });

  it("exports supplied totals and string dimensions while isolating invalid aggregates", async () => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", ingestion.fetch);
    vi.spyOn(diag, "warn").mockImplementation(() => {});
    const exporter = new AzureMonitorLogRecordExporter({
      connectionString: ingestion.connectionString,
    });
    const attributes = {
      "browser.custom_metric.name": "batch.total",
      "browser.custom_metric.value": 100,
      "browser.custom_metric.sample_count": 4,
      "browser.custom_metric.min": 10,
      "browser.custom_metric.max": 40,
      items: 2,
    };
    try {
      expect(
        await exportLogs(exporter, [
          createReadableLogRecord({
            eventName: "browser.custom_metric",
            attributes: { ...attributes, "browser.custom_metric.sample_count": 0 },
          }),
          createReadableLogRecord({
            eventName: "browser.custom_metric",
            attributes: {
              ...attributes,
              "browser.custom_metric.value": 20,
              "browser.custom_metric.sample_count": 1,
              "browser.custom_metric.min": 10,
              "browser.custom_metric.max": 30,
            },
          }),
          createReadableLogRecord({
            eventName: "browser.custom_metric",
            attributes: {
              ...attributes,
              "browser.custom_metric.value": 60,
              "browser.custom_metric.sample_count": 2,
            },
          }),
          createReadableLogRecord({ eventName: "browser.custom_metric", attributes }),
          createReadableLogRecord({ body: "valid sibling", attributes: { items: 2 } }),
        ]),
      ).toEqual({ code: ExportResultCode.SUCCESS });
      const envelopes = ingestion.requests.flatMap((request) => request.envelopes);
      expect(envelopes.map((envelope) => envelope.data.baseType)).toEqual([
        "MetricData",
        "MessageData",
      ]);
      expect(envelopes[0].data.baseData).toEqual({
        ver: 2,
        metrics: [{ name: "batch.total", kind: 0, value: 100, count: 4, min: 10, max: 40 }],
        properties: { items: "2" },
      });
      expect(envelopes[0].data.baseData).not.toHaveProperty("measurements");
      expect(envelopes[1].data.baseData.measurements).toEqual({ items: 2 });
    } finally {
      await exporter.shutdown();
    }
  });

  it("falls back to HTTPS instead of exporting logs to a non-loopback HTTP endpoint", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const exporter = new AzureMonitorLogRecordExporter({
      connectionString:
        "InstrumentationKey=00000000-0000-0000-0000-000000000000;" +
        "IngestionEndpoint=http://example.test",
    });

    try {
      const result = await new Promise<{ code: ExportResultCode }>((resolve) => {
        exporter.export([createReadableLogRecord()], resolve);
      });
      expect(result).toEqual({ code: ExportResultCode.SUCCESS });
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0][0]).toBe("https://dc.services.visualstudio.com/v2/track");
    } finally {
      await exporter.shutdown();
    }
  });

  it("maps and exports log records", async () => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", ingestion.fetch);
    const exporter = new AzureMonitorLogRecordExporter({
      connectionString: ingestion.connectionString,
      corsPolicy: "cross-origin",
      customHeaders: [{ header: "X-Route", value: "logs" }],
    });

    try {
      const result = await new Promise<{ code: ExportResultCode }>((resolve) => {
        exporter.export([createReadableLogRecord({ body: "checkout completed" })], resolve);
      });
      await exporter.forceFlush();
      expect(result).toEqual({ code: ExportResultCode.SUCCESS });
      expect(ingestion.fetch).toHaveBeenCalledOnce();
      expect(ingestion.requests[0].request.headers.get("x-route")).toBe("logs");
      expect(ingestion.requests[0].request.headers.get("x-set-cross-origin-resource-policy")).toBe(
        "cross-origin",
      );
      expect(ingestion.requests[0].envelopes[0]).toMatchObject({
        data: { baseType: "MessageData", baseData: { message: "checkout completed" } },
      });
    } finally {
      await exporter.shutdown();
    }
  });

  it.each([undefined, false, true])(
    "wires the log POST override and prefers native transport unless forced: %s",
    async (alwaysUseXhrOverride) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null));
      vi.stubGlobal("fetch", fetch);
      const sendPOST = vi.fn<SendPOSTFunction>((_payload, complete) => complete(200, {}, ""));
      const exporter = new AzureMonitorLogRecordExporter({
        connectionString,
        httpXHROverride: { sendPOST },
        alwaysUseXhrOverride,
        corsPolicy: "cross-origin",
        customHeaders: [{ header: "X-Route", value: "logs" }],
      });
      try {
        await expect(
          exportLogs(exporter, [createReadableLogRecord({ body: "checkout completed" })]),
        ).resolves.toEqual({ code: ExportResultCode.SUCCESS });
        expect(fetch).toHaveBeenCalledTimes(alwaysUseXhrOverride ? 0 : 1);
        expect(sendPOST).toHaveBeenCalledTimes(alwaysUseXhrOverride ? 1 : 0);
        if (alwaysUseXhrOverride) {
          const [payload, complete, sync] = sendPOST.mock.calls[0];
          expect(payload).toEqual({
            urlString: "https://example.test/v2/track",
            data: expect.any(String),
            headers: {
              "content-type": "application/json",
              "x-route": "logs",
              "x-set-cross-origin-resource-policy": "cross-origin",
            },
            disableXhrSync: false,
            disableFetchKeepAlive: false,
          });
          expect(complete).toBeTypeOf("function");
          expect(sync).toBe(false);
          expect(
            JSON.parse(
              typeof payload.data === "string"
                ? payload.data
                : new TextDecoder().decode(payload.data),
            ),
          ).toMatchObject([
            {
              name: "Microsoft.ApplicationInsights.Message",
              iKey: "00000000-0000-0000-0000-000000000000",
              data: { baseType: "MessageData", baseData: { message: "checkout completed" } },
            },
          ]);
        }
      } finally {
        await exporter.shutdown();
      }
    },
  );

  it.each(["forceFlush", "shutdown"] as const)(
    "settles %s promptly when ingestion requests a day-long retry delay",
    async (method) => {
      const clock = installFakeClock();
      vi.stubGlobal("CompressionStream", undefined);
      vi.spyOn(Response.prototype, "text").mockResolvedValue("");
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(
          new Response(null, { status: 503, headers: { "retry-after": "86400" } }),
        );
      vi.stubGlobal("fetch", fetch);
      const exporter = new AzureMonitorLogRecordExporter({ connectionString });
      const callback = vi.fn();
      const finished = vi.fn();

      exporter.export([createReadableLogRecord()], callback);
      const lifecycle = exporter[method]().then(finished);
      await clock.advance(1_500);

      expect(fetch).toHaveBeenCalledOnce();
      expect(finished).toHaveBeenCalledOnce();
      expect(callback).toHaveBeenCalledExactlyOnceWith({
        code: ExportResultCode.FAILED,
        error: expect.objectContaining({ message: expect.stringContaining("retry-wait budget") }),
      });
      await lifecycle;
      expect(vi.getTimerCount()).toBe(0);
      await exporter.shutdown();
    },
  );

  it("exports page-view and performance envelopes from one log record", async () => {
    const ingestion = createMockIngestionEndpoint();
    vi.stubGlobal("fetch", ingestion.fetch);
    const exporter = new AzureMonitorLogRecordExporter({
      connectionString: ingestion.connectionString,
    });
    const log = createReadableLogRecord({
      eventName: "browser.page_view",
      attributes: {
        "browser.page_view.name": "Cart",
        "browser.page_view.performance.total": 170,
        "browser.page_view.performance.network_connect": 20,
        "browser.page_view.performance.sent_request": 50,
        "browser.page_view.performance.received_response": 30,
        "browser.page_view.performance.dom_processing": 70,
      },
    });

    try {
      const result = await new Promise<{ code: ExportResultCode }>((resolve) => {
        exporter.export([log], resolve);
      });
      await exporter.forceFlush();
      expect(result).toEqual({ code: ExportResultCode.SUCCESS });
      expect(ingestion.requests[0].envelopes.map((envelope) => envelope.data.baseType)).toEqual([
        "PageViewData",
        "PageviewPerformanceData",
      ]);
    } finally {
      await exporter.shutdown();
    }
  });

  it("delivers a fitting subset when required unload data exceeds the beacon limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("page unloading");
    });
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorLogRecordExporter({ connectionString });
    beginUnloading();

    try {
      await expect(
        exportLogs(exporter, [
          createReadableLogRecord({
            eventName: "exception",
            attributes: {
              "exception.message": "m".repeat(25 * 1024),
              "exception.stacktrace": "s".repeat(25 * 1024),
              marker: "first",
            },
          }),
          createReadableLogRecord({ body: "x".repeat(20 * 1024) }),
          createReadableLogRecord({ body: "small", attributes: { marker: "last" } }),
        ]),
      ).resolves.toMatchObject({
        code: ExportResultCode.FAILED,
        error: expect.objectContaining({ message: expect.stringContaining("sent 2 of 3") }),
      });
      expect(fetch).toHaveBeenCalledOnce();
      expect(sendBeacon).toHaveBeenCalledOnce();
      const body = (fetch.mock.calls[0]?.[1] as RequestInit).body as Uint8Array<ArrayBuffer>;
      expect(body.byteLength).toBeLessThanOrEqual(MAX_PENDING_KEEPALIVE_BODY_SIZE);
      const envelopes = JSON.parse(new TextDecoder().decode(body)) as Array<{
        data: {
          baseType: string;
          baseData: { message?: string; properties?: Record<string, string> };
        };
      }>;
      expect(envelopes).toHaveLength(2);
      expect(envelopes[0]?.data.baseType).toBe("ExceptionData");
      expect(envelopes[0]?.data.baseData.properties?.marker).toBe("first");
      expect(envelopes[1]?.data.baseData.message).toBe("small");
      expect(envelopes[1]?.data.baseData.properties?.marker).toBe("last");
    } finally {
      endUnloading();
    }
  });

  it("preserves a core exception above the keepalive limit for beacon delivery", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorLogRecordExporter({ connectionString });
    beginUnloading();

    try {
      await expect(
        exportLogs(exporter, [
          createReadableLogRecord({
            eventName: "exception",
            attributes: {
              "exception.message": "m".repeat(32 * 1024),
              "exception.stacktrace": "s".repeat(32 * 1024),
            },
          }),
        ]),
      ).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      expect(fetch).not.toHaveBeenCalled();
      expect(sendBeacon).toHaveBeenCalledOnce();
      const body = sendBeacon.mock.calls[0][1] as Blob;
      expect(body.size).toBeGreaterThan(MAX_PENDING_KEEPALIVE_BODY_SIZE);
      expect(body.size).toBeLessThanOrEqual(MAX_BEACON_BODY_SIZE);
    } finally {
      endUnloading();
    }
  });

  it("preserves custom fields when the unload batch fits the beacon limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorLogRecordExporter({ connectionString });
    const attributes = makePayloadAttributes(60 * 1024, "x");
    beginUnloading();

    try {
      await expect(
        exportLogs(exporter, [createReadableLogRecord({ attributes })]),
      ).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      expect(fetch).not.toHaveBeenCalled();
      expect(sendBeacon).toHaveBeenCalledOnce();
      const body = sendBeacon.mock.calls[0][1] as Blob;
      expect(body.size).toBeGreaterThan(MAX_PENDING_KEEPALIVE_BODY_SIZE);
      expect(body.size).toBeLessThanOrEqual(MAX_BEACON_BODY_SIZE);
      const envelopes = JSON.parse(await body.text()) as Array<{
        data: { baseData: { properties?: Record<string, string> } };
      }>;
      expect(envelopes[0]?.data.baseData.properties).toEqual(attributes);
    } finally {
      endUnloading();
    }
  });

  it("fits optional unload data to the beacon limit instead of the keepalive limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorLogRecordExporter({ connectionString });
    const attributes = Object.fromEntries(
      Array.from({ length: 16 }, (_, index) => [`payload${index}`, "x".repeat(4 * 1024)]),
    );
    beginUnloading();

    try {
      await expect(
        exportLogs(exporter, [createReadableLogRecord({ attributes })]),
      ).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      expect(fetch).not.toHaveBeenCalled();
      expect(sendBeacon).toHaveBeenCalledOnce();
      const body = sendBeacon.mock.calls[0][1] as Blob;
      expect(body.size).toBeGreaterThan(MAX_PENDING_KEEPALIVE_BODY_SIZE);
      expect(body.size).toBeLessThanOrEqual(MAX_BEACON_BODY_SIZE);
      const envelopes = JSON.parse(await body.text()) as Array<{
        data: { baseData: { properties?: Record<string, string> } };
      }>;
      expect(Object.keys(envelopes[0]?.data.baseData.properties ?? {})).toHaveLength(15);
    } finally {
      endUnloading();
    }
  });

  it("removes oversized custom fields before unload delivery", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("page unloading");
    });
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorLogRecordExporter({ connectionString });
    beginUnloading();

    try {
      await expect(
        exportLogs(exporter, [
          createReadableLogRecord({
            eventName: "exception",
            attributes: {
              "exception.message": "Large custom field",
              "exception.stacktrace": "Error\n    at checkout (https://example.test/app.js:42:7)",
              ...makePayloadAttributes(MAX_BEACON_BODY_SIZE, "x"),
            },
          }),
        ]),
      ).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      expect(sendBeacon).toHaveBeenCalledOnce();
      const body = sendBeacon.mock.calls[0][1] as Blob;
      expect(body.size).toBeLessThanOrEqual(MAX_BEACON_BODY_SIZE);
      const envelopes = JSON.parse(await body.text()) as Array<{
        data: {
          baseData: {
            exceptions: Array<{
              message: string;
              stack?: string;
              parsedStack?: unknown[];
            }>;
            properties?: Record<string, string>;
          };
        };
      }>;
      expect(totalPropertyLength(envelopes[0]?.data.baseData.properties)).toBeLessThan(
        MAX_BEACON_BODY_SIZE,
      );
      expect(envelopes[0]?.data.baseData.exceptions[0]).toMatchObject({
        message: "Large custom field",
        stack: "Error\n    at checkout (https://example.test/app.js:42:7)",
        parsedStack: [expect.objectContaining({ method: "checkout", line: 42 })],
      });
    } finally {
      endUnloading();
    }
  });

  it("removes custom fields to fit the aggregate unload limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new TypeError("page unloading");
    });
    vi.stubGlobal("fetch", fetch);
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    const exporter = new AzureMonitorLogRecordExporter({ connectionString });
    beginUnloading();

    try {
      await expect(
        exportLogs(exporter, [
          createReadableLogRecord({ attributes: makePayloadAttributes(40 * 1024, "a") }),
          createReadableLogRecord({ attributes: makePayloadAttributes(40 * 1024, "b") }),
        ]),
      ).resolves.toEqual({ code: ExportResultCode.SUCCESS });
      expect(fetch).toHaveBeenCalledOnce();
      expect(sendBeacon).toHaveBeenCalledOnce();
      const body = sendBeacon.mock.calls[0]?.[1] as Blob;
      expect(body.size).toBeLessThanOrEqual(MAX_PENDING_KEEPALIVE_BODY_SIZE);
      const envelopes = JSON.parse(await body.text()) as Array<{
        data: { baseData: { properties?: Record<string, string> } };
      }>;
      expect(envelopes).toHaveLength(2);
      const retainedLengths = envelopes
        .map((envelope) => totalPropertyLength(envelope.data.baseData.properties))
        .sort((left, right) => left - right);
      expect(retainedLengths).toEqual([16 * 1024, 40 * 1024]);
      const retainedProperties = envelopes.flatMap((envelope) =>
        Object.values(envelope.data.baseData.properties ?? {}),
      );
      expect(retainedProperties.every((value) => value.length <= 8 * 1024)).toBe(true);
    } finally {
      endUnloading();
    }
  });
});
