// SPDX-License-Identifier: MPL-2.0

export async function withLocalHistoryPages(
  check: (start: string, end: string) => Promise<void>,
): Promise<void> {
  const { HttpServer } = ChromeUtils.importESModule(
    "chrome://remote/content/server/httpd.sys.mjs",
  ) as {
    HttpServer: new () => {
      start(port: number): void;
      stop(): Promise<void>;
      identity: { primaryPort: number };
      registerPathHandler(
        path: string,
        handler: (
          request: unknown,
          response: {
            write(html: string): void;
            setHeader(name: string, value: string, merge: boolean): void;
          },
        ) => void,
      ): void;
    };
  };
  const server = new HttpServer();
  for (const name of ["first", "last"]) {
    server.registerPathHandler("/" + name, (_, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8", false);
      response.write(`<!doctype html><title>${name}</title>`);
    });
  }
  server.start(-1);
  try {
    const base = `http://127.0.0.1:${server.identity.primaryPort}`;
    await check(base + "/first", base + "/last");
  } finally {
    await server.stop();
  }
}
