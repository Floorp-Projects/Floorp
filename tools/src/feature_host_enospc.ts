// SPDX-License-Identifier: MPL-2.0

// UV-15 Linux runner only. There is deliberately no path argument,
// privileged fallback, or attempt to consume free space on the profile volume.
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { statfs } from "node:fs/promises";
import { settleWithin } from "./async_utils.ts";
import { PROJECT_ROOT } from "./defines.ts";

const limit = 4 * 1024 * 1024;
const mounts = () => Deno.readTextFile("/proc/self/mountinfo");

export function storageMode(args: string[]) {
  if (!args.length) return "directory";
  assert(args.length === 1, "Only one storage fault may be selected");
  if (args[0] === "--full-device") return "device";
  assert(args[0] === "--enospc", "Expected --enospc or --full-device");
  return "volume";
}

// Linux /dev/full always fails writes with errno 28. Do not accept an
// arbitrary path, a regular file or another device for this fault.
export function assertFullDevice(
  file: Pick<Deno.FileInfo, "isCharDevice" | "rdev">,
) {
  assert(file.isCharDevice && file.rdev === (1 << 8) + 7);
}

export async function checkFullDevice() {
  assertEquals(Deno.build.os, "linux");
  assertFullDevice(await Deno.lstat("/dev/full"));
  using device = await Deno.open("/dev/full", { write: true });
  assertFullDevice(await device.stat());
  await requireFullBlock((bytes) => device.write(bytes));
}

export function assertVolume(info: string, volume: {
  root: string;
  image: string;
  uid: number;
  dev: number;
  host: number;
  capacity: number;
}) {
  const { root, image, uid, dev, host, capacity } = volume;
  assert(uid > 0 && dev !== host && capacity > 0 && capacity <= limit);
  const rows = info.trim().split("\n").map((line) => line.split(" "));
  const targets = rows.filter((row) =>
    row[4] === root || row[4]?.startsWith(root + "/")
  );
  assertEquals(targets.length, 1);
  const row = targets[0];
  const separator = row.indexOf("-");
  // fuse2fs uses the "ext4" FUSE subtype even for ext2 images.
  assert(row[3] === "/" && row[4] === root);
  const flags = row[5].split(",");
  assert(["rw", "nodev", "nosuid"].every((flag) => flags.includes(flag)));
  assert(
    separator >= 6 && row[separator + 1] === "fuse.ext4" &&
      row[separator + 2] === image &&
      row[separator + 3].split(",").includes("user_id=" + uid) &&
      !row[separator + 3].includes("allow_other"),
  );
  assertEquals(
    rows.filter((other) => other[2] === row[2] || other.includes(image)).length,
    1,
  );
  // Linux FUSE pseudo-devices have major 0. Match stat().st_dev to mountinfo.
  const minor = Number(/^0:(\d+)$/.exec(row[2])?.[1]);
  assertEquals((minor % 256) + Math.floor(minor / 256) * 1048576, dev);
  return row[0];
}

function noSpace(error: unknown) {
  return error instanceof Error &&
    (("code" in error && error.code === "ENOSPC") ||
      error.message.includes("(os error 28)"));
}

export async function fillUntilFull(
  volume: Parameters<typeof assertVolume>[1],
  file: Pick<Deno.FileInfo, "uid" | "dev" | "isFile" | "nlink" | "size">,
  write: Deno.FsFile["write"],
) {
  // Check the open descriptor before the first byte. A detached mount must
  // never redirect the fill onto the ordinary filesystem underneath.
  assert(
    volume.uid > 0 && volume.dev !== volume.host && volume.capacity <= limit,
  );
  assert(
    file.isFile && file.nlink === 1 && file.size === 0 &&
      file.dev === volume.dev && file.uid === volume.uid,
  );
  const block = new Uint8Array(1024).fill(1);
  for (
    let bytes = 0;
    bytes + block.length <= volume.capacity;
    bytes += block.length
  ) {
    try {
      assertEquals(await write(block), block.length);
    } catch (error) {
      if (bytes > 0 && noSpace(error)) return { errno: 28, bytes };
      throw error;
    }
  }
  throw new Error("No ENOSPC within the dedicated volume limit");
}

// Creating an empty file may succeed on ext2 even when no data block can
// be allocated. Require the OS error on a write, not just a directory entry.
export async function requireFullBlock(write: Deno.FsFile["write"]) {
  try {
    await write(new Uint8Array(1024).fill(1));
  } catch (error) {
    if (noSpace(error)) return;
    throw error;
  }
  throw new Error("Journal volume unexpectedly writable");
}

