// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AzureMonitorExportClient,
  offlinePolicies,
  type AzureMonitorOptions,
} from "../../../src/exporter/base.js";
import { beginUnloading, endUnloading } from "../../../src/exporter/common.js";
import { MAX_BEACON_BODY_SIZE } from "../../../src/exporter/constants.js";
import type { OnCompleteCallback, SendPOSTFunction } from "../../../src/index.js";
import { createOfflineDelivery } from "../../../src/exporter/offlineDelivery.js";
import { OfflineStore, StorageProviders } from "../../../src/storage/offlineStore.js";
import {
  MAX_SESSION_BUFFER_AGE_MS,
  MAX_SESSION_BUFFER_LENGTH,
  SESSION_BUFFER_KEY_PREFIX,
  SessionBuffer,
  sessionBufferStorage,
} from "../../../src/exporter/sessionBuffer.js";
import { spanToEnvelope } from "../../../src/exporter/spanUtils.js";
import type { AzureMonitorEnvelope, MetricData } from "../../../src/exporter/telemetryModels.js";
import { TEST_INSTRUMENTATION_KEY } from "../../fixtures/azureMonitor.js";
import {
  MemoryStorage,
  setSessionStorage,
  testSessionStorage,
} from "../../fixtures/sessionStorageSetup.js";
import { createReadableSpan } from "../../fixtures/telemetry.js";

const OTHER_INSTRUMENTATION_KEY = "00000000-0000-4000-8000-000000000002";
const endpoint = "https://example.test";
const connectionString = (key = TEST_INSTRUMENTATION_KEY): string =>
  `InstrumentationKey=${key};IngestionEndpoint=${endpoint}`;

let page = 0;
const clients: AzureMonitorExportClient[] = [];
const hanging: Array<(response: Response) => void> = [];

/** A response that stays pending until settled, like a request cut off by navigation. */
const hang = (): Promise<Response> => new Promise((resolve) => hanging.push(resolve));

function settleHanging(status: number): void {
  for (const resolve of hanging.splice(0)) resolve(new Response("", { status }));
}

/** Simulates a new document in the same tab, which has its own `performance.timeOrigin`. */
function loadPage(): void {
  page++;
  Object.defineProperty(performance, "timeOrigin", {
    configurable: true,
    value: 1_700_000_000_000 + page,
  });
}

/** Simulates `pagehide`, which releases buffered telemetry to the next document. */
function hidePage(): void {
  window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
}

/** Simulates a back/forward cache restore of the hidden document. */
function restorePage(): void {
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
}

function breezeResponse(
  errors: Array<{ index: number; statusCode: number }>,
  headers = {},
  itemsReceived = 3,
) {
  return new Response(
    JSON.stringify({
      itemsReceived,
      itemsAccepted: itemsReceived - errors.length,
      errors: errors.map((error) => ({ ...error, message: "error" })),
    }),
    { status: 206, headers },
  );
}

function createClient(options: Partial<AzureMonitorOptions> = {}): AzureMonitorExportClient {
  const client = new AzureMonitorExportClient({ connectionString: connectionString(), ...options });
  clients.push(client);
  return client;
}

function envelope(name = "span"): AzureMonitorEnvelope {
  return spanToEnvelope(createReadableSpan({ name }), TEST_INSTRUMENTATION_KEY);
}

function exportAsync(
  client: AzureMonitorExportClient,
  envelopes: readonly AzureMonitorEnvelope[],
): Promise<ExportResult> {
  return new Promise((resolve) => client.export(envelopes, resolve));
}

function stubFetch(
  respond: () => Promise<Response> | Response = () => new Response("", { status: 200 }),
) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => respond());
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

/** Names of the envelopes in each request body, in send order. */
function sentNames(fetch: ReturnType<typeof stubFetch>): string[][] {
  return fetch.mock.calls.map(([, init]) =>
    (JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as AzureMonitorEnvelope[]).map(
      (item) => (item.data.baseData as { name?: string }).name ?? "",
    ),
  );
}

function bufferKeys(): string[] {
  return Array.from({ length: testSessionStorage.length }, (_, index) =>
    testSessionStorage.key(index),
  ).filter((key): key is string => key?.startsWith(SESSION_BUFFER_KEY_PREFIX) === true);
}

async function reportedCounts(
  fetch: ReturnType<typeof stubFetch>,
): Promise<Record<string, number>> {
  const [url, init] = fetch.mock.calls.at(-1)!;
  const metrics: AzureMonitorEnvelope<MetricData>[] = await new Request(url, init).json();
  const entries = metrics.map(
    ({ data: { baseData } }) =>
      [
        [
          baseData.metrics[0].name,
          baseData.properties?.telemetryType,
          baseData.properties?.dropCode,
        ]
          .filter(Boolean)
          .join(":"),
        baseData.metrics[0].value,
      ] as const,
  );
  expect(new Set(entries.map(([key]) => key)).size).toBe(entries.length);
  return Object.fromEntries(entries);
}

beforeEach(() => {
  loadPage();
});

