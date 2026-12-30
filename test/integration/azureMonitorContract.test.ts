// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { SpanKind, logs, trace } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { expect, inject, it, onTestFinished, vi } from "vitest";
import {
  useMicrosoftOpenTelemetry,
  type MicrosoftOpenTelemetryBrowserOptions,
} from "../../src/index.js";
import { getInstrumentations } from "../../src/instrumentation/browserInstrumentation/index.js";
import { assertAzureMonitorEnvelope, TEST_INSTRUMENTATION_KEY } from "../fixtures/azureMonitor.js";
import { withoutSdkStats } from "../fixtures/sdkStats.js";
import type { AzureMonitorEnvelope } from "../../src/exporter/telemetryModels.js";

const application = new URL("/dependency", inject("redirectEndpoint"));
const commonTags = {
  "ai.application.ver": "1.0.0",
  "ai.cloud.role": "contract-browser",
  "ai.cloud.roleInstance": "contract-instance",
  "ai.device.id": "browser",
  "ai.device.osVersion": "ContractOS1",
  "ai.device.type": "Browser",
  "ai.internal.sdkVersion": "<ai.internal.sdkVersion>",
  "ai.session.id": "contract-session",
  "ai.user.accountId": "contract-account",
  "ai.user.authUserId": "contract-authenticated-user",
  "ai.user.id": "contract-user",
};

// Compare the entire JSON object. Only replace known variable values, retaining their keys and
// types so a field moving, disappearing, or changing type still breaks the contract.
function stableEnvelope(envelope: AzureMonitorEnvelope) {
  const { baseData, baseType } = envelope.data;
  const volatileStrings = [
    "time",
    "id",
    "duration",
    "perfTotal",
    "networkConnect",
    "sentRequest",
    "receivedResponse",
    "domProcessing",
    "ai.operation.id",
    "ai.operation.parentId",
    "ai.internal.sdkVersion",
    "browser.web_vital.id",
  ];
  const name = "name" in baseData ? baseData.name : undefined;
  const timingEvent = name === "browser.navigation_timing" || name === "browser.resource_timing";
  const documentUrl = location.href.split("#")[0];
  const normalized = JSON.parse(
    JSON.stringify(envelope, (key, value: unknown) => {
      if (typeof value === "string") {
        if (volatileStrings.includes(key)) return `<${key}>`;
        return value
          .replace(documentUrl, "https://browser.test/document")
          .replace(application.origin, "http://127.0.0.1:1234")
          .replace(application.host, "127.0.0.1:1234");
      }
      if (typeof value === "number") {
        if (
          timingEvent &&
          key.startsWith("browser.") &&
          key !== "browser.navigation_timing.redirect_count"
        ) {
          return 0;
        }
        if (baseType === "MetricData" && ["value", "min", "max"].includes(key)) return 0;
        if (key === "browser.click.time_to_action") return 0;
      }
      return value;
    }),
  ) as AzureMonitorEnvelope;
  expect(normalized.tags).toMatchObject(commonTags);
  // Assert the shared tags once above instead of repeating them in every snapshot. Keep any
  // other tags in the snapshot so unexpected additions and correlation changes still fail.
  return {
    ...normalized,
    tags: Object.fromEntries(
      Object.entries(normalized.tags).filter(([key]) => !Object.hasOwn(commonTags, key)),
    ),
  };
}