// The outer namespace is the mount point. The signed host must create
// and verify its own per-feature directory, without seeing the filler.
export function volumePaths(nonce: string, id: string) {
  assert(/^[a-f0-9-]{36}$/.test(nonce));
  const signed = id === "signed-cache" || id === "signed-journal";
  assert(
    signed || id === "findbar-placement" || id === "back-button-visibility",
  );
  const prefix = signed
    ? "feature-signed-republish-"
    : "feature-storage-fault-";
  const dir = join(PROJECT_ROOT, "_dist", prefix + nonce);
  const profile = join(dir, signed ? "profile-publish" : "profile");
  const image = join(dir, id + ".ext2");
  const root = join(
    profile,
    id === "signed-cache"
      ? "floorp-signed-package-cache-v1"
      : id === "signed-journal"
      ? "floorp-hotfix-signed-tests-v1"
      : "floorp-feature-" + id,
  );
  return { dir, profile, image, root };
}

export async function mountJournal(
  cleanup: AsyncDisposableStack,
  nonce: string,
  id: string,
) {
  const uid = Deno.uid(), gid = Deno.gid();
  assert(
    Deno.build.os === "linux" && uid && gid,
    "Unprivileged Linux runner required",
  );
  const { dir, profile, image, root } = volumePaths(nonce, id);
  const status = await Deno.readTextFile("/proc/self/status");
  assertEquals(/^Uid:\s+(.*)$/m.exec(status)?.[1].split(/\s+/).map(Number), [
    uid,
    uid,
    uid,
    uid,
  ]);
  assert((await Deno.stat("/dev/fuse")).isCharDevice, "FUSE is required");
  const filler = join(root, ".uv15-fill");
  assert(/^[a-zA-Z0-9_./-]+$/.test(dir), "Unescaped mount paths required");
  const host = (await Deno.lstat(dir)).dev;
  for (const path of [dir, profile]) {
    assertEquals(await Deno.realPath(path), path);
    const stat = await Deno.lstat(path);
    assert(
      stat.isDirectory && stat.dev === host && stat.uid === uid &&
        stat.mode && (stat.mode & 0o777) === 0o700,
    );
  }
  const free = await statfs(dir);
  assert(free.bavail * free.bsize > 64 * limit, "Insufficient host headroom");
  await Deno.mkdir(root, { mode: 0o700 });
  const original = await Deno.lstat(root);
  cleanup.defer(async () => {
    const current = await Deno.lstat(root);
    assert(current.dev === host && current.ino === original.ino);
    await Deno.remove(root);
  });
  const options = {
    clearEnv: true,
    env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
    stdin: "null",
    stdout: "null",
    stderr: "inherit",
  } as const;
  let running = false;
  {
    using backing = await Deno.open(image, {
      createNew: true,
      write: true,
      mode: 0o600,
    });
    const initial = await backing.stat();
    const checkImage = async () => {
      const stat = await Deno.lstat(image);
      assert(
        stat.isFile && stat.nlink === 1 && stat.uid === uid &&
          stat.dev === host && stat.ino === initial.ino,
      );
      return stat;
    };
    cleanup.defer(async () => {
      assert(!running, "fuse2fs still owns the image");
      const info = await mounts();
      assert(
        !info.includes(" " + image + " ") && !info.includes(" " + root + " "),
      );
      await checkImage();
      await Deno.remove(image);
    });
    assertEquals(await backing.write(new Uint8Array(limit)), limit);
    await backing.sync();
    await checkImage();
    const owner = "nodiscard,root_owner=" + uid + ":" + gid;
    const format = await new Deno.Command("mke2fs", {
      ...options,
      args: ["-q", "-t", "ext2", "-m", "1", "-b", "1024", "-E", owner, image],
    }).output();
    assert(format.success, "mke2fs failed");
    const formatted = await checkImage();
    assertEquals(formatted.size, limit);
    if ((formatted.blocks ?? 0) * 512 < limit) {
      // Some formatters punch holes when zeroing metadata. Reallocate those
      // blocks before mounting, keeping the formatted bytes identical.
      const bytes = await Deno.readFile(image);
      assertEquals(bytes.length, limit);
      await backing.seek(0, Deno.SeekMode.Start);
      assertEquals(await backing.write(bytes), limit);
      await backing.sync();
      assert(
        ((await checkImage()).blocks ?? 0) * 512 >= limit,
        "Sparse backing image",
      );
    }
  }
  const child = new Deno.Command("fuse2fs", {
    ...options,
    args: ["-f", image, root],
  }).spawn();
  running = true;
  child.status.then(() => {
    running = false;
  });
  cleanup.defer(async () => {
    // Foreground libfuse handles SIGTERM by unmounting its own filesystem.
    // Never issue an unmount by path or delete a still-mounted backing file.
    if (running) {
      try {
        child.kill("SIGTERM");
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      assert(await settleWithin(child.status, 5000), "fuse2fs exit timeout");
    }
  });
  const deadline = Date.now() + 5000;
  while (!(await mounts()).includes(" " + root + " ")) {
    assert(
      Date.now() < deadline && !await settleWithin(child.status, 20),
      "fuse2fs unavailable",
    );
  }
  const dev = (await Deno.lstat(root)).dev;
  const verify = async () => {
    assert(running && await Deno.realPath(root) === root);
    const stat = await Deno.lstat(root);
    assert(stat.isDirectory && stat.dev === dev && stat.uid === uid);
    const fs = await statfs(root);
    const volume = {
      root,
      image,
      uid,
      dev,
      host,
      capacity: fs.bsize * fs.blocks,
    };
    return {
      ...volume,
      mount: assertVolume(await mounts(), volume),
      available: fs.bavail,
    };
  };
  const volume = await verify();
  const check = async () => {
    const current = await verify();
    assertEquals(current.mount, volume.mount);
    return current.available;
  };
  let inode: number | null = null;
  return {
    async fill() {
      await check();
      using file = await Deno.open(filler, {
        createNew: true,
        write: true,
        mode: 0o600,
      });
      const stat = await file.stat();
      inode = stat.ino;
      const result = await fillUntilFull(
        volume,
        stat,
        (block) => file.write(block),
      );
      return { ...result, dev, mount: volume.mount, capacity: volume.capacity };
    },
    async full() {
      assert(await check() <= 1, "Unexpected free blocks");
      using probe = await Deno.open(filler, { append: true });
      const stat = await probe.stat();
      assert(
        inode && stat.isFile && stat.dev === dev && stat.ino === inode &&
          stat.nlink === 1 && stat.uid === uid && stat.size > 0 &&
          stat.size + 1024 <= volume.capacity,
      );
      await requireFullBlock((block) => probe.write(block));
    },
    async release() {
      await this.full();
      await Deno.remove(filler);
      assert(await check() > 1, "Space not reclaimed");
    },
  };
}

type Volume = Awaited<ReturnType<typeof mountJournal>>;

// A single WebDriver operation owns the live signed host. Synchronize with
// that operation through empty directories in the private runner directory,
// outside both mounts. Never take a destination or payload from the browser.
export async function observeSignedCapacity<T>(
  dir: string,
  boot: string,
  volumes: { cache: Volume; journal: Volume },
  run: (signal: AbortSignal) => Promise<T>,
) {
  assert(boot === "commit" || boot === "publish");
  const operations = boot === "commit"
    ? ["stage", "update"]
    : ["rollback", "disable"];
  const parent = await Deno.lstat(dir);
  assert(parent.isDirectory);
  const controller = new AbortController();
  const watcher = Deno.watchFs(dir, { recursive: false });
  const events = watcher[Symbol.asyncIterator]();
  let ended = false;
  async function requested(name: string) {
    while (!ended) {
      try {
        const stat = await Deno.lstat(join(dir, name));
        // mountJournal has already checked the runner's uid. Comparing
        // marker ownership needs only the private directory's metadata.
        assert(stat.isDirectory && stat.uid === parent.uid);
        return;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      if (ended || (await events.next()).done) break;
    }
    throw new Error("Signed capacity check interrupted at " + name);
  }
  async function drive() {
    const evidence = [];
    for (const operation of operations) {
      const volume = operation === "stage" ? volumes.cache : volumes.journal;
      await requested(operation);
      const filled = await volume.fill();
      await volume.full();
      await Deno.mkdir(join(dir, operation + ".ok"), { mode: 0o700 });
      await requested(operation + "-done");
      // release() rechecks ENOSPC on the original inode, then verifies
      // free space after removing only its own filler.
      await volume.release();
      evidence.push({ operation, ...filled });
      await Deno.mkdir(join(dir, operation + "-done.ok"), { mode: 0o700 });
    }
    return evidence;
  }
  // The runner bounds the WebDriver call. A disconnected browser must
  // release the observer, and cleanup must never race a fill still in flight.
  const [action, pressure] = await Promise.allSettled([
    Promise.resolve().then(() => run(controller.signal)).finally(() => {
      ended = true;
      watcher.close();
    }),
    drive().catch((error: unknown) => {
      if (!ended) controller.abort(error);
      throw error;
    }),
  ]);
  controller.signal.throwIfAborted();
  if (action.status === "rejected") throw action.reason;
  if (pressure.status === "rejected") throw pressure.reason;
  return { result: action.value, pressure: pressure.value };
}
