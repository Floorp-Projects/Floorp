// SPDX-License-Identifier: MPL-2.0
// @colocated-env browser

import { createRoot } from "solid-js";
import { createPanelSidebarData } from "../data/data.ts";
import { PanelSidebarStaticNames } from "../utils/panel-sidebar-static-names.ts";
import {
  createUnreadBadgeState,
  getUnreadBadge as readBadgeSignal,
  getUnreadFavicon,
  isSupportedUnreadBadgeDocument,
  shouldPersistUnreadBadgeSignal,
  supportsUnreadBadge,
} from "../utils/unread-badge.ts";
import { assertEquals, runTests } from "../../../test/utils/test_harness.ts";

const whatsapp = "https://web.whatsapp.com/";

function getUnreadBadge(
  configuredURL: string,
  documentURL: string,
  title: string,
): string {
  return readBadgeSignal(configuredURL, documentURL, title) ?? "";
}

function testBadgeSurvivesFailedPanelRemoval(
  mode: "throw" | "locked" | "ignored",
): void {
  const url = "https://messages.google.com/web/conversations";
  const dataPref = PanelSidebarStaticNames.panelSidebarDataPrefName;
  const badgePref = "floorp.panelSidebar.savedUnread.messages";
  const storedPanels = JSON.stringify({
    data: [{
      id: "messages",
      type: "web",
      width: 300,
      url,
      badgeStartupIdentity: JSON.stringify(["web", url, 0]),
      loadAtStartupForBadges: true,
    }],
  });
  const storedBadge = `${JSON.stringify([url, 0])}:3`;
  const values = new Map([[dataPref, storedPanels], [badgePref, storedBadge]]);
  let rejectWrite = false;
  let rejectedWrites = 0;
  let observed = 0;
  let observer: (() => void) | undefined;
  const prefs = {
    getStringPref: (name: string, fallback = "") =>
      values.get(name) ?? fallback,
    setStringPref: (name: string, value: string) => {
      if (rejectWrite && name === dataPref && value === '{"data":[]}') {
        rejectedWrites++;
        if (mode === "ignored") return;
        throw new Error("Simulated panel preference write failure");
      }
      if (values.get(name) === value) return;
      values.set(name, value);
      if (name === dataPref && observer) {
        observed++;
        observer();
      }
    },
    prefIsLocked: () => mode === "locked" && rejectWrite,
    addObserver: (_: string, callback: unknown) => {
      observer = callback as () => void;
    },
    removeObserver: () => {
      observer = undefined;
    },
    getChildList: (prefix: string) =>
      [...values.keys()].filter((name) => name.startsWith(prefix)),
    clearUserPref: (name: string) => {
      values.delete(name);
    },
  };
  const { panels, setPanels, dispose } = createRoot((dispose) => {
    const [panels, setPanels] = createPanelSidebarData(prefs);
    return { panels, setPanels, dispose };
  });

  try {
    rejectWrite = true;
    setPanels([]);
    assertEquals(
      rejectedWrites,
      mode === "locked" ? 0 : 1,
      "the removal write was attempted",
    );
    assertEquals(values.get(dataPref), storedPanels, "stored panel remains");
    assertEquals(values.get(badgePref), storedBadge, "saved badge remains");
    assertEquals(panels()[0]?.id, "messages", "displayed panel is restored");

    rejectWrite = false;
    setPanels([]);
    assertEquals(
      values.get(dataPref),
      '{"data":[]}',
      "retry removes the panel",
    );
    assertEquals(values.has(badgePref), false, "retry prunes the saved badge");
    assertEquals(observed, 1, "only committed removal notifies observers");
  } finally {
    dispose();
  }
}