afterEach(async () => {
  settleHanging(200);
  await Promise.allSettled(clients.splice(0).map((client) => client.shutdown()));
  delete (performance as { timeOrigin?: number }).timeOrigin;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Azure Monitor offline delivery", () => {
  function offlineClient(
    storageKeyPrefix: string,
    key = TEST_INSTRUMENTATION_KEY,
    providers: readonly (1 | 2 | 3)[] = [StorageProviders.LocalStorage],
    transport?: SendPOSTFunction,
    maxStorageSizeInBytes?: number,
  ) {
    const options: AzureMonitorOptions = {
      connectionString: connectionString(key),
      ...(transport && { httpXHROverride: { sendPOST: transport }, alwaysUseXhrOverride: true }),
    };
    offlinePolicies.set(options, (destination) =>
      createOfflineDelivery(destination, {
        enabled: true,
        storageKeyPrefix,
        providers,
        maxStorageSizeInBytes,
      }),
    );
    const client = new AzureMonitorExportClient(options);
    clients.push(client);
    return client;
  }

  it("replays a saved batch once across two clients without mirroring it to sessionStorage", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetch = stubFetch();
    const prefix = crypto.randomUUID();
    const client = offlineClient(prefix);
    const item = envelope("offline span");
    expect(await exportAsync(client, [item])).toMatchObject({ code: ExportResultCode.SUCCESS });
    expect(fetch).not.toHaveBeenCalled();
    expect(bufferKeys()).toEqual([]);
    await client.shutdown();
    online.mockReturnValue(true);
    await offlineClient(prefix, OTHER_INSTRUMENTATION_KEY).forceFlush();
    expect(fetch).not.toHaveBeenCalled();
    const first = offlineClient(prefix);
    const second = offlineClient(prefix);
    await Promise.all([first.forceFlush(), second.forceFlush()]);
    expect(sentNames(fetch)).toEqual([["offline span"]]);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`${endpoint}/v2/track`);
    expect(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))).toEqual([item]);
  });

  it.each([
    [StorageProviders.LocalStorage, false],
    [StorageProviders.IndexedDb, false],
    [StorageProviders.LocalStorage, true],
  ] as const)(
    "shares a replay cooldown across clients using provider %i (live response: %s)",
    async (provider, live) => {
      vi.stubGlobal(
        "localStorage",
        provider === StorageProviders.LocalStorage ? new MemoryStorage() : undefined,
      );
      const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      let request = 0;
      const fetch = stubFetch(() =>
        ++request === 1
          ? new Response("", { status: 503, headers: { "Retry-After": "60" } })
          : new Response(""),
      );
      const prefix = crypto.randomUUID();
      const first = offlineClient(prefix, TEST_INSTRUMENTATION_KEY, [provider]);
      if (!live) await exportAsync(first, [envelope("throttled")]);
      clock.mockReturnValue(now + 1);
      await exportAsync(first, [envelope("queued")]);
      online.mockReturnValue(true);
      // A separate sender learns the header from a live request before replay starts.
      if (live) {
        online.mockReturnValue(false);
        const sender = offlineClient(prefix, TEST_INSTRUMENTATION_KEY, [provider]);
        online.mockReturnValue(true);
        await exportAsync(sender, [envelope("throttled")]);
        await sender.shutdown();
      } else await first.forceFlush();
      await first.shutdown();

      const second = offlineClient(prefix, TEST_INSTRUMENTATION_KEY, [provider]);
      await second.forceFlush();
      expect(sentNames(fetch)).toEqual([["throttled"]]);
      clock.mockReturnValue(now + 60_002);
      await second.forceFlush();
      expect(sentNames(fetch)[0]).toEqual(["throttled"]);
      expect(sentNames(fetch).slice(1)).toEqual(
        expect.arrayContaining([["throttled"], ["queued"]]),
      );
      expect(fetch).toHaveBeenCalledTimes(3);
    },
  );

  it("pauses another client's replay as soon as a live Retry-After header arrives", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const response = new Response("", { status: 503, headers: { "Retry-After": "60" } });
    let finishBody!: () => void;
    const body = new Promise<string>((resolve) => {
      finishBody = () => resolve("");
    });
    const readBody = vi.spyOn(response, "text").mockReturnValue(body);
    let request = 0;
    const fetch = stubFetch(() => (++request === 1 ? response : new Response("")));
    const prefix = crypto.randomUUID();
    const live = offlineClient(prefix);
    const replay = offlineClient(prefix);
    await exportAsync(replay, [envelope("queued")]);
    online.mockReturnValue(true);
    const liveExport = exportAsync(live, [envelope("live")]);
    try {
      await vi.waitFor(() => expect(readBody).toHaveBeenCalledOnce());
      await replay.forceFlush();
      expect(sentNames(fetch)).toEqual([["live"]]);
    } finally {
      finishBody();
      await liveExport;
    }
  });

  it("defers an adopted batch until the shared Retry-After deadline", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const response = new Response("", { status: 503, headers: { "Retry-After": "60" } });
    let finishBody!: () => void;
    const body = new Promise<string>((resolve) => {
      finishBody = () => resolve("");
    });
    const readBody = vi.spyOn(response, "text").mockReturnValue(body);
    const fetch = stubFetch().mockResolvedValueOnce(response);
    const prefix = crypto.randomUUID();
    const original = offlineClient(prefix);
    const delivery = exportAsync(original, [envelope("adopted during cooldown")]);
    try {
      await vi.waitFor(() => expect(readBody).toHaveBeenCalledOnce());
      hidePage();
      loadPage();
      const replacement = offlineClient(prefix);
      restorePage();
      await replacement.forceFlush();
      expect(fetch).toHaveBeenCalledOnce();
      expect(bufferKeys()).toEqual([]);

      clock.mockReturnValue(now + 60_001);
      await replacement.forceFlush();
      expect(sentNames(fetch)).toEqual([["adopted during cooldown"], ["adopted during cooldown"]]);
    } finally {
      finishBody();
      await delivery;
    }
  });

  it.each([false, true])("rechecks adopted cooldown (shutdown: %s)", async (shutdown) => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const prefix = crypto.randomUUID();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const store = new OfflineStore(`${TEST_INSTRUMENTATION_KEY}|${endpoint}`, {
      enabled: true,
      storageKeyPrefix: prefix,
      providers: [StorageProviders.LocalStorage],
    });
    expect(await store.writeCooldown(now + 60_000)).toBe(true);
    const fetch = stubFetch().mockImplementationOnce(hang);
    const original = offlineClient(prefix);
    const delivery = exportAsync(original, [envelope("adopted while storage is blocked")]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const getItem = storage.getItem.bind(storage);
    const read = vi.spyOn(storage, "getItem").mockImplementation((key) => {
      if (key.endsWith("|cooldown")) throw new DOMException("Access denied", "SecurityError");
      return getItem(key);
    });
    hidePage();
    loadPage();
    const replacement = offlineClient(prefix);
    restorePage();
    await replacement.forceFlush();
    expect(fetch).toHaveBeenCalledOnce();
    expect(bufferKeys()).toHaveLength(1);
    if (shutdown) {
      await replacement.shutdown();
      expect(bufferKeys()).toHaveLength(1);
      loadPage();
    }
    read.mockRestore();
    const active = shutdown ? offlineClient(prefix) : replacement;
    await active.forceFlush();
    expect(fetch).toHaveBeenCalledOnce();
    expect(bufferKeys()).toHaveLength(0);
    clock.mockReturnValue(now + 60_001);
    await active.forceFlush();
    expect(fetch).toHaveBeenCalledTimes(2);
    settleHanging(200);
    await delivery;
  });

  it("lets another client save and replay while a custom send holds a batch claim", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const prefix = crypto.randomUUID();
    let acknowledge: OnCompleteCallback | undefined;
    const sendPOST = vi.fn<SendPOSTFunction>((_payload, complete) => {
      acknowledge = complete;
    });
    const fetch = stubFetch();
    const first = offlineClient(prefix, TEST_INSTRUMENTATION_KEY, undefined, sendPOST);
    await exportAsync(first, [envelope("claimed")]);
    online.mockReturnValue(true);
    const replay = first.forceFlush();
    try {
      await vi.waitFor(() => expect(sendPOST).toHaveBeenCalledOnce());
      online.mockReturnValue(false);
      const second = offlineClient(prefix);
      expect(await exportAsync(second, [envelope("second batch")])).toMatchObject({
        code: ExportResultCode.SUCCESS,
      });
      expect(bufferKeys()).toEqual([]);
      online.mockReturnValue(true);
      await second.forceFlush();
      expect(sentNames(fetch)).toEqual([["second batch"]]);
      acknowledge?.(200, {});
      await replay;
      await second.forceFlush();
      expect(sentNames(fetch)).toEqual([["second batch"]]);
      expect(sendPOST).toHaveBeenCalledOnce();
    } finally {
      acknowledge?.(200, {});
    }
  });

  it("replays a new save when its timer fires during a pending adopted send", async () => {
    try {
      const storage = new MemoryStorage();
      vi.stubGlobal("localStorage", storage);
      const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
      const prefix = crypto.randomUUID();
      const originalFetch = stubFetch(hang);
      const original = offlineClient(prefix);
      const delivery = exportAsync(original, [envelope("adopted")]);
      await vi.waitFor(() => expect(originalFetch).toHaveBeenCalledOnce());

      const getItem = storage.getItem.bind(storage);
      const read = vi.spyOn(storage, "getItem").mockImplementation((key) => {
        if (key.endsWith("|cooldown")) throw new DOMException("Access denied", "SecurityError");
        return getItem(key);
      });
      hidePage();
      loadPage();
      const fetch = stubFetch().mockImplementationOnce(hang);
      const replacement = offlineClient(prefix);
      restorePage();
      await replacement.forceFlush();
      expect(fetch).not.toHaveBeenCalled();

      read.mockRestore();
      const replay = replacement.forceFlush();
      await vi.waitFor(() => expect(sentNames(fetch)).toEqual([["adopted"]]));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      online.mockReturnValueOnce(false);
      expect(await exportAsync(replacement, [envelope("new save")])).toMatchObject({
        code: ExportResultCode.SUCCESS,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      vi.useRealTimers();
      expect(sentNames(fetch)).toEqual([["adopted"]]);
      settleHanging(200);
      await Promise.all([delivery, replay]);
      expect(sentNames(fetch)).toEqual([["adopted"], ["new save"]]);
    } finally {
      settleHanging(200);
      vi.useRealTimers();
    }
  });

  it("replays a ready batch behind ten batches claimed by other clients", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const prefix = crypto.randomUUID();
    const namespace = `${TEST_INSTRUMENTATION_KEY}|${endpoint}`;
    const store = new OfflineStore(namespace, {
      enabled: true,
      storageKeyPrefix: prefix,
      providers: [StorageProviders.LocalStorage],
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const locks: Promise<unknown>[] = [];
    try {
      for (let i = 0; i < 10; i++) {
        const id = await store.add(JSON.stringify([envelope(`claimed ${i}`)]));
        const name = `opentelemetry-offline|${JSON.stringify([prefix, namespace])}|batch|${id}`;
        await new Promise<void>((resolve) => {
          locks.push(
            navigator.locks.request(name, () => {
              resolve();
              return held;
            }),
          );
        });
      }
      clock.mockReturnValue(now + 1);
      await store.add(JSON.stringify([envelope("ready behind claims")]));
      const fetch = stubFetch();
      await offlineClient(prefix).forceFlush();
      expect(sentNames(fetch)).toEqual([["ready behind claims"]]);
    } finally {
      release();
      await Promise.all(locks);
    }
  });

  it("does not evict a claimed batch under storage pressure", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const prefix = crypto.randomUUID();
    let acknowledge: OnCompleteCallback | undefined;
    const sendPOST = vi.fn<SendPOSTFunction>((_payload, complete) => {
      acknowledge = complete;
    });
    const first = offlineClient(prefix, TEST_INSTRUMENTATION_KEY, undefined, sendPOST);
    const claimed = envelope("claimed under pressure");
    await exportAsync(first, [claimed]);
    online.mockReturnValue(true);
    const replay = first.forceFlush();
    try {
      await vi.waitFor(() => expect(sendPOST).toHaveBeenCalledOnce());
      online.mockReturnValue(false);
      const second = offlineClient(
        prefix,
        TEST_INSTRUMENTATION_KEY,
        undefined,
        undefined,
        JSON.stringify([claimed]).length + 300,
      );
      await exportAsync(second, [envelope("new under pressure")]);
      expect(bufferKeys()).toHaveLength(1);
    } finally {
      acknowledge?.(200, {});
      await replay;
    }
  });

  it("does not resend a replay acknowledged by a custom transport after the fetch timeout", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const timeout = new AbortController();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms === 5_000 ? timeout.signal : nativeTimeout(ms),
    );
    let acknowledge: OnCompleteCallback | undefined;
    const sendPOST = vi.fn<SendPOSTFunction>((_payload, complete) => {
      if (acknowledge) complete(200, {});
      else acknowledge = complete;
    });
    const client = offlineClient(
      crypto.randomUUID(),
      TEST_INSTRUMENTATION_KEY,
      [StorageProviders.LocalStorage],
      sendPOST,
    );
    await exportAsync(client, [envelope("slow acknowledgement")]);
    online.mockReturnValue(true);
    const replay = client.forceFlush();
    await vi.waitFor(() => expect(sendPOST).toHaveBeenCalledOnce());
    clock.mockReturnValue(now + 5_001);
    timeout.abort();
    acknowledge?.(200, {});
    await replay;
    clock.mockReturnValue(now + 70_000);
    await client.forceFlush();
    expect(sendPOST).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "preserves a session batch after cleanup fails (durable removal also fails: %s)",
    async (rollbackFails) => {
      const storage = new MemoryStorage();
      vi.stubGlobal("localStorage", storage);
      const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const fetch = stubFetch();
      const prefix = crypto.randomUUID();
      const original = offlineClient(prefix);
      const removeDurable = storage.removeItem.bind(storage);
      const rollback = vi.spyOn(storage, "removeItem").mockImplementation((key) => {
        if (rollbackFails && !key.endsWith("|probe"))
          throw new DOMException("Rollback failed", "SecurityError");
        removeDurable(key);
      });
      const remove = vi.spyOn(testSessionStorage, "removeItem").mockImplementation(() => {
        throw new DOMException("Cleanup failed", "SecurityError");
      });
      const setItem = testSessionStorage.setItem.bind(testSessionStorage);
      const write = vi.spyOn(testSessionStorage, "setItem").mockImplementation((key, value) => {
        if (value === "[0]") throw new DOMException("Cleanup failed", "SecurityError");
        setItem(key, value);
      });
      await exportAsync(original, [envelope("rolled back")]);
      expect(storage.length).toBe(rollbackFails ? 1 : 0);
      expect(bufferKeys()).toHaveLength(1);
      expect(fetch).not.toHaveBeenCalled();

      remove.mockRestore();
      write.mockRestore();
      rollback.mockRestore();
      clock.mockReturnValue(now + 60_001);
      // Rewrite the snapshot after recovery before another document has a chance to adopt it.
      expect(await exportAsync(original, [envelope("next batch")])).toMatchObject({
        code: ExportResultCode.SUCCESS,
      });
      hidePage();
      loadPage();
      online.mockReturnValue(true);
      const replacement = offlineClient(prefix);
      restorePage();
      await replacement.forceFlush();
      expect(sentNames(fetch)).toEqual(expect.arrayContaining([["rolled back"], ["next batch"]]));
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("drains a healthy fallback while retrying failed cleanup without resending", async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetch = stubFetch();
    const prefix = crypto.randomUUID();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const providers = [StorageProviders.LocalStorage, StorageProviders.SessionStorage];
    const fallback = new OfflineStore(`${TEST_INSTRUMENTATION_KEY}|${endpoint}`, {
      enabled: true,
      storageKeyPrefix: prefix,
      providers: [StorageProviders.SessionStorage],
    });
    const first = offlineClient(prefix);
    expect(await exportAsync(first, [envelope("accepted")])).toMatchObject({
      code: ExportResultCode.SUCCESS,
    });
    await first.shutdown();
    clock.mockReturnValue(now + 1);
    expect(await fallback.add(JSON.stringify([envelope("fallback")]))).toEqual(expect.any(String));
    const second = offlineClient(prefix, TEST_INSTRUMENTATION_KEY, providers);
    const storedKey = storage.key(0);
    const removeItem = storage.removeItem.bind(storage);
    const remove = vi.spyOn(storage, "removeItem").mockImplementation((key) => {
      if (key === storedKey) throw new DOMException("Batch removal failed", "SecurityError");
      removeItem(key);
    });
    online.mockReturnValue(true);
    await second.forceFlush();
    expect(storage.length).toBe(1);
    expect(await fallback.read()).toEqual([]);
    expect(sentNames(fetch)).toEqual([["accepted"], ["fallback"]]);

    await second.shutdown();
    const replacement = offlineClient(prefix);
    await replacement.forceFlush();
    expect(storage.length).toBe(1);
    expect(sentNames(fetch)).toEqual([["accepted"], ["fallback"]]);
    remove.mockRestore();
    await replacement.forceFlush();
    expect(storage.length).toBe(0);
    expect(sentNames(fetch)).toEqual([["accepted"], ["fallback"]]);
  });

  it("keeps only the retriable envelopes after partial acceptance and waits out Retry-After", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let request = 0;
    const fetch = stubFetch(() =>
      ++request === 1
        ? breezeResponse(
            [
              { index: 1, statusCode: 503 },
              { index: 2, statusCode: 400 },
            ],
            { "Retry-After": "60" },
          )
        : new Response("", { status: 200 }),
    );
    const prefix = crypto.randomUUID();
    const client = offlineClient(prefix);
    expect(
      await exportAsync(client, [envelope("accepted"), envelope("retry"), envelope("rejected")]),
    ).toMatchObject({
      code: ExportResultCode.SUCCESS,
    });
    online.mockReturnValue(true);
    await client.forceFlush();
    await client.shutdown();
    const replacement = offlineClient(prefix);
    await replacement.forceFlush();
    expect(sentNames(fetch)).toEqual([["accepted", "retry", "rejected"]]);
    clock.mockReturnValue(now + 60_001);
    await replacement.forceFlush();
    expect(sentNames(fetch)).toEqual([["accepted", "retry", "rejected"], ["retry"]]);
  });

  it.each([0, 10])("repairs a failed partial update with %i newer batches ready", async (ready) => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let request = 0;
    const fetch = stubFetch(() =>
      ++request === 1
        ? breezeResponse(
            [
              { index: 1, statusCode: 503 },
              { index: 2, statusCode: 400 },
            ],
            { "Retry-After": "60" },
          )
        : new Response(""),
    );
    const prefix = crypto.randomUUID();
    const client = offlineClient(prefix);
    expect(
      await exportAsync(client, [envelope("accepted"), envelope("retry"), envelope("rejected")]),
    ).toMatchObject({ code: ExportResultCode.SUCCESS });
    const key = storage.key(0)!;
    const original = storage.getItem(key);
    const setItem = storage.setItem.bind(storage);
    const write = vi.spyOn(storage, "setItem").mockImplementation((name, value) => {
      if (name === key) throw new DOMException("Batch update failed", "QuotaExceededError");
      setItem(name, value);
    });
    online.mockReturnValue(true);
    await client.forceFlush();
    expect(write.mock.calls.filter(([name]) => name === key)).toHaveLength(2);
    expect(storage.getItem(key)).toBe(original);
    await client.shutdown();

    const replacement = offlineClient(prefix);
    await replacement.forceFlush();
    expect(sentNames(fetch)).toEqual([["accepted", "retry", "rejected"]]);
    expect(storage.getItem(key)).toBe(original);
    write.mockRestore();
    if (ready === 0) {
      await replacement.forceFlush();
      expect(storage.getItem(key)).not.toBe(original);
      expect(sentNames(fetch)).toEqual([["accepted", "retry", "rejected"]]);
    }
    clock.mockReturnValue(now + 60_001);
    const store = new OfflineStore(`${TEST_INSTRUMENTATION_KEY}|${endpoint}`, {
      enabled: true,
      storageKeyPrefix: prefix,
      providers: [StorageProviders.LocalStorage],
    });
    for (let index = 0; index < ready; index++) {
      await store.add(JSON.stringify([envelope(`ready ${index}`)]));
    }
    await replacement.forceFlush();
    expect(sentNames(fetch).slice(0, 2)).toEqual([["accepted", "retry", "rejected"], ["retry"]]);
    await replacement.forceFlush();
    expect(fetch).toHaveBeenCalledTimes(2 + ready);
    expect(storage.getItem(key)).toBeNull();
  });

  it("reports a failed export if offline storage is unavailable", async () => {
    vi.stubGlobal("localStorage", undefined);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetch = stubFetch();
    expect(await exportAsync(offlineClient(crypto.randomUUID()), [envelope()])).toMatchObject({
      code: ExportResultCode.FAILED,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps an in-flight live batch available for same-tab navigation", async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    let calls = 0;
    const fetch = stubFetch(() => (++calls === 1 ? hang() : new Response("")));
    const prefix = crypto.randomUUID();
    const original = offlineClient(prefix);
    const delivery = exportAsync(original, [envelope("in flight")]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(bufferKeys()).toHaveLength(1);
    hidePage();
    loadPage();
    const replacement = offlineClient(prefix);
    restorePage();
    await replacement.forceFlush();
    expect(fetch).toHaveBeenCalledTimes(2);
    settleHanging(503);
    await delivery;
    expect(sentNames(fetch)).toEqual([["in flight"], ["in flight"]]);
    expect(bufferKeys()).toEqual([]);
    expect(storage.length).toBe(0);
  });

  it("writes to the fallback when the selected primary stops accepting batches", async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const fetch = stubFetch();
    const client = offlineClient(crypto.randomUUID(), TEST_INSTRUMENTATION_KEY, [
      StorageProviders.LocalStorage,
      StorageProviders.SessionStorage,
    ]);
    await client.forceFlush();
    vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("Storage access revoked", "SecurityError");
    });
    online.mockReturnValue(false);
    expect(await exportAsync(client, [envelope("fallback write")])).toMatchObject({
      code: ExportResultCode.SUCCESS,
    });
    expect(bufferKeys()).toEqual([]);
    online.mockReturnValue(true);
    await client.forceFlush();
    expect(sentNames(fetch)).toEqual([["fallback write"]]);
  });

  it("persists an adopted batch when the replacement page is offline", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    let calls = 0;
    const fetch = stubFetch(() => (++calls === 1 ? hang() : new Response("")));
    const prefix = crypto.randomUUID();
    const original = offlineClient(prefix);
    const delivery = exportAsync(original, [envelope("adopted offline")]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    hidePage();
    loadPage();
    online.mockReturnValue(false);
    const replacement = offlineClient(prefix);
    restorePage();
    await replacement.forceFlush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bufferKeys()).toEqual([]);
    settleHanging(200);
    await delivery;
    online.mockReturnValue(true);
    await replacement.forceFlush();
    expect(sentNames(fetch)).toEqual([["adopted offline"], ["adopted offline"]]);
  });

  it("replays a ready batch behind an older deferred batch", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetch = stubFetch();
    const prefix = crypto.randomUUID();
    const store = new OfflineStore(`${TEST_INSTRUMENTATION_KEY}|${endpoint}`, {
      enabled: true,
      storageKeyPrefix: prefix,
      providers: [StorageProviders.LocalStorage],
    });
    const deferred = await store.add(
      JSON.stringify([envelope("deferred")]),
      0,
      Date.now() + 60_000,
    );
    const client = offlineClient(prefix);
    await exportAsync(client, [envelope("ready")]);
    online.mockReturnValue(true);
    await client.forceFlush();
    expect(sentNames(fetch)).toEqual([["ready"]]);
    expect(await store.read()).toEqual([expect.objectContaining({ id: deferred })]);
  });

  it("keeps unload requests on the synchronous session buffer", async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetch = stubFetch(hang);
    const client = offlineClient(crypto.randomUUID());
    beginUnloading();
    try {
      const delivery = exportAsync(client, [envelope("unload")]);
      expect(bufferKeys()).toEqual([]);
      expect(storage.length).toBe(0);
      settleHanging(503);
      await delivery;
      expect(sentNames(fetch)).toEqual([["unload"]]);
      expect(bufferKeys()).toHaveLength(1);
      expect(storage.length).toBe(0);
    } finally {
      endUnloading();
    }
  });

  it("starts replay when the browser reports that it is online", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetch = stubFetch();
    const client = offlineClient(crypto.randomUUID());
    expect(await exportAsync(client, [envelope("reconnect")])).toMatchObject({
      code: ExportResultCode.SUCCESS,
    });
    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(() => expect(sentNames(fetch)).toEqual([["reconnect"]]));
  });

  it("recovers batches from a previously selected fallback provider", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const fetch = stubFetch();
    const prefix = crypto.randomUUID();
    const fallback = new OfflineStore(`${TEST_INSTRUMENTATION_KEY}|${endpoint}`, {
      enabled: true,
      storageKeyPrefix: prefix,
      providers: [StorageProviders.SessionStorage],
    });
    expect(await fallback.add(JSON.stringify([envelope("fallback")]))).toEqual(expect.any(String));
    const client = offlineClient(prefix, TEST_INSTRUMENTATION_KEY, [
      StorageProviders.LocalStorage,
      StorageProviders.SessionStorage,
    ]);
    await client.forceFlush();
    expect(sentNames(fetch)).toEqual([["fallback"]]);
    expect(await fallback.read()).toEqual([]);
  });

  it("persists the retriable subset after the live retry budget is exhausted", async () => {
    vi.stubGlobal("localStorage", new MemoryStorage());
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let first = true;
    const fetch = stubFetch(() => {
      if (!first) return new Response("", { status: 200 });
      first = false;
      return breezeResponse([{ index: 1, statusCode: 503 }], { "Retry-After": "60" }, 2);
    });
    const prefix = crypto.randomUUID();
    const client = offlineClient(prefix);
    await client.forceFlush();
    expect(await exportAsync(client, [envelope("accepted"), envelope("retry")])).toMatchObject({
      code: ExportResultCode.SUCCESS,
    });
    expect(await exportAsync(client, [envelope("throttled before send")])).toMatchObject({
      code: ExportResultCode.SUCCESS,
    });
    await client.shutdown();
    const replacement = offlineClient(prefix);
    await replacement.forceFlush();
    expect(sentNames(fetch)).toEqual([["accepted", "retry"]]);
    clock.mockReturnValue(now + 60_001);
    await replacement.forceFlush();
    expect(sentNames(fetch).slice(1)).toEqual(
      expect.arrayContaining([["retry"], ["throttled before send"]]),
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not open durable storage when all SDK storage is disabled", async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const set = vi.spyOn(storage, "setItem");
    const fetch = stubFetch();
    const options = { connectionString: connectionString() };
    sessionBufferStorage.set(options, null);
    offlinePolicies.set(options, (destination) =>
      createOfflineDelivery(destination, { enabled: true }),
    );
    const client = new AzureMonitorExportClient(options);
    clients.push(client);
    expect(await exportAsync(client, [envelope("normal send")])).toMatchObject({
      code: ExportResultCode.SUCCESS,
    });
    expect(set).not.toHaveBeenCalled();
    expect(sentNames(fetch)).toEqual([["normal send"]]);
  });
});

