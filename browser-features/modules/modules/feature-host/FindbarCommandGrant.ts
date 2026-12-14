// SPDX-License-Identifier: MPL-2.0

const MODE = "nora.startup.mode";
const FEATURE = "nora.dev.findbar_placement_feature";
type Observer = (subject: unknown, topic: string, key: string) => void;
interface Preferences {
  getStringPref(key: string, fallback: string): string;
  getBoolPref(key: string, fallback: boolean): boolean;
  addObserver(key: string, observer: Observer): void;
  removeObserver(key: string, observer: Observer): void;
}

// One observer set per host, including while enable is offered without a
// running child. No observer retains a menu, window, host or proposal.
export class FindbarCommandGrant {
  #watching: string[] = [];
  #ready = false;
  #closed = false;
  #epoch = Symbol();
  #changed: Observer = (_subject, _topic, key) => {
    // Gecko observes prefixes. Ignore updates to unrelated descendants.
    if (this.#watching.includes(key)) this.#epoch = Symbol();
  };

  constructor(
    private readonly prefs: Preferences,
    private readonly processPref: string,
  ) {}

  capture() {
    if (this.#closed) return;
    if (!this.#watching.length) {
      try {
        for (const key of [MODE, FEATURE, this.processPref]) {
          this.#watching.push(key);
          this.prefs.addObserver(key, this.#changed);
          if (this.#closed) return;
        }
        this.#ready = true;
      } catch {
        this.close();
        return;
      }
    }
    if (!this.#ready) return;
    const epoch = this.#epoch;
    const current = () => {
      if (this.#closed || this.#epoch !== epoch) return false;
      try {
        const mode = this.prefs.getStringPref(MODE, "");
        if (
          (mode === "test" || mode === "dev") &&
          this.prefs.getBoolPref(FEATURE, false) &&
          this.prefs.getBoolPref(this.processPref, false)
        ) {
          return !this.#closed && this.#epoch === epoch;
        }
      } catch {
        // A permission we cannot read ends the original grant too.
      }
      this.#epoch = Symbol();
      return false;
    };
    if (current()) return current;
  }

  close(): boolean {
    this.#closed = true;
    for (const key of this.#watching.splice(0)) {
      try {
        this.prefs.removeObserver(key, this.#changed);
      } catch {
        this.#watching.push(key);
      }
    }
    return !this.#watching.length;
  }
}
