// SPDX-License-Identifier: MPL-2.0

const { UrlUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/UrlUtils.sys.mjs",
) as {
  UrlUtils: {
    looksLikeUrl(
      token: string,
      options: { requirePath: boolean; validateOrigin: boolean },
    ): boolean;
  };
};

const MAX_CLIPBOARD_TEXT_LENGTH = 16384;

export type ClipboardInput =
  | { kind: "url"; value: string }
  | { kind: "text"; value: string }
  | { kind: "empty" };

export function normalizeTextInput(value: string): string {
  return value.trim().replace(/\s+/g, " ").slice(
    0,
    MAX_CLIPBOARD_TEXT_LENGTH,
  );
}

export function isHttpOrHttpsURLSpec(spec: string): boolean {
  try {
    const uri = Services.io.newURI(spec) as nsIURI;
    return uri.schemeIs("http") || uri.schemeIs("https");
  } catch {
    return false;
  }
}

export function fixupUrlInput(value: string): string | null {
  const input = value.trim();
  if (
    input.length < 2 || !UrlUtils.looksLikeUrl(input, {
      requirePath: false,
      validateOrigin: true,
    })
  ) {
    return null;
  }

  const candidates = [input];
  if (
    /^(?:localhost|127(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]):\d+(?:\/|$)/i.test(input)
  ) {
    candidates.push(`http://${input}`);
  }

  for (const candidate of candidates) {
    try {
      const uri = Services.uriFixup.getFixupURIInfo(candidate).preferredURI;
      if (uri && isHttpOrHttpsURLSpec(uri.spec)) {
        return uri.spec;
      }
    } catch {
      // Try the next fixup candidate.
    }
  }
  return null;
}

export function classifyClipboardText(value: string): ClipboardInput {
  const input = value.trim().slice(0, MAX_CLIPBOARD_TEXT_LENGTH);
  if (!input) {
    return { kind: "empty" };
  }

  const fixedUrl = fixupUrlInput(input);
  if (fixedUrl) {
    return { kind: "url", value: fixedUrl };
  }

  const text = normalizeTextInput(input);
  return text ? { kind: "text", value: text } : { kind: "empty" };
}

export function readClipboardText(): string {
  try {
    const transferable = Cc[
      "@mozilla.org/widget/transferable;1"
    ].createInstance(Ci.nsITransferable);
    const context = globalThis.docShell?.QueryInterface?.(Ci.nsILoadContext);
    if (!context) {
      return "";
    }
    transferable.init(context);
    transferable.addDataFlavor("text/plain");
    Services.clipboard.getData(
      transferable,
      Ci.nsIClipboard.kGlobalClipboard,
    );

    const data: { value?: nsISupports } = {};
    transferable.getTransferData("text/plain", data);
    return data.value?.QueryInterface?.(Ci.nsISupportsString)?.data ?? "";
  } catch {
    return "";
  }
}
