import { isHeavy, stepBefore, type Job } from "../core/queue";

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

function write(job: Job): Promise<void> {
  const p = tx("readwrite", (s) => s.put(job)).then(() => undefined);
  inflight.add(p);
  const done = () => inflight.delete(p);
  p.then(done, done);
  return p;
}

/** Debounced (500 ms per job key, latest wins). */
export function saveJob(job: Job): void {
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
  for (const p of jobs) write(p.job).catch(() => undefined);
  await Promise.allSettled([...inflight]);
}

export async function deleteJob(key: string): Promise<void> {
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
    const base = { ...j, needsFile: true };
    // A reload interrupts heavy work: step back so it re-runs.
    if (isHeavy(j.step)) return { ...base, step: stepBefore[j.step], pendingHeavy: j.step, progress: 0 };
    return base;
  });
}
