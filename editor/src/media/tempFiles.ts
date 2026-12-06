// Temporary export files in the origin-private file system (OPFS). Light mode streams its export here
// instead of building it in memory, then shares or downloads the resulting File (which lives on disk).
// Works on the main thread and in workers.

export const TEMP_DIR = "cutter-exports";

type StorageWithDir = StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> };

async function tempDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  const storage = (globalThis.navigator as Navigator | undefined)?.storage as StorageWithDir | undefined;
  if (!storage?.getDirectory) return null;
  const root = await storage.getDirectory();
  try {
    return await root.getDirectoryHandle(TEMP_DIR, { create });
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

export async function tempHandle(name: string): Promise<FileSystemFileHandle> {
  const dir = await tempDir(true);
  if (!dir) throw new Error("This browser has no origin-private file system.");
  return dir.getFileHandle(name, { create: true });
}

/** The finished temp file (a File backed by disk, not memory). */
export async function tempFile(name: string): Promise<File> {
  const dir = await tempDir(false);
  if (!dir) throw new Error("The exported file is missing.");
  return (await dir.getFileHandle(name)).getFile();
}

/** Removes one temp file; best effort (it may be gone or still open elsewhere). */
export async function removeTemp(name: string): Promise<void> {
  try {
    await (await tempDir(false))?.removeEntry(name);
  } catch {
    // Best effort only.
  }
}

/** Removes leftovers from earlier visits (a closed tab, a crash). A file still open in another tab stays. */
export async function clearTemps(): Promise<void> {
  try {
    const dir = (await tempDir(false)) as (FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }) | null;
    if (!dir) return;
    for await (const name of dir.keys()) await removeTemp(name);
  } catch {
    // Best effort only.
  }
}
