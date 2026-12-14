// SPDX-License-Identifier: MPL-2.0

const { setTimeout, clearTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs",
);

export function hubDisconnect(data: unknown) {
  if (typeof data !== "string" || data.length > 4096) return;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return;
  }
  if (
    !value || typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) return;
  const request = value as Record<string, unknown>;
  const { requestId, connectionNonce } = request;
  if (
    Object.keys(request).length !== 2 ||
    typeof requestId !== "string" || requestId.length < 1 ||
    requestId.length > 80 ||
    (connectionNonce !== null &&
      (typeof connectionNonce !== "string" || connectionNonce.length > 80))
  ) return;
  return { requestId, connectionNonce };
}

// Per WindowGlobal, on both sides of IPC. The initial handshake is
// immediate. During a burst keep one retry and never extend its deadline.
export class HubConnectGate {
  #timer: ReturnType<typeof setTimeout> | undefined;
  #sent: string | null = null;
  #pending: string | null = null;
  #closed = false;

  constructor(
    private readonly connect: (request: string) => void,
    private readonly disconnect: (message: string) => void,
  ) {}

  request(id: unknown): void {
    if (this.#closed || typeof id !== "string" || !id || id.length > 80) return;
    if (this.#timer !== undefined) {
      if (this.#sent === id) return;
      this.#pending = id;
      // Do not let a late ACK from the superseded request settle a
      // publication while the replacement waits for its slot.
      const previous = this.#sent;
      this.#sent = null;
      if (previous) {
        this.disconnect(
          JSON.stringify({ requestId: previous, connectionNonce: null }),
        );
      }
      return;
    }
    this.#sent = id;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#sent = null;
      const next = this.#pending;
      this.#pending = null;
      if (next) this.request(next);
    }, 50);
    this.connect(id);
  }

  cancel(data: unknown): void {
    if (this.#closed || typeof data !== "string") return;
    const request = hubDisconnect(data);
    if (!request) return;
    if (request.requestId === this.#pending) {
      // A request that has not left this actor cannot have a nonce yet.
      if (request.connectionNonce === null) this.#pending = null;
      return;
    }
    // Only the registry can verify a nonce. A stale disconnect must not
    // prevent the next handshake from invalidating its predecessor.
    if (request.requestId === this.#sent && request.connectionNonce === null) {
      this.#sent = null;
    }
    this.disconnect(data);
  }

  close(): void {
    this.#closed = true;
    this.#pending = this.#sent = null;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}