async function start(options: MicrosoftOpenTelemetryBrowserOptions = {}) {
  const runId = crypto.randomUUID();
  const ingestionEndpoint = `${inject("ingestionEndpoint")}${runId}`;
  const captureUrl = `${new URL(ingestionEndpoint).origin}/captured?runId=${runId}`;
  const nativeFetch = globalThis.fetch.bind(globalThis);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(withoutSdkStats(nativeFetch));
  const telemetry = await useMicrosoftOpenTelemetry({
    resource: resourceFromAttributes({
      "service.name": "contract-browser",
      "service.instance.id": "contract-instance",
      "service.version": "1.0.0",
      "session.id": "contract-session",
      "enduser.pseudo.id": "contract-user",
      "user.id": "contract-authenticated-user",
      "user.account.id": "contract-account",
      "user_agent.os.name": "ContractOS",
      "user_agent.os.version": "1",
    }),
    pageView: { enabled: false },
    session: { enabled: false },
    userContext: { enabled: false },
    storage: { enabled: false },
    ...options,
    azureMonitor: {
      connectionString: `InstrumentationKey=${TEST_INSTRUMENTATION_KEY};IngestionEndpoint=${ingestionEndpoint}`,
      sdkStats: { enabled: false },
    },
  }).catch((error: unknown) => {
    fetchSpy.mockRestore();
    throw error;
  });
  onTestFinished(async () => {
    try {
      await telemetry.shutdown();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  return async (select: (envelope: AzureMonitorEnvelope) => boolean, count = 1) => {
    const captured = await vi.waitFor(
      async () => {
        await telemetry.forceFlush();
        const response = await nativeFetch(captureUrl);
        expect(response.ok).toBe(true);
        const records = (await response.json()) as unknown[];
        const matched = records
          .map((record) => {
            assertAzureMonitorEnvelope(record);
            return record;
          })
          .filter(select);
        expect(matched).toHaveLength(count);
        return matched;
      },
      { timeout: 5_000 },
    );
    return captured.map(stableEnvelope);
  };
}

function eventNamed(name: string) {
  return ({ data }: AzureMonitorEnvelope) => "name" in data.baseData && data.baseData.name === name;
}

const noHttp = { fetch: { enabled: false }, xhr: { enabled: false } };

it("exports document and SPA page views, document performance, and PageVisitTime", async () => {
  const originalUrl = location.href;
  const referrer = vi.spyOn(document, "referrer", "get").mockReturnValue("https://referrer.test/");
  onTestFinished(() => {
    referrer.mockRestore();
    if (location.href !== originalUrl) history.replaceState(history.state, "", originalUrl);
  });
  const capture = await start({
    pageView: {
      routeResolver: () => (location.hash === "#contract-route" ? "SPA route" : "Initial route"),
      sanitizeUrl: (url) =>
        new URL(url).origin === location.origin
          ? `https://browser.test/${new URL(url).hash === "#contract-route" ? "spa" : "initial"}`
          : url,
      autoTrackPageVisitTime: true,
    },
  });
  expect(await capture(({ data }) => data.baseType === "PageViewData")).toMatchSnapshot("document");
  expect(await capture(({ data }) => data.baseType === "PageviewPerformanceData")).toMatchSnapshot(
    "performance",
  );
  history.pushState(history.state, "", "#contract-route");
  expect(await capture(eventNamed("SPA route"))).toMatchSnapshot("SPA");
  expect(await capture(({ data }) => data.baseType === "MetricData")).toMatchSnapshot("visit");
  await capture(({ data }) => data.baseType === "PageviewPerformanceData");
});

it.each(["fetch", "xhr"] as const)("exports an HTTP dependency from %s", async (kind) => {
  const capture = await start({
    instrumentations: await getInstrumentations({
      ...noHttp,
      [kind]: { enabled: true },
      dependencies: { captureRequestHeaders: true, includeErrorStatusText: true },
    }),
  });
  const ok = application.href;
  const bad = `${ok}?status=404`;
  for (const url of [ok, bad]) {
    const status =
      kind === "fetch"
        ? (await fetch(url, { headers: { "x-test-context": "contract" } })).status
        : await new Promise<number>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.onload = () => resolve(xhr.status);
            xhr.onerror = reject;
            xhr.open("GET", url);
            xhr.setRequestHeader("x-test-context", "contract");
            xhr.send();
          });
    expect(status).toBe(url === ok ? 200 : 404);
  }
  const requests = await capture(({ data }) => data.baseType === "RemoteDependencyData", 2);
  expect(requests).toMatchSnapshot();
});

it("exports console and browser error records", async () => {
  const suppressExpectedError = (event: ErrorEvent) => {
    if (event.message === "contract browser error") event.preventDefault();
  };
  window.addEventListener("error", suppressExpectedError);
  onTestFinished(() => window.removeEventListener("error", suppressExpectedError));
  const capture = await start({
    instrumentations: await getInstrumentations({
      ...noHttp,
      console: { enabled: true, logMethods: ["warn"] },
      errors: { enabled: true },
    }),
  });
  console.warn("contract console warning");
  const error = new TypeError("contract browser error");
  error.stack =
    "TypeError: contract browser error\n    at checkout (https://browser.test/app.js:42:7)";
  window.dispatchEvent(new ErrorEvent("error", { error, message: error.message }));
  expect(await capture(({ data }) => data.baseType === "MessageData")).toMatchSnapshot("console");
  expect(await capture(({ data }) => data.baseType === "ExceptionData")).toMatchSnapshot("error");
});

it("exports raw navigation and document timing", async () => {
  const capture = await start({
    instrumentations: await getInstrumentations({
      ...noHttp,
      navigation: { enabled: true },
      navigationTiming: { enabled: true },
    }),
  });
  expect(await capture(({ data }) => data.baseType === "PageViewData")).toMatchSnapshot(
    "navigation",
  );
  expect(await capture(eventNamed("browser.navigation_timing"))).toMatchSnapshot("document timing");
});

it("exports resource timing for a browser request", async () => {
  const url = `${application.href}?contract-resource`;
  const capture = await start({
    instrumentations: await getInstrumentations({
      ...noHttp,
      resourceTiming: { enabled: true, initiatorTypes: ["fetch"], forceProcessingAfter: 0 },
    }),
  });
  await (await fetch(url)).text();
  const [record] = await capture(
    (record) =>
      eventNamed("browser.resource_timing")(record) &&
      record.data.baseData.properties?.["url.full"] === url,
  );
  const [entry] = performance.getEntriesByName(url, "resource") as (PerformanceResourceTiming & {
    renderBlockingStatus?: string;
  })[];
  const { baseData } = record.data;
  const { "browser.resource_timing.render_blocking_status": renderStatus, ...properties } =
    baseData.properties ?? {};
  expect(entry).toBeDefined();
  expect(renderStatus).toBe(entry.renderBlockingStatus);
  expect([
    { ...record, data: { ...record.data, baseData: { ...baseData, properties } } },
  ]).toMatchSnapshot();
});

it("exports a user action and a Click Analytics page action", async () => {
  const capture = await start({
    instrumentations: await getInstrumentations({
      ...noHttp,
      userAction: { enabled: true },
      clickAnalytics: {
        enabled: true,
        coreData: {
          pageName: "Contract page",
          pageType: "test",
          referrerUri: "https://referrer.test/",
          requestUri: "https://browser.test/checkout",
        },
        dataTags: { metaDataPrefix: "contract-" },
      },
    }),
  });
  const link = document.createElement("a");
  link.id = "contract-link";
  link.href = "https://browser.test/checkout/confirm";
  link.textContent = "Checkout";
  link.dataset.id = "checkout";
  link.dataset.otelAction = "confirm";
  link.addEventListener("click", (event) => event.preventDefault());
  document.body.append(link);
  onTestFinished(() => link.remove());
  link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 10, clientY: 20 }));
  link.click();
  expect(await capture(eventNamed("browser.user_action.click"))).toMatchSnapshot("user action");
  expect(await capture(eventNamed("browser.click"))).toMatchSnapshot("Click Analytics");
});

