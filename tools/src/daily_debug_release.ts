// SPDX-License-Identifier: MPL-2.0

const repository = "Floorp-Projects/Floorp-Runtime";
const releaseApi = "https://api.github.com/repos/" + repository + "/releases";
const releaseUrl = "https://github.com/" + repository + "/releases";
export const RUNTIME_GITHUB_TOKEN_ENV = "FLOORP_RUNTIME_GITHUB_TOKEN";
const maxRetryDelayMs = 60_000;
const tagPattern = /^daily-debug-([1-9][0-9]*)(?:-([1-9][0-9]*))?$/;
const bundleNames = [
  "windows-x86_64-artifacts.zip",
  "linux-x86_64-artifacts.zip",
  "linux-aarch64-artifacts.zip",
  "mac-universal-artifacts.zip",
  "firefox-pr-tests-linux-x86_64.tar",
];

interface ReleaseAsset {
  name: string;
  state: string;
  size: number;
  digest: string | null;
}

interface ReleaseMetadata {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  assets: ReleaseAsset[];
}

interface DailyDebugAsset {
  name: string;
  size: number;
  hash: string;
  downloadUrl: string;
}

interface DailyDebugRelease {
  tag: string;
  url: string;
  assets: Record<string, DailyDebugAsset>;
}

export function selectDailyDebugRelease(
  releases: ReleaseMetadata[],
): DailyDebugRelease | undefined {
  const candidates = releases.flatMap((release) => {
    const tag = tagPattern.exec(release.tag_name);
    const number = Number(tag?.[1]);
    const attempt = Number(tag?.[2] ?? 1);
    return Number.isSafeInteger(number) && Number.isSafeInteger(attempt) &&
        !release.draft && release.prerelease
      ? [{ release, number, attempt }]
      : [];
  }).sort((a, b) => b.number - a.number || b.attempt - a.attempt);
  for (const { release } of candidates) {
    const tag = release.tag_name;
    const assets: Record<string, DailyDebugAsset> = {};
    for (const asset of release.assets) {
      const hash = /^sha256:([0-9a-f]{64})$/.exec(asset.digest ?? "")?.[1];
      if (
        bundleNames.includes(asset.name) && asset.state === "uploaded" &&
        hash && Number.isSafeInteger(asset.size) && asset.size > 0
      ) {
        assets[asset.name] = {
          name: asset.name,
          size: asset.size,
          hash,
          downloadUrl: releaseUrl + "/download/" + tag + "/" + asset.name,
        };
      }
    }
    if (bundleNames.every((name) => assets[name])) {
      return { tag, url: releaseUrl + "/tag/" + tag, assets };
    }
  }
}

export class GitHubReleaseRateLimitError extends Error {
  constructor(delayMs: number) {
    const retry = Number.isFinite(delayMs)
      ? `Retry in ${Math.ceil(delayMs / 1000)} seconds`
      : "Retry when GitHub's rate limit resets";
    super(
      `GitHub releases rate limit reached. ${retry} or set ${RUNTIME_GITHUB_TOKEN_ENV} to a token with access to public releases.`,
    );
    this.name = "GitHubReleaseRateLimitError";
  }
}

function rateLimitDelay(response: Response): number | undefined {
  if (response.status !== 403 && response.status !== 429) return;

  const retryAfter = response.headers.get("retry-after");
  const retrySeconds = retryAfter === null ? NaN : Number(retryAfter);
  const primaryLimit = response.headers.get("x-ratelimit-remaining") === "0";
  const resetSeconds = Number(response.headers.get("x-ratelimit-reset"));
  const primaryDelay = primaryLimit
    ? Number.isSafeInteger(resetSeconds) && resetSeconds > 0
      ? resetSeconds * 1000 - Date.now() + 1000
      : Infinity
    : 0;

  if (Number.isFinite(retrySeconds) && retrySeconds >= 0) {
    return Math.max(1000, retrySeconds * 1000, primaryDelay);
  }
  if (primaryLimit) return Math.max(1000, primaryDelay);
  if (response.status === 429) return maxRetryDelayMs;
}

async function fetchReleasePage(
  page: number,
  githubToken: string | undefined,
): Promise<ReleaseMetadata[]> {
  const headers = new Headers({ Accept: "application/vnd.github+json" });
  const token = githubToken?.trim();
  if (token) {
    if (!/^[!-~]+$/.test(token)) {
      throw new Error(`${RUNTIME_GITHUB_TOKEN_ENV} has an invalid format.`);
    }
    headers.set("Authorization", `Bearer ${token}`);
  }
  for (let attempt = 1;; attempt++) {
    let response: Response;
    try {
      response = await fetch(releaseApi + "?per_page=100&page=" + page, {
        headers,
        redirect: "manual",
      });
      if (response.ok) {
        const releases = await response.json();
        if (!Array.isArray(releases)) {
          throw new Error("GitHub releases did not return a release list");
        }
        return releases;
      }
    } catch (error) {
      if (attempt === 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      continue;
    }
    const delay = rateLimitDelay(response);
    if (delay === undefined && response.status === 403) {
      const denial: unknown = await response.json().catch(() => null);
      if (
        denial && typeof denial === "object" && "message" in denial &&
        typeof denial.message === "string" &&
        /\bsecondary rate limit\b/i.test(denial.message)
      ) {
        // GitHub asks clients to wait at least a minute when no delay is provided.
        throw new GitHubReleaseRateLimitError(60_000);
      }
    } else {
      await response.body?.cancel();
    }
    if (delay !== undefined) {
      if (attempt === 5 || delay > maxRetryDelayMs) {
        throw new GitHubReleaseRateLimitError(delay);
      }
    } else if (response.status < 500 || attempt === 5) {
      throw new Error("GitHub releases returned HTTP " + response.status);
    }
    await new Promise((resolve) =>
      setTimeout(resolve, delay ?? 1000 * attempt)
    );
  }
}

export async function latestDailyDebugRelease(
  githubToken?: string,
): Promise<DailyDebugRelease> {
  if (
    githubToken === undefined && Deno.permissions.querySync({
        name: "env",
        variable: RUNTIME_GITHUB_TOKEN_ENV,
      }).state === "granted"
  ) {
    githubToken = Deno.env.get(RUNTIME_GITHUB_TOKEN_ENV);
  }
  for (let page = 1;; page++) {
    const releases = await fetchReleasePage(page, githubToken);
    const selected = selectDailyDebugRelease(releases);
    if (selected) return selected;
    if (releases.length < 100) {
      throw new Error(
        "No complete daily-debug-* prerelease has been published",
      );
    }
  }
}

if (import.meta.main) {
  console.log(JSON.stringify(await latestDailyDebugRelease()));
}