describe("Azure Monitor sessionStorage buffer", () => {
  it("recovers an unpersisted oversized batch without stats after storage becomes writable", async () => {
    vi.spyOn(diag, "warn").mockImplementation(() => {});
    const write = vi.spyOn(testSessionStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    const client = createClient({ sdkStats: { enabled: false } });
    const item = { ...envelope("recoverable"), tags: { large: "x".repeat(MAX_BEACON_BODY_SIZE) } };
    beginUnloading();
    try {
      await expect(exportAsync(client, [item])).resolves.toMatchObject({
        code: ExportResultCode.FAILED,
      });
    } finally {
      endUnloading();
    }
    expect(bufferKeys()).toEqual([]);
    write.mockRestore();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    hidePage();
    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["recoverable"]]);
  });

  it.each(["expiry", "shutdown", "replay"] as const)(
    "keeps retained telemetry out of drop counters when its later outcome is %s",
    async (outcome) => {
      const originalFetch = stubFetch(
        () => new Response(null, { status: 503, headers: { "retry-after": "86400" } }),
      );
      const original = createClient({ sdkStats: { enabled: true } });
      await exportAsync(original, [envelope("deferred")]);
      await original.forceFlush();
      expect(originalFetch).toHaveBeenCalledOnce();
      const record: unknown[][] = JSON.parse(testSessionStorage.getItem(bufferKeys()[0])!);
      expect(record.slice(1).every((entry) => entry.length === 2)).toBe(true);
      if (outcome === "shutdown") await original.shutdown();
      else hidePage();
      if (outcome === "expiry")
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + MAX_SESSION_BUFFER_AGE_MS + 1);
      loadPage();
      const fetch = stubFetch();
      await createClient({ sdkStats: { enabled: true } }).forceFlush();
      if (outcome === "replay") {
        expect(sentNames(fetch)[0]).toEqual(["deferred"]);
        expect(await reportedCounts(fetch)).toEqual({ "Item_Success_Count:DEPENDENCY": 1 });
      } else expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("sends telemetry left unsent by the previous page first, exactly once", async () => {
    stubFetch(hang);
    void exportAsync(createClient(), [envelope("left behind")]);
    await vi.waitFor(() => expect(bufferKeys()).toHaveLength(1));
    hidePage();

    loadPage();
    const fetch = stubFetch();
    const secondPage = createClient();
    await exportAsync(secondPage, [envelope("new")]);
    await secondPage.forceFlush();

    expect(sentNames(fetch)).toEqual([["left behind"], ["new"]]);
    expect(bufferKeys()).toEqual([]);

    loadPage();
    const thirdFetch = stubFetch();
    await createClient().forceFlush();
    expect(thirdFetch).not.toHaveBeenCalled();
  });

  it("removes telemetry once ingestion accepts or permanently rejects it", async () => {
    let status = 200;
    stubFetch(() => new Response("", { status }));
    const client = createClient();

    await expect(exportAsync(client, [envelope("accepted")])).resolves.toEqual({
      code: ExportResultCode.SUCCESS,
    });
    status = 400;
    await expect(exportAsync(client, [envelope("rejected")])).resolves.toMatchObject({
      code: ExportResultCode.FAILED,
    });
    hidePage();
    expect(bufferKeys()).toEqual([]);

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps telemetry that failed with a retriable error for the next page", async () => {
    // Retry-After beyond the retry-wait budget fails the export without waiting.
    stubFetch(() => new Response("", { status: 503, headers: { "retry-after": "86400" } }));
    const client = createClient({ sdkStats: { enabled: true } });
    const count = vi.spyOn(client.itemStats!, "countEnvelopes");
    await expect(exportAsync(client, [envelope("throttled")])).resolves.toMatchObject({
      code: ExportResultCode.FAILED,
    });
    expect(count).not.toHaveBeenCalled();
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["throttled"]]);
  });

  it("retains a failed dispatched unload before deciding whether to count a drop", async () => {
    const firstFetch = stubFetch(() => Promise.reject(new TypeError("offline")));
    const client = createClient({ sdkStats: { enabled: true }, disableBeacon: true });
    const count = vi.spyOn(client.itemStats!, "countEnvelopes");
    beginUnloading();
    try {
      await expect(exportAsync(client, [envelope("deferred")])).resolves.toMatchObject({
        code: ExportResultCode.FAILED,
      });
    } finally {
      endUnloading();
    }
    expect(firstFetch).toHaveBeenCalledOnce();
    expect(count).not.toHaveBeenCalled();
    hidePage();
    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["deferred"]]);
  });

  it("does not resend unload requests the browser accepted", async () => {
    const fetch = stubFetch(hang);
    const client = createClient();
    beginUnloading();
    try {
      client.export([envelope("unload")], () => {});
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    } finally {
      endUnloading();
    }
    expect(bufferKeys()).toEqual([]);

    loadPage();
    const nextFetch = stubFetch();
    await createClient().forceFlush();
    expect(nextFetch).not.toHaveBeenCalled();
  });

  it("buffers envelopes that do not fit the unload beacon for the next page", async () => {
    stubFetch(hang);
    const client = createClient();
    const large = (name: string): AzureMonitorEnvelope => ({
      ...envelope(name),
      tags: { large: "x".repeat(MAX_BEACON_BODY_SIZE * 0.6) },
    });
    let result: ExportResult | undefined;
    hidePage();
    beginUnloading();
    try {
      client.export([large("sent"), large("dropped")], (value) => (result = value));
    } finally {
      endUnloading();
    }
    settleHanging(200);
    await vi.waitFor(() => expect(result).toBeDefined());
    expect(result?.error?.message).toBe("Unload beacon limit exceeded; sent 1 of 2 envelopes.");

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["dropped"]]);
  });

  it("buffers an unload payload that cannot fit any beacon", async () => {
    const fetch = stubFetch();
    const client = createClient();
    const oversized = {
      ...envelope("oversized"),
      tags: { large: "x".repeat(MAX_BEACON_BODY_SIZE) },
    };
    let result: ExportResult | undefined;
    hidePage();
    beginUnloading();
    try {
      client.export([oversized], (value) => (result = value));
    } finally {
      endUnloading();
    }
    expect(result?.error).toBeInstanceOf(RangeError);
    expect(fetch).not.toHaveBeenCalled();

    loadPage();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["oversized"]]);
  });

  it.each([false, true])(
    "does not rewrite an oversized unload batch just to attach stats (%s)",
    async (enabled) => {
      const client = createClient({ sdkStats: { enabled } });
      const original = testSessionStorage.setItem.bind(testSessionStorage);
      const write = vi
        .spyOn(testSessionStorage, "setItem")
        .mockImplementationOnce(original)
        .mockImplementationOnce(() => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        });
      const oversized = { ...envelope("kept"), tags: { large: "x".repeat(MAX_BEACON_BODY_SIZE) } };
      beginUnloading();
      try {
        await expect(exportAsync(client, [oversized])).resolves.toMatchObject({
          code: ExportResultCode.FAILED,
        });
      } finally {
        endUnloading();
      }
      expect(write).toHaveBeenCalledOnce();
      expect(testSessionStorage.getItem(bufferKeys()[0])).toContain("kept");
      write.mockRestore();
      hidePage();
      loadPage();
      const fetch = stubFetch();
      await createClient().forceFlush();
      expect(sentNames(fetch)).toEqual([["kept"]]);
    },
  );
  it("does not adopt telemetry from live documents or the same document", async () => {
    stubFetch(hang);
    void exportAsync(createClient(), [envelope("live")]);
    await vi.waitFor(() => expect(bufferKeys()).toHaveLength(1));

    const fetch = stubFetch();
    await createClient().forceFlush();
    loadPage();
    await createClient().forceFlush();
    expect(fetch).not.toHaveBeenCalled();
    expect(bufferKeys()).toHaveLength(1);
  });

  it("does not release a hidden but live page's telemetry", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    stubFetch(hang);
    const client = createClient();
    void exportAsync(client, [envelope("live")]);
    await vi.waitFor(() => expect(bufferKeys()).toHaveLength(1));
    // Visibility flushes run as unloads, but the document stays alive.
    beginUnloading();
    endUnloading();
    expect(testSessionStorage.getItem(bufferKeys()[0])).toMatch(/^\[0,/);

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("drops telemetry another document adopted when restored from the back/forward cache", async () => {
    stubFetch(hang);
    const original = exportAsync(createClient(), [envelope("handed off")]);
    await vi.waitFor(() => expect(bufferKeys()).toHaveLength(1));
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["handed off"]]);

    restorePage();
    // The original request now fails retriably, but the adopting document already delivered it.
    for (const resolve of hanging.splice(0)) {
      resolve(new Response("", { status: 503, headers: { "retry-after": "86400" } }));
    }
    await expect(original).resolves.toMatchObject({ code: ExportResultCode.FAILED });
    expect(bufferKeys()).toEqual([]);
  });

  it.each([200, 503])(
    "keeps a custom unload pending for handoff and ignores late status %s after adoption",
    async (status) => {
      let complete!: OnCompleteCallback;
      const sendPOST = vi.fn<SendPOSTFunction>((_payload, callback) => {
        complete = callback;
      });
      const client = createClient({ httpXHROverride: { sendPOST }, alwaysUseXhrOverride: true });
      let original: Promise<ExportResult>;
      beginUnloading();
      try {
        original = exportAsync(client, [envelope("custom handoff")]);
      } finally {
        endUnloading();
      }
      try {
        expect(sendPOST).toHaveBeenCalledOnce();
        // A custom call is not a native dispatch receipt: the next page must be able to replay it.
        expect(bufferKeys()).toHaveLength(1);
        hidePage();
        loadPage();
        const fetch = stubFetch();
        await createClient().forceFlush();
        expect(sentNames(fetch)).toEqual([["custom handoff"]]);
        restorePage();
        complete(status, {});
        await original;
        expect(sendPOST).toHaveBeenCalledOnce();
        expect(bufferKeys()).toEqual([]);
      } finally {
        complete(200, {});
        await original;
      }
    },
  );

  it("stops retrying telemetry another document adopted", async () => {
    const firstFetch = stubFetch(
      () => new Response("", { status: 503, headers: { "retry-after": "1" } }),
    );
    const client = createClient({ sdkStats: { enabled: true } });
    const count = vi.spyOn(client.itemStats!, "countEnvelopes");
    const original = exportAsync(client, [envelope("handed off")]);
    await vi.waitFor(() => expect(firstFetch).toHaveBeenCalledOnce());
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["handed off"]]);

    restorePage();
    await expect(original).resolves.toMatchObject({
      code: ExportResultCode.FAILED,
      error: { message: "Telemetry was handed off to another page." },
    });
    expect(firstFetch).toHaveBeenCalledOnce();
    expect(count.mock.calls.filter(([outcome]) => outcome !== "Success")).toEqual([]);
    expect(bufferKeys()).toEqual([]);
  });

  it("keeps only new telemetry exported on restore before the buffer reconciles", async () => {
    let client: AzureMonitorExportClient | undefined;
    // Registered before the buffer's own listener, so it runs first.
    const onShow = (): void => client?.export([envelope("restored")], () => {});
    window.addEventListener("pageshow", onShow);
    try {
      stubFetch(hang);
      client = createClient();
      void exportAsync(client, [envelope("handed off")]);
      await vi.waitFor(() => expect(bufferKeys()).toHaveLength(1));
      hidePage();

      loadPage();
      const fetch = stubFetch();
      await createClient().forceFlush();
      expect(sentNames(fetch)).toEqual([["handed off"]]);

      restorePage();
    } finally {
      window.removeEventListener("pageshow", onShow);
    }
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["restored"]]);
  });

  it("buffers retriable envelopes from a partial unload response", async () => {
    stubFetch(() =>
      breezeResponse([
        { index: 1, statusCode: 503 },
        { index: 2, statusCode: 400 },
      ]),
    );
    const client = createClient();
    let result: Promise<ExportResult>;
    beginUnloading();
    try {
      result = exportAsync(client, [envelope("accepted"), envelope("retriable"), envelope("bad")]);
    } finally {
      endUnloading();
    }
    await expect(result).resolves.toMatchObject({ code: ExportResultCode.FAILED });
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["retriable"]]);
  });

  it("keeps a dispatched batch while its partial response body is read", async () => {
    let body!: ReadableStreamDefaultController;
    const firstFetch = stubFetch(
      () =>
        new Response(new ReadableStream({ start: (controller) => void (body = controller) }), {
          status: 206,
        }),
    );
    const client = createClient();
    beginUnloading();
    try {
      void exportAsync(client, [envelope("first"), envelope("second")]);
    } finally {
      endUnloading();
    }
    await vi.waitFor(() => expect(firstFetch).toHaveBeenCalledOnce());
    // The dispatched batch left the record; the 206 headers bring it back.
    await vi.waitFor(() => expect(bufferKeys()).toHaveLength(1));
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["first", "second"]]);
    body.close();
  });

  it.each(
    [false, true].flatMap((unloading) =>
      ["not json", JSON.stringify({ itemsReceived: 1, itemsAccepted: 1, errors: [] })].map(
        (body) => ({ unloading, body }),
      ),
    ),
  )(
    "fails and retains an invalid partial response $body (unloading: $unloading)",
    async ({ unloading, body }) => {
      stubFetch(() => new Response(body, { status: 206 }));
      const client = createClient({ sdkStats: { enabled: true } });
      const count = vi.spyOn(client.itemStats!, "countEnvelopes");
      let result: Promise<ExportResult>;
      if (unloading) beginUnloading();
      try {
        result = exportAsync(client, [envelope("first"), envelope("second")]);
      } finally {
        if (unloading) endUnloading();
      }
      await expect(result).resolves.toMatchObject({
        code: ExportResultCode.FAILED,
        error: { message: "Azure Monitor export failed with HTTP 206." },
      });
      expect(count).not.toHaveBeenCalled();
      hidePage();

      loadPage();
      const fetch = stubFetch();
      await createClient().forceFlush();
      expect(sentNames(fetch)).toEqual([["first", "second"]]);
    },
  );

  it.each([200, 400])(
    "does not resend telemetry after HTTP %i when its body cannot be read",
    async (status) => {
      const firstFetch = stubFetch(
        () =>
          new Response(
            new ReadableStream({ start: (controller) => controller.error(new TypeError("reset")) }),
            { status },
          ),
      );
      const client = createClient({ sdkStats: { enabled: true } });
      await expect(exportAsync(client, [envelope("settled")])).resolves.toMatchObject({
        code: ExportResultCode.FAILED,
      });
      firstFetch.mockResolvedValue(new Response(null));
      await client.forceFlush();
      expect(firstFetch).toHaveBeenCalledTimes(2);
      expect(await reportedCounts(firstFetch)).toEqual({
        [status === 200 ? "Item_Success_Count:DEPENDENCY" : "Item_Dropped_Count:DEPENDENCY:400"]: 1,
      });
      hidePage();
      expect(bufferKeys()).toEqual([]);

      loadPage();
      const fetch = stubFetch();
      await createClient().forceFlush();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("does not fall back to a beacon for telemetry another document adopted", async () => {
    const sendBeacon = vi.spyOn(navigator, "sendBeacon").mockReturnValue(true);
    let failBody: (() => void) | undefined;
    const firstFetch = stubFetch(
      () =>
        new Response(
          new ReadableStream({
            start: (controller) => (failBody = () => controller.error(new TypeError("reset"))),
          }),
          { status: 503 },
        ),
    );
    const client = createClient();
    let original: Promise<ExportResult>;
    // A hidden-visibility flush whose response body is still being read when the page freezes.
    beginUnloading();
    try {
      original = exportAsync(client, [envelope("handed off")]);
    } finally {
      endUnloading();
    }
    await vi.waitFor(() => expect(failBody).toBeDefined());
    await vi.waitFor(() => expect(bufferKeys()).toHaveLength(1));
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["handed off"]]);

    restorePage();
    failBody?.();
    await expect(original).resolves.toMatchObject({
      code: ExportResultCode.FAILED,
      error: { message: "Telemetry was handed off to another page." },
    });
    expect(firstFetch).toHaveBeenCalledOnce();
    expect(sendBeacon).not.toHaveBeenCalled();
  });

  it("keeps dispatched telemetry owned when its record was handed off", async () => {
    const firstFetch = stubFetch(hang);
    const client = createClient();
    void exportAsync(client, [envelope("buffered")]);
    await vi.waitFor(() => expect(firstFetch).toHaveBeenCalledOnce());
    let dispatched: Promise<ExportResult>;
    beginUnloading();
    try {
      dispatched = exportAsync(client, [envelope("dispatched")]);
    } finally {
      endUnloading();
    }
    await vi.waitFor(() => expect(firstFetch).toHaveBeenCalledTimes(2));
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["buffered"]]);

    restorePage();
    const [buffered, unload] = hanging.splice(0);
    buffered(new Response("", { status: 503, headers: { "retry-after": "86400" } }));
    unload(new Response("", { status: 503 }));
    await expect(dispatched).resolves.toMatchObject({ code: ExportResultCode.FAILED });
    hidePage();

    loadPage();
    const nextFetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(nextFetch)).toEqual([["dispatched"]]);
  });

  it("reclaims its telemetry when restored before another document adopts it", () => {
    const buffer = new SessionBuffer("destination");
    buffer.add('[{"name":"kept"}]');
    hidePage();
    expect(testSessionStorage.getItem(bufferKeys()[0])).toMatch(/^\[1,/);

    restorePage();
    expect(testSessionStorage.getItem(bufferKeys()[0])).toMatch(/^\[0,/);
    buffer.dispose();
  });

  it("buffers only outstanding retriable envelopes after a partial response", async () => {
    // Retry-After beyond the retry-wait budget fails the retry without waiting.
    stubFetch(() =>
      breezeResponse(
        [
          { index: 1, statusCode: 503 },
          { index: 2, statusCode: 400 },
        ],
        { "retry-after": "86400" },
      ),
    );
    await expect(
      exportAsync(createClient(), [envelope("accepted"), envelope("retriable"), envelope("bad")]),
    ).resolves.toMatchObject({ code: ExportResultCode.FAILED });
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["retriable"]]);
  });

  it("removes a partially accepted batch once its retry succeeds", async () => {
    const fetch = stubFetch();
    fetch.mockResolvedValueOnce(
      breezeResponse([{ index: 1, statusCode: 503 }], { "retry-after": "0" }, 2),
    );
    await expect(
      exportAsync(createClient(), [envelope("accepted"), envelope("retried")]),
    ).resolves.toEqual({ code: ExportResultCode.SUCCESS });
    expect(sentNames(fetch)).toEqual([["accepted", "retried"], ["retried"]]);
    expect(bufferKeys()).toEqual([]);
  });

  it("does not access sessionStorage when storage is disabled", async () => {
    const options = { connectionString: connectionString() };
    sessionBufferStorage.set(options, null);
    const getter = vi.fn(() => testSessionStorage);
    Object.defineProperty(window, "sessionStorage", { configurable: true, get: getter });
    stubFetch(() => new Response("", { status: 503, headers: { "retry-after": "86400" } }));
    const client = new AzureMonitorExportClient(options);
    clients.push(client);
    await exportAsync(client, [envelope()]);
    hidePage();
    await client.shutdown();
    expect(getter).not.toHaveBeenCalled();
  });

  it("keeps telemetry for different connection strings apart and adopts it once", async () => {
    const other = { connectionString: connectionString(OTHER_INSTRUMENTATION_KEY) };
    stubFetch(hang);
    void exportAsync(createClient(), [envelope("first")]);
    void exportAsync(createClient(other), [envelope("second")]);
    await vi.waitFor(() => expect(bufferKeys()).toHaveLength(2));
    hidePage();

    loadPage();
    const fetch = stubFetch();
    await createClient().forceFlush();
    await createClient().forceFlush();
    expect(sentNames(fetch)).toEqual([["first"]]);

    await createClient(other).forceFlush();
    expect(sentNames(fetch)).toEqual([["first"], ["second"]]);
  });

  it("exports without throwing when sessionStorage is unavailable", async () => {
    setSessionStorage(undefined);
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {});
    const fetch = stubFetch();
    const client = createClient();

    await expect(exportAsync(client, [envelope()])).resolves.toEqual({
      code: ExportResultCode.SUCCESS,
    });
    await expect(exportAsync(client, [envelope()])).resolves.toEqual({
      code: ExportResultCode.SUCCESS,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.filter(([message]) => message.includes("sessionStorage"))).toHaveLength(
      1,
    );
  });

  it("removes its record without throwing when sessionStorage is full", () => {
    const storage = new MemoryStorage();
    setSessionStorage(storage);
    vi.spyOn(diag, "warn").mockImplementation(() => {});
    const buffer = new SessionBuffer("destination");
    const first = buffer.add('[{"name":"first"}]');
    expect(storage.length).toBe(1);
    expect(buffer.retain(first)).toBe(true);

    vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    const setItem = vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    expect(() => buffer.add('[{"name":"second"}]')).not.toThrow();
    expect(storage.length).toBe(0);
    expect(buffer.retain(first)).toBe(true);
    expect(() => buffer.settle(first, "", false)).not.toThrow();
    // Later batches back off instead of retrying the failing write each time.
    buffer.add('[{"name":"third"}]');
    buffer.add('[{"name":"fourth"}]');
    buffer.add('[{"name":"fifth"}]');
    expect(setItem).toHaveBeenCalledTimes(2);
    buffer.dispose();
  });

  it("bounds buffered telemetry by length, evicting the oldest first", () => {
    const buffer = new SessionBuffer("destination");
    const body = (name: string): string =>
      `[{"name":"${name}","pad":"${"x".repeat(MAX_SESSION_BUFFER_LENGTH / 3)}"}]`;
    const oldest = buffer.add(body("oldest"));
    buffer.add(body("middle"));
    const newest = buffer.add(body("newest"));

    expect(buffer.retain(oldest)).toBe(false);
    expect(buffer.retain(newest)).toBe(true);
    const stored = testSessionStorage.getItem(bufferKeys()[0]) ?? "";
    expect(stored.length).toBeLessThanOrEqual(MAX_SESSION_BUFFER_LENGTH + 4);
    expect(stored).not.toContain("oldest");
    expect(stored).toContain("middle");
    expect(stored).toContain("newest");
    buffer.dispose();
  });

  it.each([false, true])(
    "bounds new batches when writes fail and removal fails: %s",
    (removeFails) => {
      const buffer = new SessionBuffer("destination");
      const original = buffer.add('[{"name":"original"}]');
      const write = vi.spyOn(testSessionStorage, "setItem").mockImplementation(() => {
        throw new DOMException("Storage blocked", "SecurityError");
      });
      const remove = vi.spyOn(testSessionStorage, "removeItem");
      if (removeFails)
        remove.mockImplementation(() => {
          throw new DOMException("Storage blocked", "SecurityError");
        });
      const bodies = Array.from({ length: 25 }, (_, index) =>
        JSON.stringify([{ name: `batch-${index}`, pad: "x".repeat(80_000) }]),
      );
      const ids = bodies.map((body) => buffer.add(body));
      const kept = ids.filter((id) => buffer.retain(id));
      expect(kept).toEqual(ids.slice(-6));
      expect(kept.reduce((sum, id) => sum + bodies[ids.indexOf(id)].length, 0)).toBeLessThanOrEqual(
        MAX_SESSION_BUFFER_LENGTH,
      );
      expect(buffer.retain(original)).toBe(removeFails);
      const oversized = buffer.add(
        JSON.stringify([{ pad: "x".repeat(MAX_SESSION_BUFFER_LENGTH) }]),
      );
      expect(buffer.retain(oversized)).toBe(false);
      write.mockRestore();
      remove.mockRestore();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      hidePage();
      expect(buffer.retain(original)).toBe(false);
      const stored = testSessionStorage.getItem(bufferKeys()[0])!;
      expect(stored.length).toBeLessThanOrEqual(MAX_SESSION_BUFFER_LENGTH + 4);
      expect(stored).not.toContain('"original"');
      buffer.dispose();
    },
  );

  it("evicts the oldest batches by timestamp, not insertion order", () => {
    const buffer = new SessionBuffer("destination");
    const now = Date.now();
    const body = (name: string, length: number): string =>
      `[{"name":"${name}","pad":"${"x".repeat(length)}"}]`;
    // Adopted records can interleave timestamps and have unequal sizes.
    buffer.add(body("newest", (MAX_SESSION_BUFFER_LENGTH * 3) / 5), now);
    buffer.add(body("oldest", MAX_SESSION_BUFFER_LENGTH / 5), now - 2000);
    buffer.add(body("middle", MAX_SESSION_BUFFER_LENGTH * 0.3), now - 1000);

    const stored = testSessionStorage.getItem(bufferKeys()[0]) ?? "";
    expect(stored).not.toContain("oldest");
    expect(stored.indexOf("middle")).toBeGreaterThan(-1);
    expect(stored.indexOf("middle")).toBeLessThan(stored.indexOf("newest"));
    buffer.dispose();
  });

  it("evicts every batch older than one that overflows the buffer", () => {
    const buffer = new SessionBuffer("destination");
    const now = Date.now();
    const body = (name: string, length: number): string =>
      `[{"name":"${name}","pad":"${"x".repeat(length)}"}]`;
    buffer.add(body("oldest", 50 * 1024), now - 7000);
    buffer.add(body("middle", 90 * 1024), now - 6000);
    for (let index = 0; index < 5; index++) {
      buffer.add(body(`newer${index}`, 90 * 1024), now - 5000 + index);
    }

    const stored = testSessionStorage.getItem(bufferKeys()[0]) ?? "";
    expect(stored).not.toContain("oldest");
    expect(stored).not.toContain("middle");
    expect(stored).toContain("newer0");
    expect(stored).toContain("newer4");
    buffer.dispose();
  });

  it("drops a batch that cannot fit alone without evicting older ones", () => {
    const buffer = new SessionBuffer("destination");
    buffer.add('[{"name":"older"}]');
    buffer.add(`[{"name":"huge","pad":"${"x".repeat(MAX_SESSION_BUFFER_LENGTH)}"}]`);

    const stored = testSessionStorage.getItem(bufferKeys()[0]) ?? "";
    expect(stored).toContain("older");
    expect(stored).not.toContain("huge");
    buffer.dispose();
  });

  it("keeps endpoints whose keys could overlap apart", () => {
    const destination = `${TEST_INSTRUMENTATION_KEY}|https://example.test/ingest`;
    const other = new SessionBuffer(`${destination}|tenant-b`);
    other.add('[{"name":"tenant-b"}]');
    hidePage();

    loadPage();
    const buffer = new SessionBuffer(destination);
    expect(buffer.adopt()).toEqual([]);
    const tenantB = new SessionBuffer(`${destination}|tenant-b`);
    expect(tenantB.adopt().map(([, body]) => body)).toEqual(['[{"name":"tenant-b"}]']);
    for (const item of [other, buffer, tenantB]) item.dispose();
  });

  it("keeps evicted batches out when their requests later fail", () => {
    const buffer = new SessionBuffer("destination");
    const body = (name: string): string =>
      `[{"name":"${name}","pad":"${"x".repeat(MAX_SESSION_BUFFER_LENGTH / 3)}"}]`;
    const oldest = buffer.add(body("oldest"));
    buffer.begin(oldest);
    buffer.add(body("middle"));
    buffer.add(body("newest"));

    buffer.settle(oldest, body("oldest"), true);
    const stored = testSessionStorage.getItem(bufferKeys()[0]) ?? "";
    expect(stored).not.toContain("oldest");
    expect(stored).toContain("newest");
    buffer.dispose();
  });

  it("discards expired and malformed records", () => {
    const destination = `${TEST_INSTRUMENTATION_KEY}|${endpoint}`;
    const prefix = `${SESSION_BUFFER_KEY_PREFIX}${encodeURIComponent(destination)}|old-page|`;
    const now = Date.now();
    const expired = now - MAX_SESSION_BUFFER_AGE_MS - 1;
    testSessionStorage.setItem(
      `${prefix}a`,
      JSON.stringify([1, [expired, [{ name: "expired" }]], [now, [{ name: "fresh" }]]]),
    );
    testSessionStorage.setItem(`${prefix}b`, "{");
    testSessionStorage.setItem(`${prefix}c`, JSON.stringify([0, [expired, [{ name: "stale" }]]]));

    const buffer = new SessionBuffer(destination);
    expect(buffer.adopt().map(([, body]) => body)).toEqual(['[{"name":"fresh"}]']);
    expect(bufferKeys()).toHaveLength(1);
    buffer.dispose();
    expect(bufferKeys()).toEqual([]);
  });

  it("removes its record on shutdown", async () => {
    stubFetch(() => new Response("", { status: 503, headers: { "retry-after": "86400" } }));
    const client = createClient();
    await exportAsync(client, [envelope()]);
    expect(bufferKeys()).toHaveLength(1);

    await client.shutdown();
    expect(bufferKeys()).toEqual([]);
  });

  it.each(["payload", "partial", "retry"] as const)(
    "keeps recoverable %s telemetry with stats enabled after a transient storage failure",
    async (mode) => {
      vi.spyOn(diag, "warn").mockImplementation(() => {});
      const write = vi.spyOn(testSessionStorage, "setItem").mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });
      stubFetch(() =>
        mode === "partial"
          ? breezeResponse([{ index: 0, statusCode: 503 }], {}, 1)
          : new Response(null, { status: 503, headers: { "retry-after": "86400" } }),
      );
      const client = createClient({ sdkStats: { enabled: true } });
      const count = vi.spyOn(client.itemStats!, "countEnvelopes");
      const item =
        mode === "payload"
          ? { ...envelope("recoverable"), tags: { large: "x".repeat(MAX_BEACON_BODY_SIZE) } }
          : envelope("recoverable");
      if (mode !== "retry") beginUnloading();
      try {
        await expect(exportAsync(client, [item])).resolves.toMatchObject({
          code: ExportResultCode.FAILED,
        });
      } finally {
        if (mode !== "retry") endUnloading();
      }
      expect(count.mock.calls.filter(([outcome]) => outcome === "Dropped")).toHaveLength(0);
      write.mockRestore();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      hidePage();
      expect(bufferKeys()).toHaveLength(1);
      loadPage();
      const fetch = stubFetch();
      await createClient().forceFlush();
      expect(sentNames(fetch)).toEqual([["recoverable"]]);
      expect(count.mock.calls.filter(([outcome]) => outcome === "Dropped")).toHaveLength(0);
    },
  );

  it("counts a handed-off retained batch only on its adopting page", async () => {
    const firstFetch = stubFetch(
      () => new Response(null, { status: 503, headers: { "retry-after": "86400" } }),
    );
    const client = createClient({ sdkStats: { enabled: true } });
    const count = vi.spyOn(client.itemStats!, "countEnvelopes");
    await exportAsync(client, [envelope("handed off")]);
    hidePage();
    loadPage();
    stubFetch();
    await createClient().forceFlush();
    firstFetch.mockResolvedValue(new Response(null));
    await client.shutdown();
    expect(count.mock.calls.filter(([outcome]) => outcome === "Dropped")).toEqual([]);
  });

  it("does not recreate its record when a request settles after disposal", () => {
    const buffer = new SessionBuffer("destination");
    const id = buffer.add('[{"name":"late"}]');
    buffer.dispose();
    buffer.settle(id, '[{"name":"late"}]', true);
    expect(bufferKeys()).toEqual([]);
  });
});
