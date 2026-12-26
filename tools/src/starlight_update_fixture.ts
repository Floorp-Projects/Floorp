// SPDX-License-Identifier: MPL-2.0

export const STARLIGHT_UPDATE_XML_PATH =
  "/browser/starlight/Linux/x86_64/update.xml";
export const STARLIGHT_UPDATE_MAR_PATH =
  "/browser/starlight/Linux/x86_64/floorp-starlight-test.mar";

export interface StarlightUpdateFixtureOptions {
  readonly updateXml:
    | string
    | Uint8Array
    | ((marUrl: string) => string | Uint8Array);
  readonly marBytes: Uint8Array;
  readonly chunkBytes?: number;
  readonly chunkDelayMs?: number;
}

export interface StarlightUpdateRequestRecord {
  readonly method: string;
  readonly path: string;
  readonly range: string | null;
}

export interface StarlightUpdateFixture {
  readonly baseUrl: string;
  readonly updateXmlUrl: string;
  readonly marUrl: string;
  readonly requests: readonly StarlightUpdateRequestRecord[];
  readonly marStreamCancellations: number;
  shutdown(): Promise<void>;
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function updateXmlBytes(
  updateXml: string | Uint8Array,
): Uint8Array<ArrayBuffer> {
  return typeof updateXml === "string"
    ? copyBytes(new TextEncoder().encode(updateXml))
    : copyBytes(updateXml);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fixedHeaders(
  contentType: string,
  contentLength: number,
): Headers {
  return new Headers({
    "cache-control": "no-store",
    "content-length": String(contentLength),
    "content-type": contentType,
  });
}

function rangeNotSatisfiable(totalBytes: number): Response {
  return new Response("range not satisfiable", {
    status: 416,
    headers: new Headers({
      "cache-control": "no-store",
      "content-range": `bytes */${totalBytes}`,
      "content-type": "text/plain; charset=utf-8",
    }),
  });
}

function parseSingleByteRange(
  value: string,
  totalBytes: number,
): { readonly start: number; readonly end: number } | null {
  const match = /^bytes=(\d+)-(\d*)$/.exec(value);
  if (!match || match[1].length > 15 || match[2].length > 15) return null;
  const start = Number(match[1]);
  const requestedEnd = match[2] === "" ? totalBytes - 1 : Number(match[2]);
  const end = Math.min(requestedEnd, totalBytes - 1);
  if (
    !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
    start >= totalBytes || start > end
  ) return null;
  return { start, end };
}

function chunkedMarBody(
  bytes: Uint8Array<ArrayBuffer>,
  start: number,
  end: number,
  chunkBytes: number,
  chunkDelayMs: number,
  onCancel: () => void,
): ReadableStream<Uint8Array> {
  let offset = start;
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;
      if (offset > end) {
        controller.close();
        return;
      }
      const nextOffset = Math.min(offset + chunkBytes, end + 1);
      controller.enqueue(bytes.slice(offset, nextOffset));
      offset = nextOffset;
      if (offset <= end && chunkDelayMs > 0) await delay(chunkDelayMs);
    },
    cancel() {
      if (!cancelled) {
        cancelled = true;
        onCancel();
      }
    },
  });
}

function marResponse(
  request: Request,
  bytes: Uint8Array<ArrayBuffer>,
  chunkBytes: number,
  chunkDelayMs: number,
  onCancel: () => void,
): Response {
  const totalBytes = bytes.byteLength;
  const range = request.headers.get("range");
  let start = 0;
  let end = totalBytes - 1;
  let status = 200;
  if (range !== null) {
    const parsed = parseSingleByteRange(range, totalBytes);
    if (parsed === null) return rangeNotSatisfiable(totalBytes);
    start = parsed.start;
    end = parsed.end;
    status = 206;
  }

  const headers = fixedHeaders(
    "application/octet-stream",
    end - start + 1,
  );
  headers.set("accept-ranges", "bytes");
  if (status === 206) {
    headers.set("content-range", `bytes ${start}-${end}/${totalBytes}`);
  }
  return new Response(
    chunkedMarBody(bytes, start, end, chunkBytes, chunkDelayMs, onCancel),
    { status, headers },
  );
}

export function startStarlightUpdateFixture(
  options: StarlightUpdateFixtureOptions,
): StarlightUpdateFixture {
  const chunkBytes = options.chunkBytes ?? 32;
  const chunkDelayMs = options.chunkDelayMs ?? 0;
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1) {
    throw new Error("chunkBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(chunkDelayMs) || chunkDelayMs < 0) {
    throw new Error("chunkDelayMs must be a non-negative safe integer");
  }

  const marBytes = copyBytes(options.marBytes);
  if (marBytes.byteLength === 0) {
    throw new Error("marBytes must not be empty");
  }

  const requests: StarlightUpdateRequestRecord[] = [];
  let marStreamCancellations = 0;
  let xmlBytes = new Uint8Array(0);
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    onListen: () => {},
  }, (request) => {
    const url = new URL(request.url);
    requests.push({
      method: request.method,
      path: url.pathname,
      range: request.headers.get("range"),
    });

    if (request.method !== "GET") {
      return new Response("method not allowed", {
        status: 405,
        headers: { allow: "GET" },
      });
    }
    if (url.pathname === STARLIGHT_UPDATE_XML_PATH) {
      return new Response(xmlBytes, {
        headers: fixedHeaders(
          "application/xml; charset=utf-8",
          xmlBytes.byteLength,
        ),
      });
    }
    if (url.pathname === STARLIGHT_UPDATE_MAR_PATH) {
      return marResponse(
        request,
        marBytes,
        chunkBytes,
        chunkDelayMs,
        () => {
          marStreamCancellations++;
        },
      );
    }
    return new Response("not found", { status: 404 });
  });

  const baseUrl = `http://127.0.0.1:${server.addr.port}`;
  const marUrl = `${baseUrl}${STARLIGHT_UPDATE_MAR_PATH}`;
  try {
    const updateXml = typeof options.updateXml === "function"
      ? options.updateXml(marUrl)
      : options.updateXml;
    xmlBytes = updateXmlBytes(updateXml);
  } catch (error) {
    void server.shutdown();
    throw error;
  }
  return {
    baseUrl,
    updateXmlUrl: `${baseUrl}${STARLIGHT_UPDATE_XML_PATH}`,
    marUrl,
    requests,
    get marStreamCancellations() {
      return marStreamCancellations;
    },
    shutdown: () => server.shutdown(),
  };
}