function testFallbackConfirmation() {
  const key = PanelSidebarStaticNames.panelSidebarDataPrefName;
  const saved = "floorp.panelSidebar.savedUnread.custom";
  const url = "https://messages.google.com/web/";
  const snapshot = JSON.stringify([url, 0]) + ":3";
  const repaired = JSON.stringify({
    data: [{
      id: "custom",
      type: "web",
      width: 300,
      url,
      loadAtStartupForBadges: true,
      badgeStartupIdentity: JSON.stringify(["web", url, 0]),
    }],
  });
  for (const outcome of ["cancel", "accept", "repair"]) {
    const values = new Map([[key, "{"], [saved, snapshot]]);
    let prompts = 0;
    let observer: (() => void) | undefined;
    const prefs = {
      getStringPref: (name: string, fallback = "") =>
        values.get(name) ?? fallback,
      setStringPref: (name: string, value: string) => {
        if (values.get(name) === value) return;
        values.set(name, value);
        if (name === key) observer?.();
      },
      prefIsLocked: () => false,
      addObserver: (_: string, fn: unknown) => {
        observer = fn as () => void;
      },
      removeObserver: () => {
        observer = undefined;
      },
      getChildList: (prefix: string) =>
        [...values.keys()].filter((name) => name.startsWith(prefix)),
      clearUserPref: (name: string) => {
        values.delete(name);
      },
    };
    const { panels, set, dispose } = createRoot((dispose) => {
      const [panels, set] = createPanelSidebarData(prefs, () => {
        prompts++;
        if (outcome === "repair") prefs.setStringPref(key, repaired);
        return outcome !== "cancel";
      });
      return { panels, set, dispose };
    });
    try {
      const before = panels();
      assertEquals(values.get(key), "{", "raw settings preserved");
      assertEquals(values.get(saved), snapshot, "initial snapshot preserved");
      assertEquals(prompts, 0, "no automatic reset");
      const changed = [...before].reverse();
      set(changed);
      assertEquals(prompts, 1, "one reset prompt");
      const expected = outcome === "repair"
        ? JSON.parse(repaired).data
        : outcome === "accept"
        ? changed
        : before;
      assertEquals(
        JSON.stringify(panels()),
        JSON.stringify(expected),
        "display follows " + outcome,
      );
      assertEquals(
        values.get(key),
        outcome === "cancel" ? "{" : JSON.stringify({ data: expected }),
        "raw preference follows " + outcome,
      );
      assertEquals(
        values.get(saved),
        outcome === "accept" ? undefined : snapshot,
        "prune only after replacement",
      );
    } finally {
      dispose();
    }
  }
}

