// SPDX-License-Identifier: MPL-2.0

import { settleWithin } from "./async_utils.ts";

// Probe budgets only, not shipping limits. Start and cleanup have independent
// deadlines so even a failure during the first exchange is bounded.
const PROCESS_MS = 5_000;
const HEARTBEAT_MS = 500;

export class FeatureProcessProbe {
  #owner: symbol | null = null;
  #placement: "top" | "browser-default" | null = null;

  get placement() {
    return this.#placement;
  }

  async start() {
    if (this.#owner) throw new Error("already running");
    const child = new Deno.Command("deno", {
      args: [
        "run",
        "--no-config",
        "--no-prompt",
        "--cached-only",
        new URL("./feature_host_process_fixture.ts", import.meta.url).href,
      ],
      clearEnv: true,
      stdin: "piped",
      stdout: "piped",
    }).spawn();
    const reader = child.stdout.getReader();
    const writer = child.stdin.getWriter();
    const owner = this.#owner = Symbol();
    const revoke = () => {
      if (this.#owner !== owner) return;
      this.#owner = null;
      this.#placement = null;
    };
    let exited = false;
    const status = child.status.then((result) => {
      exited = true;
      revoke();
      return result;
    });

    async function cleanup() {
      revoke();
      if (!exited) child.kill("SIGKILL");
      const closed = Promise.all([status, reader.cancel(), writer.close()]);
      if (!await settleWithin(closed, PROCESS_MS)) {
        throw new Error("cleanup deadline");
      }
      await closed;
    }
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= cleanup();

    const send = (byte: string) =>
      writer.write(Uint8Array.of(byte.charCodeAt(0)));
    const exchange = async (byte?: string) => {
      if (this.#owner !== owner) throw new Error("retired");
      try {
        const reply = byte
          ? send(byte).then(() => reader.read())
          : reader.read();
        const heartbeat = byte === "P";
        if (!await settleWithin(reply, heartbeat ? HEARTBEAT_MS : PROCESS_MS)) {
          throw new Error(heartbeat ? "heartbeat deadline" : "reply deadline");
        }
        const { value, done } = await reply;
        if (done) throw new Error("disconnected");
        if (value.length !== 1) throw new Error("invalid response size");
        return String.fromCharCode(value[0]);
      } catch (error) {
        await stop();
        throw error;
      }
    };

    // Capture the connection's generation, never an identifier from the wire.
    // A valid response may still be queued when its child is retired.
    const prepare = async (byte: string) => {
      const policy = await exchange(byte);
      if (this.#owner !== owner || (policy !== "T" && policy !== "B")) {
        throw new Error("invalid registration");
      }
      return () => {
        if (this.#owner !== owner) return false;
        this.#placement = policy === "T" ? "top" : "browser-default";
        return true;
      };
    };
    try {
      if (!(await prepare("A"))()) throw new Error("activation retired");
    } catch (error) {
      await stop();
      throw error;
    }
    return {
      pid: child.pid,
      status,
      stop,
      prepareDefault: () => prepare("D"),
      ping: async () => {
        if (await exchange("P") !== "P") throw new Error("bad heartbeat");
      },
      stall: async () => {
        if (await exchange("S") !== "S") throw new Error("bad stall ack");
      },
      disconnect: async () => {
        // Close the actual receive pipe while the child is still waiting on
        // stdin. Closing the child's JS stdout object alone need not signal EOF.
        const pending = exchange();
        await reader.cancel();
        return await pending;
      },
      exit: async () => {
        const exiting = send("X").then(() => status);
        if (!await settleWithin(exiting, PROCESS_MS)) {
          throw new Error("exit deadline");
        }
        await exiting;
      },
    };
  }
}
