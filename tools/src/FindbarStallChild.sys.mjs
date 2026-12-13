// SPDX-License-Identifier: MPL-2.0
/// <reference types="jsr:@types/gecko" />

// Loaded only by the Linux acceptance test in its synthetic browser profile.
// No source, duration, target PID or other parameter can be supplied.
export class FindbarStallChild extends JSProcessActorChild {
  /** @param {ReceiveMessageArgument} message */
  receiveMessage({ name, data }) {
    if (
      name !== "Stall" || data != null ||
      !/^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(
        Services.appinfo.remoteType,
      )
    ) throw new Error("not a dedicated Findbar process");

    // Always release the loop if the harness loses its control channel.
    const clock =
      /** @type {typeof ChromeUtils & { now(): number }} */ (ChromeUtils);
    const deadline = clock.now() + 12_000;
    while (clock.now() < deadline) {
      // Simulate a synchronous stall of this process's JS thread.
    }
    return "released";
  }
}
