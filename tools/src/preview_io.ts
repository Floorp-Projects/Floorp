// SPDX-License-Identifier: MPL-2.0
const LIMIT = 512 * 1024 * 1024;
export async function sha256File(
  file: string,
): Promise<{ sha256: string; size: number }> {
  const info = await Deno.lstat(file);
  if (!info.isFile || info.isSymlink || !info.size || info.size > LIMIT) {
    throw new Error(`Invalid preview archive size or type: ${file}`);
  }
  const data = await Deno.readFile(file);
  if (data.length !== info.size) {
    throw new Error(`Unstable archive size: ${file}`);
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return { sha256: digest.toHex(), size: info.size };
}

export async function checked(
  executable: string,
  args: string[],
  options: Deno.CommandOptions = {},
): Promise<string> {
  const result = await new Deno.Command(executable, {
    args,
    stdout: "piped",
    stderr: "piped",
    ...options,
  }).output();
  if (!result.success) {
    const cause = new TextDecoder().decode(result.stderr).trim();
    throw new Error(
      `Preview command failed (${executable}, exit ${result.code}): ${
        cause.slice(-4000)
      }`,
    );
  }
  return new TextDecoder().decode(result.stdout);
}
