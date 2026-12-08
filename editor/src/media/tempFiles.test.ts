import { afterEach, describe, expect, it, vi } from "vitest";
import { AUDIO_DIR, audioCacheName, clearTemps, TEMP_DIR } from "./tempFiles";

type Entry = { lastModified: number; locked?: boolean };

/** A fake OPFS root: directories of files with a lastModified; locked files can't be removed. */
function fakeOpfs(dirs: Record<string, Record<string, Entry>>) {
  const dirHandle = (files: Record<string, Entry>) => ({
    async *keys() {
      yield* Object.keys(files);
    },
    async getFileHandle(name: string) {
      if (!files[name]) throw new DOMException("missing", "NotFoundError");
      return { getFile: async () => ({ lastModified: files[name].lastModified }) };
    },
    async removeEntry(name: string) {
      if (files[name]?.locked) throw new DOMException("in use", "NoModificationAllowedError");
      delete files[name];
    },
  });
  const root = {
    async getDirectoryHandle(name: string) {
      if (!dirs[name]) throw new DOMException("missing", "NotFoundError");
      return dirHandle(dirs[name]);
    },
  };
  vi.stubGlobal("navigator", { storage: { getDirectory: async () => root } });
  return dirs;
}

afterEach(() => vi.unstubAllGlobals());

describe("audioCacheName", () => {
  it("is stable per job key, differs between keys and is a plain file name", () => {
    const a = audioCacheName("talk.mp4|123|456");
    expect(audioCacheName("talk.mp4|123|456")).toBe(a);
    expect(audioCacheName("talk.mp4|123|457")).not.toBe(a);
    expect(a).toMatch(/^[a-z0-9.-]+$/);
  });
});

describe("clearTemps", () => {
  const DAY = 24 * 3600 * 1000;
  it("for the audio cache: removes only files older than the given age; a file in use stays", async () => {
    const now = Date.now();
    const dirs = fakeOpfs({
      [AUDIO_DIR]: {
        old: { lastModified: now - 2 * DAY },
        recent: { lastModified: now - 1000 }, // another tab's cache, still wanted
        oldLocked: { lastModified: now - 2 * DAY, locked: true },
      },
    });
    await clearTemps({ dir: AUDIO_DIR, olderThanMs: DAY });
    expect(Object.keys(dirs[AUDIO_DIR]).sort()).toEqual(["oldLocked", "recent"]);
  });

  it("exports keep their behaviour: every leftover is removed", async () => {
    const dirs = fakeOpfs({ [TEMP_DIR]: { a: { lastModified: Date.now() } } });
    await clearTemps();
    expect(dirs[TEMP_DIR]).toEqual({});
  });

  it("is quiet without the directory or without OPFS", async () => {
    fakeOpfs({});
    await expect(clearTemps({ dir: AUDIO_DIR, olderThanMs: DAY })).resolves.toBeUndefined();
    vi.stubGlobal("navigator", {});
    await expect(clearTemps({ dir: AUDIO_DIR, olderThanMs: DAY })).resolves.toBeUndefined();
  });
});
