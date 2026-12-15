// SPDX-License-Identifier: MPL-2.0

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { PROJECT_ROOT } from "./defines.ts";
import {
  assertFullDevice,
  assertVolume,
  fillUntilFull,
  observeSignedCapacity,
  requireFullBlock,
  storageMode,
  volumePaths,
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

Deno.test("UV-15 signed cache and journal have separate fixed, disposable mount points", () => {
  const nonce = "99887766-5544-4321-aabb-ccddeeff0011";
  const cache = volumePaths(nonce, "signed-cache");
  const journal = volumePaths(nonce, "signed-journal");
  assertEquals(cache.profile, journal.profile);
  assertEquals(cache.dir, journal.dir);
  assertEquals(
    cache.root,
    join(cache.profile, "floorp-signed-package-cache-v1"),
  );
  assertEquals(
    journal.root,
    join(cache.profile, "floorp-hotfix-signed-tests-v1"),
  );
  assertEquals(cache.profile, join(cache.dir, "profile-publish"));
  assertEquals(
    cache.dir,
    join(PROJECT_ROOT, "_dist", "feature-signed-republish-" + nonce),
  );
  assertEquals(cache.image, join(cache.dir, "signed-cache.ext2"));
  assertEquals(journal.image, join(cache.dir, "signed-journal.ext2"));
  const regular = volumePaths(nonce, "findbar-placement");
  assertEquals(
    regular.root,
    join(
      PROJECT_ROOT,
      "_dist",
      "feature-storage-fault-" + nonce,
      "profile",
      "floorp-feature-findbar-placement",
    ),
  );
  for (
    const id of ["signed", "signed-cache/..", "/tmp", "../other", "toString"]
  ) {
    assertThrows(() => volumePaths(nonce, id));
  }
  assertThrows(() => volumePaths("../" + nonce, "signed-cache"));
});

Deno.test("UV-15 only releases the matching full volume after a completed signed write", async () => {
  const dir = await Deno.makeTempDir();
  const seen: string[] = [];
  const volume = (id: string) => ({
    fill() {
      seen.push("fill " + id);
      return Promise.resolve({
        errno: 28,
        bytes: 1024,
        dev: 4,
        mount: "11",
        capacity: 4096,
      });
    },
    full() {
      seen.push("full " + id);
      return Promise.resolve();
    },
    release() {
      seen.push("release " + id);
      return Promise.resolve();
    },
  });
  const volumes = { cache: volume("cache"), journal: volume("journal") };
  const signal = async (phase: string, stop: AbortSignal) => {
    using changes = Deno.watchFs(dir);
    const close = () => changes.close();
    stop.throwIfAborted();
    stop.addEventListener("abort", close, { once: true });
    try {
      const events = changes[Symbol.asyncIterator]();
      await Deno.mkdir(join(dir, phase));
      while (true) {
        try {
          if ((await Deno.stat(join(dir, phase + ".ok"))).isDirectory) return;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        if ((await events.next()).done) throw new Error("unexpected close");
      }
    } finally {
      stop.removeEventListener("abort", close);
    }
  };
  try {
    for (const boot of ["commit", "publish"]) {
      const order = boot === "commit"
        ? ["stage", "update"]
        : ["rollback", "disable"];
      const { result, pressure } = await observeSignedCapacity(
        dir,
        boot,
        volumes,
        async (cancel) => {
          const stop = AbortSignal.any([cancel, AbortSignal.timeout(5000)]);
          for (const op of order) {
            await signal(op, stop);
            seen.push(op);
            await signal(op + "-done", stop);
          }
          return 42;
        },
      );
      assertEquals(result, 42);
      assertEquals(pressure.map((entry) => entry.operation), order);
      assertEquals(pressure.map((entry) => entry.errno), [28, 28]);
      assertEquals(
        seen.splice(0),
        order.flatMap((op) => {
          const id = op === "stage" ? "cache" : "journal";
          return ["fill " + id, "full " + id, op, "release " + id];
        }),
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("UV-15 aborts the capacity observer when browser transport stops before a write", async () => {
  const dir = await Deno.makeTempDir();
  const unexpected = () => {
    throw new Error("unrequested volume operation");
  };
  const volume = { fill: unexpected, full: unexpected, release: unexpected };
  try {
    await assertRejects(
      () =>
        observeSignedCapacity(
          dir,
          "commit",
          { cache: volume, journal: volume },
          () => Promise.reject(new Error("transport lost")),
        ),
      Error,
      "transport lost",
    );
    assertEquals(await Array.fromAsync(Deno.readDir(dir)), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("UV-15 a volume failure cancels the blocked browser command and preserves its cause", async () => {
  const dir = await Deno.makeTempDir();
  const failure = new Error("mount lost before fill");
  let cancelled = false;
  const volume = {
    fill: () => Promise.reject(failure),
    full: () => {
      throw new Error("unexpected verification");
    },
    release: () => {
      throw new Error("unexpected release");
    },
  };
  try {
    const error = await assertRejects(() =>
      observeSignedCapacity(
        dir,
        "commit",
        { cache: volume, journal: volume },
        async (signal?: AbortSignal) => {
          await Deno.mkdir(join(dir, "stage"));
          const cutoff = AbortSignal.timeout(3000);
          const cancel = signal ? AbortSignal.any([signal, cutoff]) : cutoff;
          if (!cancel.aborted) {
            await new Promise<void>((resolve) =>
              cancel.addEventListener("abort", () => resolve(), { once: true })
            );
          }
          cancelled = signal?.aborted === true;
          throw new Error("command interrupted");
        },
      )
    );
    assertEquals(cancelled, true);
    assertEquals(error, failure);
    assertEquals(
      (await Array.fromAsync(Deno.readDir(dir))).map((entry) => entry.name),
      ["stage"],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
