// Temporary files in the origin-private file system (OPFS). Works on the main thread and in workers.
// - Exports (TEMP_DIR): light mode streams its export here instead of building it in memory, then shares
//   or downloads the resulting File (which lives on disk).
// - Audio cache (AUDIO_DIR): analysis keeps each job's 16 kHz mono audio here for transcription (see
//   media/audioCache), so the speech model never has to decode the video again.

export const TEMP_DIR = "cutter-exports";
export const AUDIO_DIR = "cutter-audio";

type StorageWithDir = StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> };

async function tempDir(create: boolean, name = TEMP_DIR): Promise<FileSystemDirectoryHandle | null> {
  const storage = (globalThis.navigator as Navigator | undefined)?.storage as StorageWithDir | undefined;
  if (!storage?.getDirectory) return null;
  const root = await storage.getDirectory();
  try {
    return await root.getDirectoryHandle(name, { create });
  } catch (err) {
    if (!create && err instanceof DOMException && err.name === "NotFoundError") return null;
    throw err;
  }
}

/**
 * Whether this browser has OPFS. Sync access handles are only exposed in workers, so the media worker
 * checks those itself when it opens the file, and falls back to memory if it can't.
 */
export function opfsSupported(): boolean {
  const storage = (globalThis.navigator as Navigator | undefined)?.storage as StorageWithDir | undefined;
  return typeof storage?.getDirectory === "function";
}

/** A fresh, unique temp file name. */
export function tempName(ext: string): string {
  return `${crypto.randomUUID()}.${ext}`;
}

/** FNV-1a over UTF-16 code units, as 8 hex digits. */
function fnv1a(s: string, seed: number): string {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/** The audio cache file of a job (in AUDIO_DIR), derived from its key: the same file always gets the same name. */
export function audioCacheName(jobKey: string): string {
  return `pcm-${fnv1a(jobKey, 0x811c9dc5)}${fnv1a(jobKey, 0x01234567)}.s16`;
}

export async function tempHandle(name: string, dirName = TEMP_DIR): Promise<FileSystemFileHandle> {
  const dir = await tempDir(true, dirName);
  if (!dir) throw new Error("This browser has no origin-private file system.");
  return dir.getFileHandle(name, { create: true });
}

/** The finished temp file (a File backed by disk, not memory). */
export async function tempFile(name: string, dirName = TEMP_DIR): Promise<File> {
  const dir = await tempDir(false, dirName);
  if (!dir) throw new Error("The exported file is missing.");
  return (await dir.getFileHandle(name)).getFile();
}

/** Removes one temp file; best effort (it may be gone or still open elsewhere). */
export async function removeTemp(name: string, dirName = TEMP_DIR): Promise<void> {
  try {
    await (await tempDir(false, dirName))?.removeEntry(name);
  } catch {
    // Best effort only.
  }
}

/**
 * Removes leftovers from earlier visits (a closed tab, a crash). A file still open in another tab stays.
 * With `olderThanMs`, only files last written longer ago than that go: another tab may still want a
 * newer one between its writes (the audio cache sits closed from analysis until transcription).
 */
export async function clearTemps(opts: { dir?: string; olderThanMs?: number } = {}): Promise<void> {
  const dirName = opts.dir ?? TEMP_DIR;
  try {
    const dir = (await tempDir(false, dirName)) as (FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }) | null;
    if (!dir) return;
    const names: string[] = [];
    for await (const name of dir.keys()) names.push(name);
    const now = Date.now();
    for (const name of names) {
      if (opts.olderThanMs !== undefined) {
        const modified = await dir
          .getFileHandle(name)
          .then((h) => h.getFile())
          .then((f) => f.lastModified)
          .catch(() => now); // unreadable (e.g. a directory, or open for writing): leave it
        if (now - modified <= opts.olderThanMs) continue;
      }
      await removeTemp(name, dirName);
    }
  } catch {
    // Best effort only.
  }
}
