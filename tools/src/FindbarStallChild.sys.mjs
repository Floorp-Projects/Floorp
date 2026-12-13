// SPDX-License-Identifier: MPL-2.0

// Loaded only by the Linux acceptance test in its synthetic browser profile.
// No source, duration, target PID or other parameter can be supplied.
export class FindbarStallChild extends JSProcessActorChild {
  receiveMessage({ name, data }) {
    if (
      name !== "Stall" || data != null ||
      !/^webIsolated=https:\/\/fh-[a-f0-9-]{36}\.invalid$/.test(
        Services.appinfo.remoteType,
      )
    ) throw new Error("not a dedicated Findbar process");

    // Always release the loop if the harness loses its control channel.
    const deadline = ChromeUtils.now() + 12_000;
    while (ChromeUtils.now() < deadline) {
      // Simulate a synchronous stall of this process's JS thread.
    }
    return "released";
  }
}
