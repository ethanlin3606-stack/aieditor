import { isHeavy, stepBefore, withSettingDefaults, type Job } from "../core/queue";

const DB_NAME = "ai-editor";
const STORE = "jobs";
const DEBOUNCE_MS = 500;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "key" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const r = run(t.objectStore(STORE));
      t.oncomplete = () => resolve(r.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

const pending = new Map<string, { job: Job; timer: ReturnType<typeof setTimeout> }>();
const inflight = new Set<Promise<unknown>>();

const errorListeners = new Set<(err: unknown, key: string) => void>();

/** Subscribe to failed autosaves (quota, DataCloneError, blocked open...). Returns unsubscribe. */
export function onSaveError(cb: (err: unknown, key: string) => void): () => void {
  errorListeners.add(cb);
  return () => void errorListeners.delete(cb);
}

function reportError(err: unknown, key: string): void {
  console.error(`autosave failed for ${key}`, err);
  for (const cb of [...errorListeners]) {
    try {
      cb(err, key);
    } catch {
      /* listener errors must not break saving */
    }
  }
}

/** Keys deleted by the user; late saves for them are ignored until revived. */
const deleted = new Set<string>();
/** Write failures not yet surfaced through flushSaves. */
let failures: unknown[] = [];

function write(job: Job): Promise<void> {
  const p = tx("readwrite", (s) => s.put(job)).then(
    () => undefined,
    (err) => {
      failures.push(err);
      reportError(err, job.key);
      throw err;
    },
  );
  inflight.add(p);
  const done = () => inflight.delete(p);
  p.then(done, done);
  return p;
}

/** Debounced (500 ms per job key, latest wins). */
export function saveJob(job: Job, opts: { revive?: boolean } = {}): void {
  if (opts.revive) deleted.delete(job.key);
  else if (deleted.has(job.key)) return;
  const prev = pending.get(job.key);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => {
    pending.delete(job.key);
    write(job).catch(() => undefined);
  }, DEBOUNCE_MS);
  pending.set(job.key, { job, timer });
}

/** Force all pending debounced writes now and wait for in-flight ones. */
export async function flushSaves(): Promise<void> {
  const jobs = [...pending.values()];
  pending.clear();
  for (const p of jobs) clearTimeout(p.timer);
  for (const p of jobs) void write(p.job).catch(() => undefined); // reported via onSaveError; flush rejects below
  await Promise.allSettled([...inflight]);
  if (failures.length) {
    const [first] = failures;
    failures = [];
    throw first;
  }
}

export async function deleteJob(key: string): Promise<void> {
  deleted.add(key);
  const p = pending.get(key);
  if (p) {
    clearTimeout(p.timer);
    pending.delete(key);
  }
  await Promise.allSettled([...inflight]);
  await tx("readwrite", (s) => s.delete(key));
}

export async function loadJobs(): Promise<Job[]> {
  const jobs = await tx<Job[]>("readonly", (s) => s.getAll());
  return jobs.map((j) => {
    const base = { ...withSettingDefaults(j), needsFile: true };
    // A reload interrupts heavy work: step back so it re-runs.
    if (isHeavy(j.step)) return { ...base, step: stepBefore[j.step], pendingHeavy: j.step, progress: 0 };
    return base;
  });
}
