// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_BEACON_BODY_SIZE,
  MAX_FLUSH_WAIT_MS,
  MAX_RETRY_WAIT_MS,
} from "../../../src/exporter/constants.js";
import { Sender } from "../../../src/exporter/sender.js";
import type { IngestionRequestSettings } from "../../../src/exporter/requestSettings.js";
import type {
  IPayloadData,
  IXHROverride,
  OnCompleteCallback,
  SendPOSTFunction,
} from "../../../src/index.js";
import type { AzureMonitorEnvelope } from "../../../src/exporter/telemetryModels.js";
import { installFakeClock } from "../../fixtures/clock.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Sender", () => {
  it.each([false, true])(
    "keeps in-flight settings and reads updates on later attempts (unloading: %s)",
    async (unloading) => {
      let complete!: OnCompleteCallback;
      const first = vi.fn<SendPOSTFunction>((_payload, callback) => {
        complete = callback;
      });
      const second = vi.fn<SendPOSTFunction>((_payload, callback) => callback(200, {}));
      let settings: IngestionRequestSettings = {
        disableBeacon: false,
        httpXHROverride: { sendPOST: first },
        alwaysUseXhrOverride: true,
        customHeaders: { "x-route": "first" },
        corsPolicy: "same-site",
      };
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        fetch,
        readRequestSettings: () => settings,
      });
      const request = {
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
        unloading,
      };
      try {
        const pending = sender.send(request);
        await vi.waitFor(() => expect(first).toHaveBeenCalledOnce());
        settings = {
          disableBeacon: false,
          httpXHROverride: { sendPOST: second },
          alwaysUseXhrOverride: true,
          customHeaders: { "x-route": "second" },
        };
        await sender.send(request);
        expect(second).toHaveBeenCalledOnce();
        expect(second.mock.calls[0][0].headers).toEqual({
          "content-type": "application/json",
          "x-route": "second",
        });
        expect(first.mock.calls[0][0].headers).toEqual({
          "content-type": "application/json",
          "x-route": "first",
          "x-set-cross-origin-resource-policy": "same-site",
        });
        complete(200, {});
        await pending;
        settings = { disableBeacon: false };
        await sender.send(request);
        expect(fetch).toHaveBeenCalledOnce();
        expect(fetch.mock.calls[0][1]?.headers).toEqual({ "content-type": "application/json" });
      } finally {
        sender.dispose();
      }
    },
  );

  it("uses committed settings when a retry starts without resetting retry policy", async () => {
    let settings: IngestionRequestSettings = {
      disableBeacon: false,
      customHeaders: { "x-route": "first" },
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 503 }));
    const sendPOST = vi.fn<SendPOSTFunction>((_payload, complete) => complete(200, {}));
    const delay = vi.fn(async () => {
      settings = {
        disableBeacon: false,
        httpXHROverride: { sendPOST },
        alwaysUseXhrOverride: true,
        corsPolicy: "cross-origin",
        customHeaders: { "x-route": "retry" },
      };
    });
    const sender = new Sender({
      endpoint: "https://example.test/v2/track",
      fetch,
      delay,
      readRequestSettings: () => settings,
    });
    try {
      await expect(
        sender.send({ body: new Uint8Array(), contentType: "application/json" }),
      ).resolves.toMatchObject({ transport: "override", statusCode: 200 });
      expect(fetch).toHaveBeenCalledOnce();
      expect(delay).toHaveBeenCalledOnce();
      expect(sendPOST).toHaveBeenCalledOnce();
      expect(sendPOST.mock.calls[0][0].headers).toEqual({
        "content-type": "application/json",
        "x-route": "retry",
        "x-set-cross-origin-resource-policy": "cross-origin",
      });
    } finally {
      sender.dispose();
    }
  });

  it.each([false, true])(
    "prefers native transports by default (unloading: %s)",
    async (unloading) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
      const sendPOST = vi.fn<SendPOSTFunction>();
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        fetch,
        httpXHROverride: { sendPOST },
      });
      try {
        await expect(
          sender.send({ body: new Uint8Array(), contentType: "application/json", unloading }),
        ).resolves.toMatchObject({ transport: "fetch" });
        expect(fetch).toHaveBeenCalledOnce();
        expect(sendPOST).not.toHaveBeenCalled();
      } finally {
        sender.dispose();
      }
    },
  );

  it.each([false, true])(
    "forces the captured override and receiver without native fallbacks (unloading: %s)",
    async (unloading) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const beacon = vi.fn<typeof navigator.sendBeacon>();
      const sendPOST = vi.fn<SendPOSTFunction>(function (
        this: IXHROverride,
        payload,
        complete,
        sync,
      ) {
        expect(this).toBe(override);
        expect(sync).toBe(unloading);
        expect(payload.urlString).toBe("https://example.test/v2/track");
        expect(payload.data).toBe("telemetry ✓");
        expect(payload).not.toHaveProperty("timeout");
        expect(payload.disableXhrSync).toBe(false);
        expect(payload.disableFetchKeepAlive).toBe(false);
        expect(payload.headers).toEqual({
          "content-type": "application/json",
          "x-route": "captured",
          "x-set-cross-origin-resource-policy": "same-site",
        });
        complete(200, { "Retry-After": "2" }, "accepted");
        complete(500, {}, "duplicate ignored");
        throw new Error("throw after completion is ignored");
      });
      const override = { sendPOST };
      const options = {
        endpoint: "https://example.test/v2/track",
        fetch,
        sendBeacon: beacon,
        httpXHROverride: override,
        alwaysUseXhrOverride: true,
        corsPolicy: "same-site" as const,
        customHeaders: [{ header: "X-Route", value: "captured" }],
      };
      const sender = new Sender(options);
      override.sendPOST = vi.fn();
      options.alwaysUseXhrOverride = false;
      const body = new TextEncoder().encode("telemetry ✓");
      const dispatched = vi.fn();
      try {
        await expect(
          sender.send({ body, contentType: "application/json", unloading, onDispatch: dispatched }),
        ).resolves.toEqual({
          transport: "override",
          statusCode: 200,
          result: "accepted",
          retryAfterMs: 2000,
        });
        expect(sendPOST).toHaveBeenCalledOnce();
        expect(fetch).not.toHaveBeenCalled();
        expect(beacon).not.toHaveBeenCalled();
        // Invoking arbitrary customer code is not proof the browser accepted an unload request.
        expect(dispatched).not.toHaveBeenCalled();
      } finally {
        sender.dispose();
      }
    },
  );

  it.each([undefined, null, {}, { sendPOST: true }])(
    "ignores invalid override %j even when forced",
    async (httpXHROverride) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        fetch,
        httpXHROverride: httpXHROverride as unknown as IXHROverride,
        alwaysUseXhrOverride: true,
      });
      try {
        await sender.send({ body: new Uint8Array(), contentType: "application/json" });
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        sender.dispose();
      }
    },
  );

  it.each([false, true])(
    "uses the override when native transports are unavailable (unloading: %s)",
    async (unloading) => {
      vi.stubGlobal("fetch", undefined);
      const sendPOST = vi.fn<SendPOSTFunction>((_payload, complete) => complete(204, {}));
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        disableBeacon: true,
        httpXHROverride: { sendPOST },
      });
      try {
        await expect(
          sender.send({ body: new Uint8Array(), contentType: "application/json", unloading }),
        ).resolves.toMatchObject({ transport: "override", statusCode: 204 });
        expect(sendPOST.mock.calls[0][2]).toBe(unloading);
        expect(sendPOST.mock.calls[0][0].disableFetchKeepAlive).toBe(true);
      } finally {
        sender.dispose();
      }
    },
  );

  it("reports unavailable Fetch keepalive without changing native selection", async () => {
    vi.stubGlobal("Request", class Request {});
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
    const sendPOST = vi.fn<SendPOSTFunction>((_payload, complete) => complete(200, {}));
    const sender = new Sender({
      endpoint: "https://example.test/v2/track",
      fetch,
      httpXHROverride: { sendPOST },
      alwaysUseXhrOverride: true,
    });
    try {
      await sender.send({ body: new Uint8Array(), contentType: "application/json" });
      expect(sendPOST.mock.calls[0][0].disableFetchKeepAlive).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      sender.dispose();
    }
  });

  it("prefers available Beacon over an unforced override when Fetch is unavailable", async () => {
    vi.stubGlobal("fetch", undefined);
    const sendPOST = vi.fn<SendPOSTFunction>();
    const sendBeacon = vi.fn<typeof navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2/track",
      sendBeacon,
      httpXHROverride: { sendPOST },
    });
    try {
      await expect(
        sender.send({ body: new Uint8Array(), contentType: "application/json", unloading: true }),
      ).resolves.toEqual({ transport: "beacon" });
      expect(sendPOST).not.toHaveBeenCalled();
    } finally {
      sender.dispose();
    }
  });

  it("does not consume native keepalive capacity for forced overrides", async () => {
    const complete: OnCompleteCallback[] = [];
    const sendPOST: SendPOSTFunction = (_payload, callback) => {
      complete.push(callback);
    };
    const sender = new Sender({
      endpoint: "https://example.test/v2/track",
      httpXHROverride: { sendPOST },
      alwaysUseXhrOverride: true,
    });
    const nativeFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
    const native = new Sender({ endpoint: "https://example.test/v2/track", fetch: nativeFetch });
    const request = {
      body: new Uint8Array(60 * 1024),
      contentType: "application/json",
      unloading: true,
    };
    const pending = sender.send(request);
    try {
      await native.send(request);
      expect(nativeFetch.mock.calls[0][1]?.keepalive).toBe(true);
      complete[0](200, {});
      await pending;
    } finally {
      complete[0](200, {});
      await pending;
      sender.dispose();
      native.dispose();
    }
  });

  it("preserves compression and custom-header exclusions in override payloads", async () => {
    const payloads: IPayloadData[] = [];
    const sender = new Sender({
      endpoint: "https://dc.services.visualstudio.com/v2/track",
      alwaysUseXhrOverride: true,
      corsPolicy: "cross-origin",
      customHeaders: [{ header: "X-Route", value: "excluded" }],
      httpXHROverride: {
        sendPOST(payload, complete) {
          payloads.push(payload);
          complete(200, {});
        },
      },
    });
    const body = new TextEncoder().encode("telemetry");
    try {
      await sender.send({ body, contentType: "application/json" });
      await expect(decompress(payloads[0].data as Uint8Array<ArrayBuffer>)).resolves.toEqual(body);
      expect(payloads[0].headers).toEqual({
        "content-type": "application/json",
        "content-encoding": "gzip",
        "x-set-cross-origin-resource-policy": "cross-origin",
      });
      await sender.send({ body, contentType: "application/json", unloading: true });
      expect(payloads[1].data).toBe("telemetry");
      expect(payloads[1].headers).not.toHaveProperty("content-encoding");
      vi.stubGlobal("CompressionStream", undefined);
      await sender.send({ body, contentType: "application/json" });
      expect(payloads[2].data).toBe("telemetry");
      expect(payloads[2].headers).not.toHaveProperty("content-encoding");
    } finally {
      sender.dispose();
    }
  });

  it.each(["throw", "reject"])(
    "propagates override %s failures without native fallback",
    async (failure) => {
      const error = new Error("custom failure");
      const fetch = vi.fn<typeof globalThis.fetch>();
      const sendBeacon = vi.fn<typeof navigator.sendBeacon>();
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        fetch,
        sendBeacon,
        alwaysUseXhrOverride: true,
        httpXHROverride: {
          sendPOST() {
            if (failure === "throw") throw error;
            return Promise.reject(error);
          },
        },
      });
      try {
        await expect(
          sender.send({ body: new Uint8Array(), contentType: "application/json", unloading: true }),
        ).rejects.toBe(error);
        expect(fetch).not.toHaveBeenCalled();
        expect(sendBeacon).not.toHaveBeenCalled();
      } finally {
        sender.dispose();
      }
    },
  );

  it.each([false, true])(
    "waits beyond the flush deadline for a custom callback (aborted: %s)",
    async (aborted) => {
      const clock = installFakeClock();
      let complete!: OnCompleteCallback;
      const controller = new AbortController();
      const response = vi.fn();
      const settled = vi.fn();
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        alwaysUseXhrOverride: true,
        httpXHROverride: {
          sendPOST(payload, callback) {
            expect(payload).not.toHaveProperty("timeout");
            complete = callback;
            return Promise.resolve(true);
          },
        },
      });
      const pending = sender
        .send({
          body: new Uint8Array(),
          contentType: "application/json",
          signal: controller.signal,
          onResponse: response,
        })
        .then(settled, settled);
      try {
        await clock.advance(MAX_FLUSH_WAIT_MS * 2);
        expect(complete).toBeTypeOf("function");
        expect(settled).not.toHaveBeenCalled();
        expect(response).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        if (aborted) controller.abort();
        else complete(200, {}, "accepted");
        await pending;
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          aborted
            ? expect.objectContaining({ name: "AbortError" })
            : { transport: "override", statusCode: 200, result: "accepted" },
        );
        complete(200, {});
        expect(response).toHaveBeenCalledTimes(aborted ? 0 : 1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        sender.dispose();
      }
    },
  );

  it("feeds network failures, partial success and response headers into the retry pipeline", async () => {
    const envelopes = [{ name: "accepted" }, { name: "retried" }] as AzureMonitorEnvelope[];
    const payloads: IPayloadData[] = [];
    const partial = vi.fn();
    const delay = vi.fn(async () => {});
    const sendPOST = vi.fn<SendPOSTFunction>((payload, complete) => {
      payloads.push(payload);
      if (payloads.length === 1) complete(0, {});
      else if (payloads.length === 2)
        complete(
          206,
          {},
          JSON.stringify({
            itemsReceived: 2,
            itemsAccepted: 1,
            errors: [{ index: 1, statusCode: 503, message: "retry" }],
          }),
        );
      else complete(200, {}, "done");
    });
    const sender = new Sender({
      endpoint: "https://example.test/v2/track",
      alwaysUseXhrOverride: true,
      httpXHROverride: { sendPOST },
      delay,
      random: () => 0,
    });
    try {
      await expect(
        sender.send({
          body: new TextEncoder().encode(JSON.stringify(envelopes)),
          envelopes,
          contentType: "application/json",
          onPartial: partial,
        }),
      ).resolves.toMatchObject({ transport: "override", statusCode: 200, result: "done" });
      expect(payloads.map((payload) => JSON.parse(payload.data as string) as unknown)).toEqual([
        envelopes,
        envelopes,
        [envelopes[1]],
      ]);
      expect(partial).toHaveBeenCalledExactlyOnceWith([envelopes[1]]);
      expect(delay).toHaveBeenCalledTimes(2);
    } finally {
      sender.dispose();
    }
  });

  it.each([NaN, Infinity, -1, 99, 200.5, 600])(
    "rejects invalid HTTP status %s without marking the batch delivered",
    async (status) => {
      const onResponse = vi.fn();
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        alwaysUseXhrOverride: true,
        httpXHROverride: {
          sendPOST(_payload, complete) {
            complete(status, {});
          },
        },
      });
      try {
        await expect(
          sender.send({ body: new Uint8Array(), contentType: "application/json", onResponse }),
        ).rejects.toThrow("invalid HTTP status");
        expect(onResponse).not.toHaveBeenCalled();
      } finally {
        sender.dispose();
      }
    },
  );

  it("honors Retry-After returned by an override", async () => {
    const clock = installFakeClock();
    let count = 0;
    const sender = new Sender({
      endpoint: "https://example.test/v2/track",
      alwaysUseXhrOverride: true,
      httpXHROverride: {
        sendPOST(_payload, complete) {
          complete(++count === 1 ? 429 : 200, { "Retry-After": "2" });
        },
      },
    });
    const pending = sender.send({ body: new Uint8Array(), contentType: "application/json" });
    try {
      await clock.advance(1999);
      expect(count).toBe(1);
      await clock.advance(1);
      await expect(pending).resolves.toMatchObject({ statusCode: 200 });
      expect(count).toBe(2);
    } finally {
      sender.dispose();
    }
  });

  it.each(["same-origin", "same-site", "cross-origin"] as const)(
    "captures CORP policy %s for normal and keepalive Fetch without changing request mode",
    async (corsPolicy) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
      const options = { endpoint: "https://example.test/v2/track", fetch, corsPolicy };
      const sender = new Sender(options);
      options.corsPolicy = corsPolicy === "same-origin" ? "cross-origin" : "same-origin";
      try {
        for (const unloading of [false, true]) {
          await sender.send({ body: new Uint8Array(), contentType: "application/json", unloading });
        }
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(fetch.mock.calls.map(([, init]) => init?.keepalive)).toEqual([false, true]);
        for (const [, init] of fetch.mock.calls) {
          expect(init?.headers).toEqual({
            "content-type": "application/json",
            "x-set-cross-origin-resource-policy": corsPolicy,
          });
          expect(init).not.toHaveProperty("mode");
          expect(init).not.toHaveProperty("credentials");
        }
      } finally {
        sender.dispose();
      }
    },
  );

  it.each([undefined, null, "", "include", "SAME-ORIGIN", "same-site ", 42, {}])(
    "ignores unsupported CORP policy %j",
    async (corsPolicy) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        fetch,
        corsPolicy: corsPolicy as "same-origin",
      });
      try {
        await sender.send({ body: new Uint8Array(), contentType: "application/json" });
        expect(
          new Headers(fetch.mock.calls[0][1]?.headers).has("x-set-cross-origin-resource-policy"),
        ).toBe(false);
      } finally {
        sender.dispose();
      }
    },
  );

  it.each([false, true])(
    "captures custom headers for normal and unload Fetch (unloading: %s)",
    async (unloading) => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
      const customHeaders = [
        { header: "X-Telemetry-Route", value: "first" },
        { header: "x-telemetry-route", value: "captured" },
        { header: "Content-TYPE", value: "text/plain" },
        { header: "CONTENT-Encoding", value: "br" },
      ];
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        fetch,
        customHeaders,
      });
      customHeaders[1].value = "changed";
      customHeaders.push({ header: "X-Late", value: "not captured" });
      try {
        await sender.send({ body: new Uint8Array(), contentType: "application/json", unloading });
        expect(fetch.mock.calls[0][1]).toMatchObject({
          headers: { "content-type": "application/json", "x-telemetry-route": "captured" },
          keepalive: unloading,
        });
        expect(Object.keys(fetch.mock.calls[0][1]?.headers ?? {})).toHaveLength(2);
      } finally {
        sender.dispose();
      }
    },
  );

  it.each([
    ["https://dc.services.visualstudio.com/v2/track", false],
    ["HTTPS://DC.SERVICES.VISUALSTUDIO.COM/v2/track", false],
    ["https://breeze.aimon.applicationinsights.io/v2/track", false],
    ["https://dc-int.services.visualstudio.com/v2/track", false],
    ["https://eastus-8.in.applicationinsights.azure.com/v2/track", true],
    ["https://dc.services.visualstudio.com/v2.1/track", true],
    ["https://example.test/v2/track", true],
  ])("matches AIJS custom-header exclusions for %s", async (endpoint, included) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
    const sender = new Sender({
      endpoint,
      fetch,
      corsPolicy: "same-site",
      customHeaders: [
        { header: "X-Telemetry-Route", value: "web" },
        { header: "X-Set-Cross-Origin-Resource-Policy", value: "cross-origin" },
      ],
    });
    try {
      await sender.send({ body: new Uint8Array(), contentType: "application/json" });
      expect(new Headers(fetch.mock.calls[0][1]?.headers).get("x-telemetry-route")).toBe(
        included ? "web" : null,
      );
      expect(
        new Headers(fetch.mock.calls[0][1]?.headers).get("x-set-cross-origin-resource-policy"),
      ).toBe(included ? "cross-origin" : "same-site");
    } finally {
      sender.dispose();
    }
  });

  it.each([
    { header: "bad name", value: "web" },
    { header: "X-Route", value: "web\r\nX-Other: value" },
    { header: 42, value: "web" },
    { header: "X-Route", value: 42 },
  ])("rejects malformed custom headers before sending: %j", (header) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    expect(
      () =>
        new Sender({
          endpoint: "https://example.test/v2/track",
          fetch,
          customHeaders: [header] as { header: string; value: string }[],
        }),
    ).toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps gzip metadata SDK-owned while including custom headers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
    const sender = new Sender({
      endpoint: "https://eastus-8.in.applicationinsights.azure.com/v2/track",
      fetch,
      corsPolicy: "same-site",
      customHeaders: [
        { header: "X-Route", value: "web" },
        { header: "Content-Encoding", value: "br" },
      ],
    });
    const body = new TextEncoder().encode("telemetry");
    try {
      await sender.send({ body, contentType: "application/json" });
      expect(fetch.mock.calls[0][1]?.headers).toEqual({
        "content-type": "application/json",
        "content-encoding": "gzip",
        "x-set-cross-origin-resource-policy": "same-site",
        "x-route": "web",
      });
      await expect(
        decompress(fetch.mock.calls[0][1]?.body as Uint8Array<ArrayBuffer>),
      ).resolves.toEqual(body);
    } finally {
      sender.dispose();
    }
  });

  it("keeps custom headers on Fetch but does not change Beacon fallback", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new TypeError("unloading"));
    const sendBeacon = vi.fn<typeof navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2/track",
      fetch,
      sendBeacon,
      corsPolicy: "cross-origin",
      customHeaders: [{ header: "X-Route", value: "web" }],
    });
    try {
      await expect(
        sender.send({
          body: new Uint8Array(),
          contentType: "application/json",
          unloading: true,
        }),
      ).resolves.toEqual({ transport: "beacon" });
      expect(new Headers(fetch.mock.calls[0][1]?.headers).get("x-route")).toBe("web");
      expect(
        new Headers(fetch.mock.calls[0][1]?.headers).get("x-set-cross-origin-resource-policy"),
      ).toBe("cross-origin");
      expect(sendBeacon).toHaveBeenCalledExactlyOnceWith(
        "https://example.test/v2/track",
        expect.any(Blob),
      );
      expect(sendBeacon.mock.calls[0][1]).toMatchObject({ type: "text/plain;charset=utf-8" });
    } finally {
      sender.dispose();
    }
  });

  it.each([536, 537, 3000])(
    "keeps the application unload allowance when a %i-byte stats report starts first",
    async (size) => {
      const releases: Array<() => void> = [];
      let pendingBytes = 0;
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
      const hold: typeof globalThis.fetch = (_url, init) => {
        const bytes = init?.keepalive && init.body instanceof Uint8Array ? init.body.byteLength : 0;
        pendingBytes += bytes;
        return new Promise((resolve) =>
          releases.push(() => {
            pendingBytes -= bytes;
            resolve(new Response(null));
          }),
        );
      };
      fetch.mockImplementationOnce(hold).mockImplementationOnce(hold);
      const beacon = vi.fn(
        (_url: string | URL, body?: BodyInit | null) =>
          body instanceof Blob && pendingBytes + body.size <= 65536,
      );
      const sender = new Sender({
        endpoint: "https://example.test/v2/track",
        fetch,
        sendBeacon: beacon,
      });
      const request = { contentType: "application/json", unloading: true };
      const stats = sender.send({ ...request, sdkStats: true, body: new Uint8Array(size) });
      const application = sender.send({ ...request, body: new Uint8Array(300) });
      try {
        await sender.send({ ...request, sdkStats: true, body: new Uint8Array(size) });
        expect(fetch.mock.calls.map(([, init]) => init?.keepalive)).toEqual([false, true, false]);
        await expect(
          sender.send({ ...request, body: new Uint8Array(MAX_BEACON_BODY_SIZE) }),
        ).resolves.toEqual({ transport: "beacon" });
        expect(beacon).toHaveBeenCalledOnce();
      } finally {
        for (const release of releases) release();
        await Promise.all([stats, application]);
        sender.dispose();
      }
    },
  );

  it("keeps a cancelled wait's reservation until the underlying request settles", async () => {
    let release!: () => void;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null));
    fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(new Response(null));
        }),
    );
    const sender = new Sender({
      endpoint: "https://example.test/v2/track",
      fetch,
      disableBeacon: true,
    });
    const controller = new AbortController();
    const request = {
      contentType: "application/json",
      unloading: true,
      body: new Uint8Array(60 * 1024),
    };
    const pending = expect(
      sender.send({ ...request, signal: controller.signal }),
    ).rejects.toThrow();
    try {
      controller.abort();
      await pending;
      await expect(sender.send(request)).rejects.toThrow("sendBeacon fallback is unavailable");
      expect(fetch).toHaveBeenCalledOnce();
      release();
      await Promise.resolve();
      await sender.send(request);
      expect(fetch.mock.calls[1][1]?.keepalive).toBe(true);
    } finally {
      release();
      sender.dispose();
    }
  });

  it.each([
    ["Wed, 01 Jan 2025 00:00:02 GMT", 2_000],
    ["Fri, 03 Jan 2025 00:00:00 GMT", 86_400_000],
    ["Tue, 31 Dec 2024 23:59:59 GMT", undefined],
    ["invalid-date", undefined],
    ["0", undefined],
  ])("parses Retry-After %s against a deterministic clock", async (retryAfter, expected) => {
    const clock = installFakeClock();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { headers: { "retry-after": retryAfter } }));
    const sender = new Sender({ endpoint: "https://example.test/v2.1/track", fetch });
    try {
      const result = await sender.send({
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
        unloading: true,
      });
      expect(result).toEqual({
        transport: "fetch",
        statusCode: 200,
        result: "",
        ...(expected === undefined ? {} : { retryAfterMs: expected }),
      });
    } finally {
      clock.restore();
    }
  });

  it("posts a payload and returns the Breeze response", async () => {
    const response = new Response('{"itemsAccepted":1,"itemsReceived":1,"errors":[]}', {
      status: 200,
      headers: { "retry-after": "120" },
    });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
    const sender = new Sender({
      endpoint: "https://dc.services.visualstudio.com/v2.1/track",
      fetch,
    });
    const body = new TextEncoder().encode("telemetry");

    await expect(sender.send({ body, contentType: "application/json" })).resolves.toEqual({
      transport: "fetch",
      statusCode: 200,
      result: '{"itemsAccepted":1,"itemsReceived":1,"errors":[]}',
      retryAfterMs: 120_000,
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [endpoint, init] = fetch.mock.calls[0];
    expect(endpoint).toBe("https://dc.services.visualstudio.com/v2.1/track");
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip" },
      keepalive: false,
    });
    await expect(decompress(init?.body as Uint8Array<ArrayBuffer>)).resolves.toEqual(body);
  });

  it.each([
    "https://dc.services.visualstudio.com/v2/track",
    "https://eastus-8.in.applicationinsights.azure.com/v2/track",
    "https://dc.applicationinsights.microsoft.com/v2/track",
    "https://WestUS.Monitor.Azure.com./v2/track",
    "https://usgovvirginia.in.applicationinsights.azure.us/v2/track",
    "https://dc.applicationinsights.us/v2/track",
    "https://chinaeast2.in.applicationinsights.azure.cn/v2/track",
    "https://dc.services.visualstudio.com:443/v2/track",
  ])("compresses payloads for Azure Monitor ingestion endpoint %s", async (endpoint) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const sender = new Sender({ endpoint, fetch });

    await sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "text/plain" });

    expect(fetch.mock.calls[0][1]?.headers).toEqual({
      "content-type": "text/plain",
      "content-encoding": "gzip",
    });
  });

  it.each([
    "https://example.test/v2/track",
    "https://proxy.contoso.com/v2/track",
    "http://dc.services.visualstudio.com/v2/track",
    "https://dc.services.visualstudio.com:8443/v2/track",
    "https://applicationinsights.azure.com.example.test/v2/track",
    "https://evilapplicationinsights.azure.com/v2/track",
    "https://dc.services.visualstudio.com@proxy.contoso.com/v2/track",
    "http://localhost:3000/v2/track",
  ])("sends uncompressed JSON to custom endpoint %s", async (endpoint) => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const sender = new Sender({ endpoint, fetch });
    const body = new TextEncoder().encode("telemetry");

    await sender.send({ body, contentType: "application/json" });

    expect(fetch.mock.calls[0][1]).toMatchObject({
      headers: { "content-type": "application/json" },
      body,
    });
  });

  it("keeps compressing after a trusted redirect", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        redirectedResponse("https://eastus-8.in.applicationinsights.azure.com/v2/track"),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const sender = new Sender({ endpoint: "https://dc.services.visualstudio.com/v2/track", fetch });
    const request = { body: new TextEncoder().encode("telemetry"), contentType: "text/plain" };

    await sender.send(request);
    await sender.send(request);

    expect(fetch.mock.calls[1][1]?.headers).toEqual({
      "content-type": "text/plain",
      "content-encoding": "gzip",
    });
  });

  it.each([
    [
      "https://dc.services.visualstudio.com/v2.1/track",
      "https://eastus-8.in.applicationinsights.azure.com/v2.1/track",
    ],
    [
      "https://westus.monitor.azure.com/v2.1/track",
      "https://eastus-8.in.applicationinsights.azure.com/v2.1/track",
    ],
    [
      "https://usgovvirginia.monitor.azure.us/v2.1/track",
      "https://usgovvirginia.dc.applicationinsights.azure.us/v2.1/track",
    ],
    [
      "https://dc.applicationinsights.microsoft.com/v2.1/track",
      "https://eastus-8.in.applicationinsights.azure.com/v2.1/track",
    ],
    [
      "https://dc.applicationinsights.us/v2.1/track",
      "https://usgovvirginia.in.applicationinsights.azure.us/v2.1/track",
    ],
    [
      "https://usgovvirginia.in.applicationinsights.azure.us/v2.1/track",
      "https://dc.applicationinsights.us/v2.1/track",
    ],
    [
      "https://chinaeast2.monitor.azure.cn/v2.1/track",
      "https://chinaeast2.dc.applicationinsights.azure.cn/v2.1/track",
    ],
    ["https://custom.example.test/v2.1/track", "https://custom.example.test/redirected"],
  ])(
    "remembers a trusted redirected endpoint for later sends: %s -> %s",
    async (endpoint, redirectedEndpoint) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(redirectedResponse(redirectedEndpoint))
        .mockResolvedValueOnce(new Response(null, { status: 200 }));
      const sender = new Sender({ endpoint, fetch });
      const request = {
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
      };

      await sender.send(request);
      await sender.send(request);

      expect(fetch.mock.calls[1][0]).toBe(redirectedEndpoint);
    },
  );

  it.each([
    [
      "https://dc.services.visualstudio.com/v2.1/track",
      "http://eastus-8.in.applicationinsights.azure.com/v2.1/track",
    ],
    [
      "https://dc.services.visualstudio.com/v2.1/track",
      "https://applicationinsights.azure.com.example.test/v2.1/track",
    ],
    [
      "https://dc.services.visualstudio.com/v2.1/track",
      "https://usgovvirginia.dc.applicationinsights.azure.us/v2.1/track",
    ],
    [
      "https://dc.services.visualstudio.com/v2.1/track",
      "https://germanywestcentral.dc.applicationinsights.azure.de/v2.1/track",
    ],
    ["https://original.test/v2.1/track", "https://example.test/v2.1/track"],
    ["https://original.test/v2.1/track", "not a URL"],
  ])(
    "does not remember an untrusted redirected endpoint: %s -> %s",
    async (endpoint, redirectedEndpoint) => {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(redirectedResponse(redirectedEndpoint))
        .mockResolvedValueOnce(new Response(null, { status: 200 }));
      const sender = new Sender({ endpoint, fetch });
      const request = {
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
      };

      await sender.send(request);
      await sender.send(request);

      expect(fetch.mock.calls[1][0]).toBe(endpoint);
    },
  );

  it("continues remembering trusted changes across separate sends", async () => {
    const redirectedEndpoints = Array.from(
      { length: 11 },
      (_, index) => `https://redirect-${index}.in.applicationinsights.azure.com/v2.1/track`,
    );
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const endpoint of redirectedEndpoints) {
      fetch.mockResolvedValueOnce(redirectedResponse(endpoint));
    }
    fetch.mockResolvedValueOnce(new Response(null, { status: 200 }));
    const sender = new Sender({
      endpoint: "https://dc.services.visualstudio.com/v2.1/track",
      fetch,
    });
    const request = {
      body: new TextEncoder().encode("telemetry"),
      contentType: "application/json",
    };

    for (const _endpoint of redirectedEndpoints) {
      await sender.send(request);
    }
    await sender.send(request);

    expect(fetch.mock.calls.at(-1)?.[0]).toBe(redirectedEndpoints.at(-1));
  });

  it("uses the remembered endpoint for beacon fallback", async () => {
    const redirectedEndpoint = "https://eastus-8.in.applicationinsights.azure.com/v2.1/track";
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(redirectedResponse(redirectedEndpoint));
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://dc.services.visualstudio.com/v2.1/track",
      fetch,
      sendBeacon,
    });

    await sender.send({
      body: new TextEncoder().encode("telemetry"),
      contentType: "application/json",
    });
    await sender.send({
      body: new Uint8Array(60 * 1024 + 1),
      contentType: "application/json",
      unloading: true,
    });

    expect(sendBeacon.mock.calls[0][0]).toBe(redirectedEndpoint);
  });

  it("uses an uncompressed payload when CompressionStream is unavailable", async () => {
    const compressionStreamDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "CompressionStream",
    );
    Object.defineProperty(globalThis, "CompressionStream", {
      configurable: true,
      value: undefined,
    });

    try {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(null, { status: 200 }));
      const sender = new Sender({
        endpoint: "https://dc.services.visualstudio.com/v2.1/track",
        fetch,
      });
      const body = new TextEncoder().encode("telemetry");

      await sender.send({ body, contentType: "application/json" });

      expect(fetch).toHaveBeenCalledWith("https://dc.services.visualstudio.com/v2.1/track", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        keepalive: false,
      });
    } finally {
      if (compressionStreamDescriptor) {
        Object.defineProperty(globalThis, "CompressionStream", compressionStreamDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "CompressionStream");
      }
    }
  });

  it("uses keepalive for an unload send", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
    });
    const body = new Uint8Array(60 * 1024);

    await sender.send({ body, contentType: "application/json", unloading: true });

    expect(fetch).toHaveBeenCalledWith(
      "https://example.test/v2.1/track",
      expect.objectContaining({
        body,
        headers: { "content-type": "application/json" },
        keepalive: true,
      }),
    );
  });

  it("uses sendBeacon when an unload payload exceeds the keepalive body budget", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });

    await expect(
      sender.send({
        body: new Uint8Array(60 * 1024 + 1),
        contentType: "application/json",
        unloading: true,
      }),
    ).resolves.toEqual({ transport: "beacon" });
    expect(fetch).not.toHaveBeenCalled();
    expect(sendBeacon).toHaveBeenCalledOnce();
    const [endpoint, body] = sendBeacon.mock.calls[0];
    expect(endpoint).toBe("https://example.test/v2.1/track");
    expect(body).toBeInstanceOf(Blob);
    expect(body).toMatchObject({ size: 60 * 1024 + 1, type: "text/plain;charset=utf-8" });
  });

  it("applies the keepalive body budget across pending requests", async () => {
    let completeFirstRequest: ((response: Response) => void) | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          completeFirstRequest = resolve;
        }),
    );
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });
    const firstSend = sender.send({
      body: new Uint8Array(40 * 1024),
      contentType: "application/json",
      unloading: true,
    });

    await expect(
      sender.send({
        body: new Uint8Array(21 * 1024),
        contentType: "application/json",
        unloading: true,
      }),
    ).resolves.toEqual({ transport: "beacon" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(sendBeacon).toHaveBeenCalledOnce();

    completeFirstRequest?.(new Response(null, { status: 200 }));
    await firstSend;
  });

  it("shares the keepalive body budget across sender instances", async () => {
    let completeFirstRequest: ((response: Response) => void) | undefined;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          completeFirstRequest = resolve;
        }),
    );
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const firstSender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });
    const secondSender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });
    const firstSend = firstSender.send({
      body: new Uint8Array(40 * 1024),
      contentType: "application/json",
      unloading: true,
    });

    await expect(
      secondSender.send({
        body: new Uint8Array(21 * 1024),
        contentType: "application/json",
        unloading: true,
      }),
    ).resolves.toEqual({ transport: "beacon" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(sendBeacon).toHaveBeenCalledOnce();

    completeFirstRequest?.(new Response(null, { status: 200 }));
    await firstSend;
  });

  it("uses sendBeacon when the keepalive request budget is exhausted", async () => {
    const completeRequests: Array<(response: Response) => void> = [];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          completeRequests.push(resolve);
        }),
    );
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });
    const pendingSends = Array.from({ length: 9 }, () =>
      sender.send({
        body: new Uint8Array(1),
        contentType: "application/json",
        unloading: true,
      }),
    );

    await expect(
      sender.send({
        body: new Uint8Array(1),
        contentType: "application/json",
        unloading: true,
      }),
    ).resolves.toEqual({ transport: "beacon" });
    expect(fetch).toHaveBeenCalledTimes(9);
    expect(sendBeacon).toHaveBeenCalledOnce();

    for (const completeRequest of completeRequests) {
      completeRequest(new Response(null, { status: 200 }));
    }
    await Promise.all(pendingSends);
  });

  it("releases the keepalive budget after a request completes", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
    });
    const request = {
      body: new Uint8Array(60 * 1024),
      contentType: "application/json",
      unloading: true,
    } as const;

    await sender.send(request);
    await expect(sender.send(request)).resolves.toEqual({
      transport: "fetch",
      statusCode: 200,
      result: "",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects an oversized payload before calling fetch", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      maxPayloadSize: 4,
    });

    await expect(
      sender.send({ body: new Uint8Array(5), contentType: "application/json" }),
    ).rejects.toThrow("exceeds the 4 byte limit");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires a positive payload limit", () => {
    expect(
      () =>
        new Sender({
          endpoint: "https://example.test/v2.1/track",
          fetch: vi.fn<typeof globalThis.fetch>(),
          maxPayloadSize: 0,
        }),
    ).toThrow("maxPayloadSize must be greater than zero");
  });

  it("does not impose a payload limit when none has been established", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response(null, { status: 200 }));
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
    });

    await expect(
      sender.send({ body: new Uint8Array(65_001), contentType: "application/json" }),
    ).resolves.toEqual({ transport: "fetch", statusCode: 200, result: "" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("uses sendBeacon when an unload fetch fails", async () => {
    const fetchError = new TypeError("fetch failed");
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(fetchError);
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });

    await expect(
      sender.send({
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
        unloading: true,
      }),
    ).resolves.toEqual({ transport: "beacon" });
    expect(sendBeacon).toHaveBeenCalledOnce();
  });

  it("fails when sendBeacon cannot queue the unload request", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(false);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });

    await expect(
      sender.send({
        body: new Uint8Array(60 * 1024 + 1),
        contentType: "application/json",
        unloading: true,
      }),
    ).rejects.toThrow("sendBeacon could not queue the unload request");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an unload payload above the beacon body limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });

    await expect(
      sender.send({
        body: new Uint8Array(65_001),
        contentType: "application/json",
        unloading: true,
      }),
    ).rejects.toThrow("exceeds the 65000 byte beacon limit");
    expect(fetch).not.toHaveBeenCalled();
    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it("allows an unload payload at the beacon body limit", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
    });

    await expect(
      sender.send({
        body: new Uint8Array(65_000),
        contentType: "application/json",
        unloading: true,
      }),
    ).resolves.toEqual({ transport: "beacon" });
    expect(fetch).not.toHaveBeenCalled();
    expect(sendBeacon).toHaveBeenCalledOnce();
  });

  it("does not use sendBeacon when the fallback is disabled", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      sendBeacon,
      disableBeacon: true,
    });

    await expect(
      sender.send({
        body: new Uint8Array(60 * 1024 + 1),
        contentType: "application/json",
        unloading: true,
      }),
    ).rejects.toThrow("sendBeacon fallback is unavailable");
    expect(fetch).not.toHaveBeenCalled();
    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it.each([
    { failure: "fetch", initiallyDisabled: false },
    { failure: "fetch", initiallyDisabled: true },
    { failure: "response text", initiallyDisabled: false },
    { failure: "response text", initiallyDisabled: true },
  ] as const)(
    "reads the current policy after pending $failure fails, initially disabled=$initiallyDisabled",
    async ({ failure, initiallyDisabled }) => {
      let disabled: boolean = initiallyDisabled;
      const readDisableBeacon = vi.fn(() => disabled);
      let rejectTransport!: (error: Error) => void;
      let markPending!: () => void;
      const pending = new Promise<void>((resolve) => {
        markPending = resolve;
      });
      const transport = new Promise<never>((_resolve, reject) => {
        rejectTransport = reject;
      });
      const response = new Response(null, { status: 503 });
      if (failure === "response text") {
        vi.spyOn(response, "text").mockImplementation(() => {
          markPending();
          return transport;
        });
      }
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(() => {
        if (failure === "response text") return Promise.resolve(response);
        markPending();
        return transport;
      });
      const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
      const sender = new Sender({
        endpoint: "https://example.test/v2.1/track",
        fetch,
        sendBeacon,
        disableBeacon: readDisableBeacon,
      });
      const send = sender.send({
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
        unloading: true,
      });
      // Attach a handler before deliberately rejecting the pending transport.
      const settled = send.catch((error: unknown) => error);
      try {
        await pending;
        expect(readDisableBeacon).not.toHaveBeenCalled();
        expect(sendBeacon).not.toHaveBeenCalled();
        disabled = !initiallyDisabled;
        rejectTransport(new TypeError("network error"));
        if (disabled) {
          await expect(send).rejects.toThrow("sendBeacon fallback is unavailable");
          expect(sendBeacon).not.toHaveBeenCalled();
        } else {
          await expect(send).resolves.toEqual({ transport: "beacon" });
          expect(sendBeacon).toHaveBeenCalledOnce();
        }
        expect(readDisableBeacon).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledExactlyOnceWith(
          "https://example.test/v2.1/track",
          expect.objectContaining({ keepalive: true }),
        );
      } finally {
        rejectTransport(new TypeError("test cleanup"));
        await settled;
      }
    },
  );

  it.each([false, true])(
    "reads changes to an initially %s disabled policy on capacity fallback",
    async (initiallyDisabled) => {
      let disabled = initiallyDisabled;
      const readDisableBeacon = vi.fn(() => disabled);
      const fetch = vi.fn<typeof globalThis.fetch>();
      const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
      const sender = new Sender({
        endpoint: "https://example.test/v2.1/track",
        fetch,
        sendBeacon,
        disableBeacon: readDisableBeacon,
      });
      const request = {
        body: new Uint8Array(60 * 1024 + 1),
        contentType: "application/json",
        unloading: true,
      };
      expect(readDisableBeacon).not.toHaveBeenCalled();
      for (const current of [!initiallyDisabled, initiallyDisabled]) {
        disabled = current;
        if (disabled) {
          await expect(sender.send(request)).rejects.toThrow("sendBeacon fallback is unavailable");
        } else {
          await expect(sender.send(request)).resolves.toEqual({ transport: "beacon" });
        }
      }
      expect(readDisableBeacon).toHaveBeenCalledTimes(2);
      expect(sendBeacon).toHaveBeenCalledOnce();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "does not consult beacon policy for successful fetch sends with unloading=%s",
    async (unloading) => {
      let disabled = true;
      const readDisableBeacon = vi.fn(() => disabled);
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockImplementation(async () => new Response(null, { status: 200 }));
      const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
      const sender = new Sender({
        endpoint: "https://example.test/v2.1/track",
        fetch,
        sendBeacon,
        disableBeacon: readDisableBeacon,
      });
      for (const current of [true, false]) {
        disabled = current;
        await expect(
          sender.send({
            body: new TextEncoder().encode("telemetry"),
            contentType: "application/json",
            unloading,
          }),
        ).resolves.toEqual({ transport: "fetch", statusCode: 200, result: "" });
      }
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.every(([, init]) => init?.keepalive === unloading)).toBe(true);
      expect(readDisableBeacon).not.toHaveBeenCalled();
      expect(sendBeacon).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "still captures a static disableBeacon=%s option at construction",
    async (disableBeacon) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const sendBeacon = vi.fn<typeof globalThis.navigator.sendBeacon>().mockReturnValue(true);
      const options = {
        endpoint: "https://example.test/v2.1/track",
        fetch,
        sendBeacon,
        disableBeacon,
      };
      const sender = new Sender(options);
      options.disableBeacon = !disableBeacon;
      const send = sender.send({
        body: new Uint8Array(60 * 1024 + 1),
        contentType: "application/json",
        unloading: true,
      });
      if (disableBeacon) {
        await expect(send).rejects.toThrow("sendBeacon fallback is unavailable");
        expect(sendBeacon).not.toHaveBeenCalled();
      } else {
        await expect(send).resolves.toEqual({ transport: "beacon" });
        expect(sendBeacon).toHaveBeenCalledOnce();
      }
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("fails cleanly when the browser does not support sendBeacon", async () => {
    const sendBeaconDescriptor = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: undefined,
    });

    try {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const sender = new Sender({
        endpoint: "https://example.test/v2.1/track",
        fetch,
      });

      await expect(
        sender.send({
          body: new Uint8Array(60 * 1024 + 1),
          contentType: "application/json",
          unloading: true,
        }),
      ).rejects.toThrow("sendBeacon fallback is unavailable");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      if (sendBeaconDescriptor) {
        Object.defineProperty(navigator, "sendBeacon", sendBeaconDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "sendBeacon");
      }
    }
  });

  it("uses keepalive when the browser does not support sendBeacon", async () => {
    const sendBeaconDescriptor = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: undefined,
    });

    try {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValue(new Response(null, { status: 200 }));
      const sender = new Sender({
        endpoint: "https://example.test/v2.1/track",
        fetch,
      });

      await expect(
        sender.send({
          body: new TextEncoder().encode("telemetry"),
          contentType: "application/json",
          unloading: true,
        }),
      ).resolves.toEqual({ transport: "fetch", statusCode: 200, result: "" });
      expect(fetch).toHaveBeenCalledWith(
        "https://example.test/v2.1/track",
        expect.objectContaining({ keepalive: true }),
      );
    } finally {
      if (sendBeaconDescriptor) {
        Object.defineProperty(navigator, "sendBeacon", sendBeaconDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "sendBeacon");
      }
    }
  });

  it("fails cleanly when keepalive fails and the browser does not support sendBeacon", async () => {
    const sendBeaconDescriptor = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: undefined,
    });

    try {
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockRejectedValue(new TypeError("fetch failed"));
      const sender = new Sender({
        endpoint: "https://example.test/v2.1/track",
        fetch,
      });

      await expect(
        sender.send({
          body: new TextEncoder().encode("telemetry"),
          contentType: "application/json",
          unloading: true,
        }),
      ).rejects.toThrow("sendBeacon fallback is unavailable");
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      if (sendBeaconDescriptor) {
        Object.defineProperty(navigator, "sendBeacon", sendBeaconDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "sendBeacon");
      }
    }
  });

  it("retries a retriable response with bounded exponential jitter", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
      random: () => 0.5,
      corsPolicy: "same-origin",
      customHeaders: [{ header: "X-Route", value: "retry" }],
    });

    await expect(
      sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" }),
    ).resolves.toMatchObject({ statusCode: 200 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledWith(750);
    expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("x-route"))).toEqual([
      "retry",
      "retry",
    ]);
    expect(
      fetch.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("x-set-cross-origin-resource-policy"),
      ),
    ).toEqual(["same-origin", "same-origin"]);
  });

  it("retries a browser transport failure", async () => {
    const fetchError = new TypeError("Failed to fetch");
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(fetchError)
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
      random: () => 0,
    });

    await expect(
      sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" }),
    ).resolves.toMatchObject({ statusCode: 200 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledOnce();
  });

  it("retries a response body transport failure using Retry-After", async () => {
    const response = new Response(null, {
      status: 503,
      headers: { "retry-after": "2" },
    });
    vi.spyOn(response, "text").mockRejectedValue(new TypeError("network error"));
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response)
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
    });

    const dateNow = vi.spyOn(Date, "now").mockReturnValue(0);
    await expect(
      sender
        .send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" })
        .finally(() => dateNow.mockRestore()),
    ).resolves.toMatchObject({ statusCode: 200 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledWith(2_000);
  });

  it.each([200, 400])(
    "does not retry a response body transport failure for status %i",
    async (statusCode) => {
      const bodyError = new TypeError("network error");
      const response = new Response(null, { status: statusCode });
      vi.spyOn(response, "text").mockRejectedValue(bodyError);
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
      const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
      const sender = new Sender({
        endpoint: "https://example.test/v2.1/track",
        fetch,
        delay,
      });

      await expect(
        sender.send({
          body: new TextEncoder().encode("telemetry"),
          contentType: "application/json",
        }),
      ).rejects.toBe(bodyError);
      expect(fetch).toHaveBeenCalledOnce();
      expect(delay).not.toHaveBeenCalled();
    },
  );

  it("does not retry an arbitrary fetch exception", async () => {
    const fetchError = new Error("serialization failed");
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(fetchError);
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
    });

    await expect(
      sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" }),
    ).rejects.toBe(fetchError);
    expect(fetch).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  it("honors Retry-After for a retriable response", async () => {
    const dateNow = vi.spyOn(Date, "now").mockReturnValue(0);
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
    });

    await sender
      .send({
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
      })
      .finally(() => dateNow.mockRestore());

    expect(delay).toHaveBeenCalledWith(2_000);
  });

  it("honors a Retry-After throttle deadline across sends", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "2" } }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    const releaseDelays: Array<() => void> = [];
    const delay = vi.fn(() => new Promise<void>((resolve) => releaseDelays.push(resolve)));
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
    });
    const request = {
      body: new TextEncoder().encode("telemetry"),
      contentType: "application/json",
    };

    const firstSend = sender.send(request);
    await vi.waitFor(() => expect(delay).toHaveBeenCalledTimes(1));

    const secondSend = sender.send(request);
    await vi.waitFor(() => expect(delay).toHaveBeenCalledTimes(2));
    expect(fetch).toHaveBeenCalledOnce();

    for (const release of releaseDelays) release();
    await expect(Promise.all([firstSend, secondSend])).resolves.toEqual([
      expect.objectContaining({ statusCode: 200 }),
      expect.objectContaining({ statusCode: 200 }),
    ]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    [429, "86400"],
    [503, "86400"],
    [503, "Thu, 02 Jan 2025 00:00:00 GMT"],
    [503, "31"],
  ])("fails promptly for HTTP %i with Retry-After %s beyond the budget", async (status, header) => {
    installFakeClock();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status, headers: { "retry-after": header } }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({ endpoint: "https://example.test/v2/track", fetch, delay });

    await expect(
      sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" }),
    ).rejects.toThrow("30000 ms retry-wait budget");
    expect(fetch).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  it("retains a long throttle across sends and resumes after it expires", async () => {
    const clock = installFakeClock();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "retry-after": "86400" } }),
      )
      .mockResolvedValue(new Response(null, { status: 200 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({ endpoint: "https://example.test/v2/track", fetch, delay });
    const request = {
      body: new TextEncoder().encode("telemetry"),
      contentType: "application/json",
    };

    await expect(sender.send(request)).rejects.toThrow("retry-wait budget");
    const results = await Promise.allSettled([sender.send(request), sender.send(request)]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    await clock.advance(86_400_000);
    await expect(sender.send(request)).resolves.toMatchObject({ statusCode: 200 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("allows a throttle wait exactly equal to the budget without retrying early", async () => {
    const clock = installFakeClock();
    vi.stubGlobal("CompressionStream", undefined);
    vi.spyOn(Response.prototype, "text").mockResolvedValue("");
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "30" } }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const sender = new Sender({ endpoint: "https://example.test/v2/track", fetch });
    const send = sender.send({
      body: new TextEncoder().encode("telemetry"),
      contentType: "application/json",
    });

    await clock.advance(MAX_RETRY_WAIT_MS - 1);
    expect(fetch).toHaveBeenCalledOnce();
    await clock.advance(1);
    await expect(send).resolves.toMatchObject({ statusCode: 200 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares the retry-wait budget across successive Retry-After responses", async () => {
    const clock = installFakeClock();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      return new Response(null, { status: 503, headers: { "retry-after": "20" } });
    });
    const delay = vi.fn((delayMs: number) => clock.advance(delayMs));
    const sender = new Sender({ endpoint: "https://example.test/v2/track", fetch, delay });

    await expect(
      sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" }),
    ).rejects.toThrow("retry-wait budget");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(delay).toHaveBeenCalledExactlyOnceWith(20_000);
  });

  it.each(["response", "transport"] as const)(
    "counts %s backoff against the remaining retry-wait budget",
    async (failure) => {
      const clock = installFakeClock();
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(
          new Response(null, { status: 503, headers: { "retry-after": "30" } }),
        )
        .mockImplementation(async () => {
          if (failure === "transport") throw new TypeError("Failed to fetch");
          return new Response(null, { status: 503 });
        });
      const delay = vi.fn((delayMs: number) => clock.advance(delayMs));
      const sender = new Sender({ endpoint: "https://example.test/v2/track", fetch, delay });

      await expect(
        sender.send({
          body: new TextEncoder().encode("telemetry"),
          contentType: "application/json",
        }),
      ).rejects.toThrow("retry-wait budget");
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(delay).toHaveBeenCalledExactlyOnceWith(MAX_RETRY_WAIT_MS);
    },
  );

  it("applies the retry-wait budget when reading a throttled response body fails", async () => {
    installFakeClock();
    const response = new Response(null, { status: 503, headers: { "retry-after": "86400" } });
    vi.spyOn(response, "text").mockRejectedValue(new TypeError("network error"));
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({ endpoint: "https://example.test/v2/track", fetch, delay });

    await expect(
      sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" }),
    ).rejects.toThrow("retry-wait budget");
    expect(fetch).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  it("rechecks an extended throttle deadline before retrying", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "20" } }))
      .mockResolvedValue(new Response(null, { status: 200 }));
    const releaseDelays: Array<() => void> = [];
    const delay = vi.fn<(delayMs: number) => Promise<void>>(
      () => new Promise<void>((resolve) => releaseDelays.push(resolve)),
    );
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
      random: () => 0,
    });
    const request = {
      body: new TextEncoder().encode("telemetry"),
      contentType: "application/json",
    };

    const firstSend = sender.send(request);
    await vi.waitFor(() => expect(delay).toHaveBeenCalledTimes(1));
    const secondSend = sender.send(request);
    await vi.waitFor(() => expect(delay).toHaveBeenCalledTimes(2));

    releaseDelays[0]();
    await vi.waitFor(() => expect(delay).toHaveBeenCalledTimes(3));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(delay.mock.calls[2][0]).toBeGreaterThan(19_000);
    expect(delay.mock.calls[2][0]).toBeLessThanOrEqual(20_000);

    releaseDelays[1]();
    releaseDelays[2]();
    await expect(Promise.all([firstSend, secondSend])).resolves.toEqual([
      expect.objectContaining({ statusCode: 200 }),
      expect.objectContaining({ statusCode: 200 }),
    ]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it.each(["31", "86400"])(
    "fails waiting sends when a concurrent response extends the throttle by %s seconds",
    async (retryAfter) => {
      const clock = installFakeClock();
      vi.stubGlobal("CompressionStream", undefined);
      vi.spyOn(Response.prototype, "text").mockResolvedValue("");
      let resolveSecondFetch!: (response: Response) => void;
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "2" } }))
        .mockImplementationOnce(
          () => new Promise<Response>((resolve) => (resolveSecondFetch = resolve)),
        );
      const sender = new Sender({ endpoint: "https://example.test/v2/track", fetch });
      const request = {
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
      };
      const finished = vi.fn();
      const sends = Promise.allSettled([sender.send(request), sender.send(request)]).then(finished);
      await clock.advance(0);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(1);

      resolveSecondFetch(
        new Response(null, { status: 429, headers: { "retry-after": retryAfter } }),
      );
      await clock.advance(2_000);
      expect(finished).toHaveBeenCalledExactlyOnceWith([
        {
          status: "rejected",
          reason: expect.objectContaining({
            message: expect.stringContaining("retry-wait budget"),
          }),
        },
        {
          status: "rejected",
          reason: expect.objectContaining({
            message: expect.stringContaining("retry-wait budget"),
          }),
        },
      ]);
      await sends;
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("retries only retriable envelopes from a partial response", async () => {
    const envelopes = [createEnvelope("first"), createEnvelope("second"), createEnvelope("third")];
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            itemsReceived: 3,
            itemsAccepted: 0,
            errors: [
              { index: 0, statusCode: 500, message: "Server error" },
              { index: 1, statusCode: 400, message: "Invalid envelope" },
              { index: 2, statusCode: 500, message: "Telemetry sampled out." },
            ],
          }),
          { status: 206 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const sender = new Sender({
      endpoint: "https://dc.services.visualstudio.com/v2.1/track",
      fetch,
      delay: () => Promise.resolve(),
      random: () => 0,
    });

    await sender.send({
      body: new TextEncoder().encode(JSON.stringify(envelopes)),
      contentType: "application/json",
      envelopes,
    });

    expect(fetch).toHaveBeenCalledTimes(2);
    const retryInit = fetch.mock.calls[1][1];
    await expect(decompress(retryInit?.body as Uint8Array<ArrayBuffer>)).resolves.toEqual(
      new TextEncoder().encode(JSON.stringify([envelopes[0]])),
    );
  });

  it("does not retry a non-retriable response", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response("invalid", { status: 400 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
    });

    await expect(
      sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" }),
    ).resolves.toMatchObject({ statusCode: 400 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  it("does not retry a malformed partial response", async () => {
    const envelopes = [createEnvelope("first")];
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response("invalid response", { status: 206 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
    });

    await expect(
      sender.send({
        body: new TextEncoder().encode(JSON.stringify(envelopes)),
        contentType: "application/json",
        envelopes,
      }),
    ).resolves.toMatchObject({ statusCode: 206 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  it("throttles concurrent sends while offline retention is pending", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        new Response("invalid response", { status: 206, headers: { "retry-after": "60" } }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const sender = new Sender({ endpoint: "https://example.test/v2.1/track", fetch });
    const envelopes = [createEnvelope("first")];
    const request = {
      body: new TextEncoder().encode(JSON.stringify(envelopes)),
      contentType: "application/json",
      envelopes,
    };
    let concurrent: PromiseSettledResult<unknown> | undefined;
    await expect(
      sender.send({
        ...request,
        retainOffline: async () => {
          [concurrent] = await Promise.allSettled([sender.send(request)]);
          return true;
        },
      }),
    ).resolves.toMatchObject({ statusCode: 206 });

    expect(concurrent).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: expect.stringContaining("retry-wait budget") }),
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("stops after the maximum retry count", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(() => Promise.resolve(new Response("unavailable", { status: 503 })));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
      random: () => 0,
    });

    await expect(
      sender.send({ body: new TextEncoder().encode("telemetry"), contentType: "application/json" }),
    ).resolves.toMatchObject({ statusCode: 503 });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(delay).toHaveBeenCalledTimes(3);
  });

  it("does not schedule a retry during unload", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(new Response("unavailable", { status: 503 }));
    const delay = vi.fn<(delayMs: number) => Promise<void>>().mockResolvedValue(undefined);
    const sender = new Sender({
      endpoint: "https://example.test/v2.1/track",
      fetch,
      delay,
    });

    await expect(
      sender.send({
        body: new TextEncoder().encode("telemetry"),
        contentType: "application/json",
        unloading: true,
      }),
    ).resolves.toMatchObject({ statusCode: 503 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });
});

function createEnvelope(name: string): AzureMonitorEnvelope {
  return {
    name,
    time: "2026-09-23T00:00:00.000Z",
    iKey: "00000000-0000-0000-0000-000000000000",
    sampleRate: 100,
    tags: {},
    ver: 1,
    data: {
      baseType: "EventData",
      baseData: { ver: 2, name },
    },
  };
}

async function decompress(body: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([body]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function redirectedResponse(url: string): Response {
  const response = new Response(null, { status: 200 });
  Object.defineProperties(response, {
    redirected: { value: true },
    url: { value: url },
  });
  return response;
}
