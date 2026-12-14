// SPDX-License-Identifier: MPL-2.0

// Pass fixed messages and allow-listed status codes only.
// A logging failure must not interrupt restoration or native fallback.
export function logWorkspace(
  level: "info" | "warn" | "debug" | "error",
  message: string,
  reason?: string,
) {
  try {
    if (reason === undefined) console[level](message);
    else console[level](message, reason);
  } catch {
    // Restoration can run before a logging sink is available.
  }
}
