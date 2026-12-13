// SPDX-License-Identifier: MPL-2.0

// Fixed synthetic findbar policy. One ASCII byte in each direction, one
// outstanding command. No browser privileges, package loading or user data.
const input = new Uint8Array(1);
const send = (byte: string) =>
  Deno.stdout.writeSync(Uint8Array.of(byte.charCodeAt(0)));

while (Deno.stdin.readSync(input) === 1) {
  switch (String.fromCharCode(input[0])) {
    case "A":
      send("T"); // Activate: place at top.
      break;
    case "D":
      send("B"); // Propose browser-default placement.
      break;
    case "P":
      send("P");
      break;
    case "S":
      send("S");
      // Block the JS thread, including heartbeat handling. The finite outer
      // bound is a failsafe if the test runner itself is killed.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
      break;
    case "X":
      Deno.exit(23);
      break;
    default:
      Deno.exit(24);
  }
}
