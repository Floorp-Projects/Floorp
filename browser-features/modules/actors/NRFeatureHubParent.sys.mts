// SPDX-License-Identifier: MPL-2.0

import { HubPageDiscoveryService } from "../modules/feature-host/HubPageDiscovery.sys.mts";
import { HubConnectGate } from "../common/HubConnectGate.ts";

export class NRFeatureHubParent extends JSWindowActorParent {
  readonly #connections = new HubConnectGate(
    (id) => {
      const manager = this.manager;
      if (manager) HubPageDiscoveryService.connectActor(this, manager, id);
    },
    (message) => HubPageDiscoveryService.disconnectRequest(this, message),
  );

  receiveMessage(message: ReceiveMessageArgument): void {
    const manager = this.manager;
    if (!manager) return;
    if (message.name === "NRFeatureHub:Connect") {
      this.#connections.request(message.data);
    } else if (message.name === "NRFeatureHub:Disconnect") {
      this.#connections.cancel(message.data);
    } else if (message.name === "NRFeatureHub:Acknowledge") {
      HubPageDiscoveryService.handleAcknowledgement(this, message.data);
    }
  }

  didDestroy(): void {
    this.#connections.close();
    HubPageDiscoveryService.closeActor(this);
  }
}