/** Run the sidebar unread badge regressions. */
export async function runAllTests(): Promise<void> {
  await runTests("panelSidebarUnreadBadge.test.ts", [
    {
      name:
        "invalid settings require confirmation and preserve concurrent repairs",
      fn: testFallbackConfirmation,
    },
    {
      name: "preserves the saved badge when deleting a panel fails to save",
      fn: () => {
        for (const mode of ["throw", "locked", "ignored"] as const) {
          testBadgeSurvivesFailedPanelRemoval(mode);
        }
      },
    },
    {
      name:
        "mirrors raster tab icons only for the supported Google messaging routes",
      fn: () => {
        const messages = "https://messages.google.com/web/conversations";
        const chat = "https://chat.google.com/room/example";
        const png = "data:image/png;base64,AAAA";
        assertEquals(
          getUnreadFavicon(messages, messages, png),
          png,
          "Messages",
        );
        assertEquals(getUnreadFavicon(chat, chat, png), png, "Chat");
        assertEquals(
          getUnreadFavicon(messages, chat, png),
          undefined,
          "different origin",
        );
        assertEquals(
          getUnreadFavicon(whatsapp, whatsapp, png),
          undefined,
          "other service",
        );
        assertEquals(
          getUnreadFavicon(messages, messages, "https://example.org/icon.png"),
          undefined,
          "remote URL",
        );
        assertEquals(
          getUnreadFavicon(
            messages,
            messages,
            "data:image/svg+xml;base64,AAAA",
          ),
          undefined,
          "SVG",
        );
      },
    },
    {
      name:
        "retains a count through missing signals and honors manual and explicit clears",
      fn: () => {
        const state = createUnreadBadgeState();
        const update = (title: string) =>
          state.update(readBadgeSignal(whatsapp, whatsapp, title));
        assertEquals(update("(2) WhatsApp"), "2", "records a count");
        assertEquals(update("WhatsApp"), "2", "missing count preserves badge");
        state.clear();
        assertEquals(update("WhatsApp"), "", "dismisses remembered count");
        assertEquals(
          update("(2) WhatsApp"),
          "",
          "same count remains dismissed",
        );
        assertEquals(
          state.current(),
          "2",
          "dismissal retains the underlying live count",
        );
        assertEquals(
          shouldPersistUnreadBadgeSignal("2", ""),
          false,
          "suppressed display does not erase another window's saved count",
        );
        assertEquals(
          shouldPersistUnreadBadgeSignal("", ""),
          true,
          "explicit zero remains persistable",
        );
        assertEquals(
          shouldPersistUnreadBadgeSignal(undefined, ""),
          false,
          "unknown title is not a clear signal",
        );
        assertEquals(
          shouldPersistUnreadBadgeSignal("2", "2"),
          true,
          "a visible live count is persisted",
        );
        assertEquals(update("(3) WhatsApp"), "3", "changed count reappears");
        assertEquals(update("(0) WhatsApp"), "", "explicit zero clears");
        assertEquals(update("(3) WhatsApp"), "3", "count reappears after zero");
        assertEquals(
          state.update(readBadgeSignal(whatsapp, "about:blank", "")),
          "",
          "navigation clears",
        );
      },
    },
    {
      name: "recognizes bounded counts for each supported service",
      fn: () => {
        const examples = [
          ["https://messages.google.com/web/conversations", "Google Messages"],
          ["https://chat.google.com/room/example", "Google Chat"],
          ["https://mail.google.com/chat/u/0/", "Chat"],
          ["https://www.messenger.com/t/example", "Messenger"],
          ["https://www.facebook.com/messages/t/example", "Facebook"],
          ["https://web.whatsapp.com/", "WhatsApp"],
          ["https://www.instagram.com/direct/inbox/", "Instagram"],
          ["https://voice.google.com/u/0/messages", "Google Voice"],
        ];
        for (const [url, product] of examples) {
          assertEquals(supportsUnreadBadge(url), true, product);
          assertEquals(
            getUnreadBadge(url, url, `(7) ${product}`),
            "7",
            product,
          );
        }
      },
    },
    {
      name: "dismissing a restored count suppresses an identical live count",
      fn: () => {
        const state = createUnreadBadgeState();
        state.clear("3");
        assertEquals(state.update(undefined), "", "no live signal yet");
        assertEquals(state.update("3"), "", "same count stays dismissed");
        assertEquals(state.update("4"), "4", "new count displays");
      },
    },
    {
      name: "recognizes Messenger counts capped by Facebook",
      fn: () => {
        const facebook = "https://www.facebook.com/messages/t/";
        const messenger = "https://www.messenger.com/";
        assertEquals(
          getUnreadBadge(facebook, facebook, "(20+) Messenger | Facebook"),
          "20+",
          "live Facebook title",
        );
        assertEquals(
          getUnreadBadge(facebook, facebook, "(2) Messenger | Facebook"),
          "2",
          "exact Facebook count",
        );
        assertEquals(
          getUnreadBadge(messenger, messenger, "(20+) Messenger"),
          "20+",
          "standalone Messenger",
        );
        assertEquals(
          getUnreadBadge(
            facebook,
            "https://www.facebook.com/",
            "(20+) Messenger | Facebook",
          ),
          "",
          "requires messages route",
        );
      },
    },
    {
      name: "recognizes the live Google Messages Conversations title",
      fn: () => {
        const url = "https://messages.google.com/web/u/0/conversations";
        assertEquals(
          getUnreadBadge(
            url,
            url,
            "(1) Google Messages for web: Conversations",
          ),
          "1",
          "unread",
        );
        assertEquals(
          readBadgeSignal(url, url, "Google Messages for web: Conversations"),
          undefined,
          "no count",
        );
        assertEquals(
          isSupportedUnreadBadgeDocument(url, "https://messages.google.com/"),
          false,
          "off-route Messages page is not a profile-wide clear signal",
        );
        assertEquals(
          isSupportedUnreadBadgeDocument(url, url),
          true,
          "count-bearing Messages route is supported",
        );
      },
    },
    {
      name: "recognizes the live Google Voice Messages title",
      fn: () => {
        const voice = "https://voice.google.com/u/1/messages";
        const state = createUnreadBadgeState();
        state.update(readBadgeSignal(voice, voice, "Voice - (1) Messages"));
        assertEquals(
          state.update(
            readBadgeSignal(
              voice,
              "https://voice.google.com/u/1/calls",
              "Voice - Calls",
            ),
          ),
          "1",
          "switching to Calls preserves the message count",
        );
        assertEquals(
          state.update(readBadgeSignal(voice, voice, "Voice - Messages")),
          "",
          "the empty Messages title clears a remembered count",
        );
        assertEquals(
          getUnreadBadge(voice, voice, "Voice - (1) Messages"),
          "1",
          "message count",
        );
        assertEquals(
          getUnreadBadge(voice, voice, "Voice - (9) Voicemail"),
          "",
          "excludes voicemail",
        );
        assertEquals(
          getUnreadBadge(voice, voice, "Voice - Messages"),
          "",
          "clears absent counts",
        );
        assertEquals(
          getUnreadBadge(whatsapp, whatsapp, "Voice - (1) Messages"),
          "",
          "Voice only",
        );
      },
    },
    {
      name: "distinguishes zero from missing, ambiguous and oversized titles",
      fn: () => {
        for (
          const title of [
            "",
            "WhatsApp",
            "(1) Shopping list",
            "(2) WhatsApp <img>",
            "(-3) WhatsApp",
            "(1.5) WhatsApp",
            "(1+) WhatsApp",
            "(1)" + " ".repeat(130) + "WhatsApp",
          ]
        ) {
          assertEquals(
            readBadgeSignal(whatsapp, whatsapp, title),
            undefined,
            title,
          );
        }
        assertEquals(
          readBadgeSignal(whatsapp, whatsapp, "(0) WhatsApp"),
          "",
          "explicit zero",
        );
        assertEquals(
          getUnreadBadge(whatsapp, whatsapp, "(99) WhatsApp"),
          "99",
          "largest exact count",
        );
        assertEquals(
          getUnreadBadge(whatsapp, whatsapp, "(99+) WhatsApp"),
          "99+",
          "caps high or overflow counts",
        );
        assertEquals(
          getUnreadBadge(whatsapp, whatsapp, "(1000) WhatsApp"),
          "99+",
          "caps high or overflow counts",
        );
      },
    },
    {
      name: "requires an approved configured site and matching committed route",
      fn: () => {
        for (
          const url of [
            "about:blank",
            "http://web.whatsapp.com/",
            "https://web.whatsapp.com:444/",
            "https://web.whatsapp.com.example.org/",
            "https://example.org/?web.whatsapp.com",
            "https://web.whatsapp.com@example.org/",
            "https://example@web.whatsapp.com/",
            "https://accounts.google.com/",
            "https://chat.google.com/",
            "",
          ]
        ) {
          assertEquals(readBadgeSignal(whatsapp, url, "(4) WhatsApp"), "", url);
          assertEquals(readBadgeSignal(url, whatsapp, "(4) WhatsApp"), "", url);
        }
        assertEquals(
          readBadgeSignal(
            "https://chat.google.com/",
            "https://mail.google.com/chat/",
            "(4) Chat",
          ),
          "",
          "does not use a different origin even for the same product",
        );
        const instagram = "https://www.instagram.com/direct/inbox/";
        const state = createUnreadBadgeState();
        assertEquals(
          state.update(readBadgeSignal(instagram, instagram, "(4) Instagram")),
          "4",
          "seed count",
        );
        assertEquals(
          state.update(readBadgeSignal(instagram, instagram, "Instagram")),
          "4",
          "neutral title retains count",
        );
        assertEquals(
          state.update(
            readBadgeSignal(
              instagram,
              "https://www.instagram.com/directories/",
              "(4) Instagram",
            ),
          ),
          "",
          "off-route clears count",
        );
        assertEquals(
          readBadgeSignal(
            instagram,
            "https://www.instagram.com/directories/",
            "(4) Instagram",
          ),
          "",
          "rejects a similarly named path",
        );
        assertEquals(
          readBadgeSignal(
            instagram,
            "https://www.instagram.com/direct/t/123/",
            "(4) Instagram",
          ),
          "4",
          "allows navigation inside Direct",
        );
      },
    },
  ]);
}