it("exports a TTFB measurement from Web Vitals", async () => {
  // Drive the real Web Vitals callback with known browser input so the snapshot also catches
  // unit changes and doesn't depend on a runner exposing navigation timing or navigation IDs.
  const getEntries = performance.getEntriesByType.bind(performance);
  const navigation = {
    name: "https://browser.test/document",
    entryType: "navigation",
    type: "navigate",
    responseStart: 42,
    activationStart: 0,
    navigationId: 7,
  } as PerformanceNavigationTiming;
  const timing = vi
    .spyOn(performance, "getEntriesByType")
    .mockImplementation((type) => (type === "navigation" ? [navigation] : getEntries(type)));
  onTestFinished(() => timing.mockRestore());
  const capture = await start({
    instrumentations: await getInstrumentations({ ...noHttp, webVitals: { enabled: true } }),
  });
  expect(
    await capture(
      (record) =>
        eventNamed("browser.web_vital")(record) &&
        record.data.baseData.properties?.["browser.web_vital.name"] === "ttfb",
    ),
  ).toMatchSnapshot();
});

it("exports manual traces, custom events, requests, and span events", async () => {
  const capture = await start();
  const logger = logs.getLogger("contract");
  const attributes = { tier: "checkout", attempts: 2 };
  logger.emit({ body: "contract trace", severityNumber: 9, attributes });
  logger.emit({ eventName: "contract.custom_event", body: "not a wire field", attributes });
  const span = trace.getTracer("contract").startSpan("contract request", { kind: SpanKind.SERVER });
  span.addEvent("contract span event", attributes);
  span.recordException({ name: "Error", message: "contract span exception" });
  span.end();
  const traces = await capture(({ data }) => data.baseType === "MessageData", 2);
  // The trace and log processors send separate requests, which can arrive in either order.
  const message = (record: AzureMonitorEnvelope) =>
    "message" in record.data.baseData ? record.data.baseData.message : "";
  expect(traces.sort((a, b) => message(a).localeCompare(message(b)))).toMatchSnapshot("traces");
  expect(await capture(eventNamed("contract.custom_event"))).toMatchSnapshot("event");
  expect(await capture(({ data }) => data.baseType === "RequestData")).toMatchSnapshot("request");
  expect(await capture(({ data }) => data.baseType === "ExceptionData")).toMatchSnapshot(
    "span exception",
  );
});
