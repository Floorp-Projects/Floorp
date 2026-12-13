// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  assertFullDevice,
  assertVolume,
  fillUntilFull,
  requireFullBlock,
  storageMode,
} from "./feature_host_enospc.ts";

const mount =
  "35 9 0:45 / /qa/root rw,nosuid,nodev - fuse.ext4 /qa/image rw,user_id=1000,group_id=1000";
const volume = {
  uid: 1000,
  dev: 45,
  host: 27,
  root: "/qa/root",
  image: "/qa/image",
  capacity: 4096 * 1024,
};

Deno.test("UV-15 only accepts an explicit mode, never a destination", () => {
  assertEquals(storageMode([]), "directory");
  assertEquals(storageMode(["--enospc"]), "volume");
  assertEquals(storageMode(["--full-device"]), "device");
  assertThrows(() => storageMode(["--full-device", "--enospc"]));
  assertThrows(() => storageMode(["--full-device=/dev/full"]));
  for (const args of [["/tmp"], ["--enospc=/"], ["--enospc", "/tmp"]]) {
    assertThrows(() => storageMode(args));
  }
});

Deno.test("UV-15 requires a unique owned, bounded fuse2fs mount and device", () => {
  assertEquals(assertVolume(mount, volume), "35");
  for (
    const wrong of [
      "",
      mount.replace("ext4", "other"),
      mount.replace("image", "another"),
      mount.replace("root", "elsewhere"),
      mount.replace("user_id=1000", "user_id=0"),
      mount.replace("nodev", "dev"),
      mount + ",allow_other",
      mount + "\n" + mount.replace("root", "alias"),
      mount + "\n" + mount.replace("0:45", "0:46"),
      mount + "\n" +
      mount.replace("root", "root/nested").replace("0:45", "0:46"),
    ]
  ) assertThrows(() => assertVolume(wrong, volume));
  for (
    const wrong of [
      { uid: 0 },
      { dev: 46 },
      { host: 45 },
      { capacity: 0 },
      { capacity: volume.capacity + 1 },
    ]
  ) assertThrows(() => assertVolume(mount, { ...volume, ...wrong }));
});

const file = { dev: 45, uid: 1000, isFile: true, nlink: 1, size: 0 };
Deno.test("UV-15 refuses an unrelated descriptor before writing", async () => {
  let writes = 0;
  for (
    const wrong of [
      { dev: 27 },
      { uid: 0 },
      { isFile: false },
      { nlink: 2 },
      { size: 1 },
    ]
  ) {
    await assertRejects(() =>
      fillUntilFull(volume, { ...file, ...wrong }, () => {
        writes++;
        return Promise.resolve(1024);
      })
    );
  }
  assertEquals(writes, 0);
});

Deno.test("UV-15 requires actual ENOSPC following writes and bounds the fill", async () => {
  let writes = 0;
  const full = new Error("No space left on device (os error 28)");
  const result = await fillUntilFull(
    volume,
    file,
    () => ++writes === 3 ? Promise.reject(full) : Promise.resolve(1024),
  );
  assertEquals(result, { errno: 28, bytes: 2048 });
  await assertRejects(() =>
    fillUntilFull(volume, file, () => Promise.reject(full))
  );
  for (const error of [new Error("ENOSPC"), new Error("(os error 5)")]) {
    writes = 0;
    await assertRejects(() =>
      fillUntilFull(
        volume,
        file,
        () => ++writes === 2 ? Promise.reject(error) : Promise.resolve(1024),
      )
    );
    assertEquals(writes, 2);
  }
  await assertRejects(() =>
    fillUntilFull(volume, file, () => Promise.resolve(512))
  );
  let total = 0;
  await assertRejects(() =>
    fillUntilFull(volume, file, (block) => {
      total += block.length;
      return Promise.resolve(block.length);
    })
  );
  assertEquals(total, 4 * 1024 * 1024);
});

Deno.test("UV-15 rechecks actual allocation failure on the original mounted file", async () => {
  const expected = Object.assign(new Error("full"), { code: "ENOSPC" });
  let calls = 0;
  await requireFullBlock((chunk: Uint8Array) => {
    assertEquals(chunk.byteLength, 1024);
    calls++;
    return Promise.reject(expected);
  });
  assertEquals(calls, 1);
  await assertRejects(() => requireFullBlock(() => Promise.resolve(1024)));
  await assertRejects(() =>
    requireFullBlock(() => Promise.reject(new Error("not writable")))
  );
});

Deno.test("UV-15 only accepts Linux character device 1:7 for the fixed write fault", () => {
  const linuxFull = { isCharDevice: true, rdev: 263 };
  assertFullDevice(linuxFull);
  assertThrows(() => assertFullDevice({ ...linuxFull, isCharDevice: false }));
  assertThrows(() => assertFullDevice({ ...linuxFull, rdev: 259 }));
  assertThrows(() => assertFullDevice({ ...linuxFull, rdev: null }));
});
