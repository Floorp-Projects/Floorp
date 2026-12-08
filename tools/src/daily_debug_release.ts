// SPDX-License-Identifier: MPL-2.0

const repository = "Floorp-Projects/Floorp-Runtime";
const releaseApi = "https://api.github.com/repos/" + repository + "/releases";
const releaseUrl = "https://github.com/" + repository + "/releases";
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

async function fetchReleasePage(page: number): Promise<ReleaseMetadata[]> {
  for (let attempt = 1;; attempt++) {
    try {
      const response = await fetch(releaseApi + "?per_page=100&page=" + page);
      if (!response.ok) {
        throw new Error("GitHub releases returned HTTP " + response.status);
      }
      const releases = await response.json();
      if (!Array.isArray(releases)) {
        throw new Error("GitHub releases did not return a release list");
      }
      return releases;
    } catch (error) {
      if (attempt === 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
}

export async function latestDailyDebugRelease(): Promise<DailyDebugRelease> {
  for (let page = 1;; page++) {
    const releases = await fetchReleasePage(page);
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
