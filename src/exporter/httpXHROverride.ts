// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Payload contract compatible with Application Insights JS custom POST transports. @public */
export interface IPayloadData {
  urlString: string;
  /** JSON text, or gzip bytes when `headers` includes Content-Encoding. */
  data: Uint8Array | string;
  headers?: { [name: string]: string };
  /** Optional transport-owned request timeout in milliseconds; not set by this distribution. */
  timeout?: number;
  /** Whether synchronous XHR is disabled. This distribution supplies false. */
  disableXhrSync?: boolean;
  /** Whether Fetch keepalive is unavailable in the sending environment. */
  disableFetchKeepAlive?: boolean;
  /** Compatibility field; not set by this distribution. */
  sendReason?: number;
}

/** Reports HTTP status, response headers, and optional response text exactly once. @public */
export type OnCompleteCallback = (
  status: number,
  headers: { [headerName: string]: string },
  response?: string,
  payload?: IPayloadData,
) => void;

/**
 * Sends a POST request. `sync` is an unload hint, not a requirement to use synchronous XHR.
 * Completion is reported through `oncomplete`, not a returned promise's fulfilled value.
 * @public
 */
export type SendPOSTFunction = (
  payload: IPayloadData,
  oncomplete: OnCompleteCallback,
  sync?: boolean,
) => void | PromiseLike<boolean>;

/** Application Insights JS-compatible custom HTTP transport; not limited to XHR. @public */
export interface IXHROverride {
  sendPOST: SendPOSTFunction;
}

const snapshots = new WeakMap<IXHROverride, { method: SendPOSTFunction; snapshot: IXHROverride }>();

/** Capture the method before asynchronous startup while preserving its receiver. */
export function snapshotHttpXHROverride(
  override: IXHROverride | undefined,
): IXHROverride | undefined {
  const sendPOST = override?.sendPOST;
  if (!override || typeof sendPOST !== "function") return undefined;
  const previous = snapshots.get(override);
  if (previous?.method === sendPOST) return previous.snapshot;
  const snapshot = Object.freeze({ sendPOST: sendPOST.bind(override) });
  snapshots.set(override, { method: sendPOST, snapshot });
  snapshots.set(snapshot, { method: snapshot.sendPOST, snapshot });
  return snapshot;
}
