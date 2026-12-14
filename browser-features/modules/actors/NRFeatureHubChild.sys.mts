// SPDX-License-Identifier: MPL-2.0

import { HubConnectGate, hubDisconnect } from "../common/HubConnectGate.ts";
import type { HubPageAcknowledgement } from "../modules/feature-host/HubPageProtocolTypes.ts";

export class NRFeatureHubChild extends JSWindowActorChild {
  #request: string | null = null;
  #delivery: HubPageAcknowledgement | null = null;
  #acknowledged = false;
  readonly #connections = new HubConnectGate(
    (id) => {
      if (id !== this.#request) this.#delivery = null;
      this.#request = id;
      this.sendAsyncMessage("NRFeatureHub:Connect", id);
    },
    (message) => {
      const request = hubDisconnect(message);
      if (
        !request || request.requestId !== this.#request ||
        (request.connectionNonce !== null &&
          request.connectionNonce !== this.#delivery?.connectionNonce)
      ) return;
      this.#request = null;
      this.#delivery = null;
      this.sendAsyncMessage("NRFeatureHub:Disconnect", message);
    },
  );
  #listenerWindow: Window | null = null;

  actorCreated(): void {
    const contentWindow = this.contentWindow;
    if (!contentWindow) return;
    this.#listenerWindow = contentWindow;
    contentWindow.addEventListener("nora:feature-hub-ack", this, {
      wantUntrusted: true,
    });
    contentWindow.addEventListener("nora:feature-hub-connect", this, {
      wantUntrusted: true,
    });
    contentWindow.addEventListener("nora:feature-hub-disconnect", this, {
      wantUntrusted: true,
    });
    contentWindow.dispatchEvent(
      new contentWindow.Event("nora:feature-hub-ready"),
    );
  }

  receiveMessage(message: ReceiveMessageArgument): void {
    if (
      message.name !== "NRFeatureHub:Snapshot" ||
      typeof message.data !== "string"
    ) return;
    if (message.data.length > 1_048_576) return;
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(message.data);
    } catch {
      return;
    }
    if (!snapshot || typeof snapshot !== "object") return;
    const envelope = snapshot as Record<string, unknown>;
    if (
      Object.getPrototypeOf(envelope) !== Object.prototype ||
      Object.keys(envelope).length !== 4 || envelope.type !== "snapshot" ||
      typeof envelope.connectionNonce !== "string" ||
      envelope.connectionNonce.length < 1 ||
      envelope.connectionNonce.length > 80 ||
      typeof envelope.requestId !== "string" ||
      envelope.requestId.length < 1 || envelope.requestId.length > 80 ||
      envelope.requestId !== this.#request ||
      !envelope.snapshot || typeof envelope.snapshot !== "object"
    ) return;
    const { epoch, hubRevision } = envelope.snapshot as Record<string, unknown>;
    if (
      typeof epoch !== "string" || typeof hubRevision !== "number" ||
      !Number.isSafeInteger(hubRevision) || hubRevision < 0
    ) return;
    // Keep only the metadata for this delivery. A render can synchronously
    // acknowledge it, and later route changes can repeat that same ACK.
    this.#delivery = {
      type: "snapshot-ack",
      requestId: envelope.requestId,
      connectionNonce: envelope.connectionNonce,
      epoch,
      hubRevision,
    };
    this.#acknowledged = false;
    const contentWindow = this.#listenerWindow ?? this.contentWindow;
    contentWindow?.dispatchEvent(
      new contentWindow.CustomEvent(
        "nora:feature-hub-snapshot",
        { detail: message.data },
      ),
    );
  }

  handleEvent(event: Event): void {
    const contentWindow = this.#listenerWindow ?? this.contentWindow;
    if (!contentWindow) return;
    if (event.type === "pageshow") {
      contentWindow.dispatchEvent(
        new contentWindow.Event("nora:feature-hub-ready"),
      );
      return;
    }
    if (event.type === "nora:feature-hub-connect") {
      this.#connections.request((event as CustomEvent<unknown>).detail);
      return;
    }
    const detail = (event as CustomEvent<unknown>).detail;
    if (event.type === "nora:feature-hub-ack") {
      const expected = this.#delivery;
      if (
        !expected || this.#acknowledged || typeof detail !== "string" ||
        detail.length > 4096
      ) return;
      let value: unknown;
      try {
        value = JSON.parse(detail);
      } catch {
        return;
      }
      if (
        !value || typeof value !== "object" ||
        Object.getPrototypeOf(value) !== Object.prototype ||
        Object.keys(value).length !== 5
      ) return;
      const ack = value as Partial<HubPageAcknowledgement>;
      if (
        ack.type !== expected.type ||
        ack.requestId !== expected.requestId ||
        ack.connectionNonce !== expected.connectionNonce ||
        ack.epoch !== expected.epoch ||
        ack.hubRevision !== expected.hubRevision
      ) return;
      this.#acknowledged = true;
      this.sendAsyncMessage("NRFeatureHub:Acknowledge", detail);
    } else if (event.type === "nora:feature-hub-disconnect") {
      this.#connections.cancel(detail);
    }
  }

  didDestroy(): void {
    this.#connections.close();
    this.#request = null;
    this.#delivery = null;
    const contentWindow = this.#listenerWindow;
    if (!contentWindow) return;
    contentWindow.removeEventListener("nora:feature-hub-ack", this);
    contentWindow.removeEventListener("nora:feature-hub-connect", this);
    contentWindow.removeEventListener(
      "nora:feature-hub-disconnect",
      this,
    );
    contentWindow.dispatchEvent(
      new contentWindow.Event("nora:feature-hub-disconnected"),
    );
    this.#listenerWindow = null;
  }
}
