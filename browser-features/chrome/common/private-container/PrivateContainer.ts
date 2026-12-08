/* -*- indent-tabs-mode: nil; js-indent-level: 2 -*-
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import i18next from "i18next";

type ContextualIdentity = {
  userContextId?: number;
  public?: boolean;
  icon?: string;
  color?: string;
  name?: string;
  floorpPrivateContainer?: boolean;
};

type ContextualIdentityServiceLike = {
  _identities?: ContextualIdentity[];
  _lastUserContextId?: number;
  ensureDataReady: () => void;
  saveSoon: () => void;
  getIdentityObserverOutput: (identity: ContextualIdentity) => nsISupports;
  create?: (
    name: string,
    icon: string,
    color: string,
  ) => ContextualIdentity;
  getPublicIdentities?: () => ContextualIdentity[];
  getPublicIdentityFromId?: (
    userContextId: number,
  ) => ContextualIdentity | undefined;
  remove?: (userContextId: number) => boolean;
  setFloorpPrivateContainer?: (userContextId: number) => boolean;
};

const { ContextualIdentityService } = ChromeUtils.importESModule(
  "moz-src:///toolkit/components/contextualidentity/ContextualIdentityService.sys.mjs",
) as { ContextualIdentityService: ContextualIdentityServiceLike };

// deno-lint-ignore no-namespace
export namespace PrivateContainer {
  export const ENABLE_PRIVATE_CONTAINER_PREF =
    "floorp.privateContainer.enabled";
  export const PRIVATE_CONTAINER_L10N_ID = "floorp-private-container-name";

  function legacyIdentities(): ContextualIdentity[] | null {
    return Array.isArray(ContextualIdentityService._identities)
      ? ContextualIdentityService._identities
      : null;
  }

  function publicIdentities(): ContextualIdentity[] {
    const legacy = legacyIdentities();
    if (legacy) {
      return legacy;
    }
    return ContextualIdentityService.getPublicIdentities?.() ?? [];
  }

  export function getPrivateContainer() {
    const identities = publicIdentities();
    return identities.find(
      (container) => container.floorpPrivateContainer === true,
    );
  }

  export function getPrivateContainerUserContextId(): number | null {
    const privateContainer = getPrivateContainer();
    return typeof privateContainer?.userContextId === "number"
      ? privateContainer.userContextId
      : null;
  }

  export function removePrivateContainerData() {
    const privateContainer = getPrivateContainer();
    if (!privateContainer || !privateContainer.userContextId) {
      return;
    }

    Services.clearData.deleteDataFromOriginAttributesPattern({
      userContextId: privateContainer.userContextId,
    });
  }

  export function StartupCreatePrivateContainer() {
    ContextualIdentityService.ensureDataReady();

    if (PrivateContainer.getPrivateContainer()) {
      return;
    }

    const name = i18next.t("privateContainer.name");
    const legacy = legacyIdentities();
    if (legacy) {
      const userContextId = ++ContextualIdentityService._lastUserContextId!;

      const identity = {
        userContextId,
        public: true,
        icon: "chill",
        color: "purple",
        name,
        floorpPrivateContainer: true,
      };

      legacy.push(identity);
      ContextualIdentityService.saveSoon();
      Services.obs.notifyObservers(
        ContextualIdentityService.getIdentityObserverOutput(identity),
        "contextual-identity-created",
      );
      return;
    }

    if (!ContextualIdentityService.create) {
      console.error(
        "[PrivateContainer] ContextualIdentityService create API is unavailable",
      );
      return;
    }

    const identity = ContextualIdentityService.create(name, "chill", "purple");
    if (!Number.isInteger(identity.userContextId)) {
      console.error(
        "[PrivateContainer] ContextualIdentityService returned no userContextId",
      );
      return;
    }

    const userContextId = identity.userContextId!;
    if (
      !ContextualIdentityService.setFloorpPrivateContainer?.(userContextId)
    ) {
      ContextualIdentityService.remove?.(userContextId);
      console.error(
        "[PrivateContainer] Runtime could not mark the private container",
      );
    }
  }
}
