// Trend Scout — scan history. Private per viewer in the artifact db
// (data/users/<id>/<scanId>), falling back to this browser's localStorage.

const LS_KEY = "trendscout.scans";
const clone = (o) => JSON.parse(JSON.stringify(o));

function localBackend() {
  const read = () => {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || "[]"); } catch { return []; }
  };
  const write = (all) => {
    try { localStorage.setItem(LS_KEY, JSON.stringify(all)); } catch { /* storage unavailable */ }
  };
  return {
    kind: "local",
    async list() { return read().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))); },
    async get(id) { return read().find((s) => s.id === id) || null; },
    async save(scan) { const all = read().filter((s) => s.id !== scan.id); all.push(scan); write(all); },
  };
}

async function dbBackend() {
  const use = window.claude?.use;
  if (!use) return null;
  const [db, user] = await Promise.all([use("db"), use("user")]);
  if (!db || !user) return null;
  const uid = await user.id();
  if (!uid) return null;
  const col = db.collection("data/users/" + uid);
  return {
    kind: "db",
    async list() {
      const snap = await col.orderBy("createdAt", "desc").limit(200).get();
      return snap.docs.filter((d) => d.exists).map((d) => clone(d.data()));
    },
    async get(id) { const d = await col.doc(id).get(); return d.exists ? clone(d.data()) : null; },
    async save(scan) { await col.doc(scan.id).set(clone(scan)); },
  };
}

export async function openStore() {
  let be = null;
  try { be = await dbBackend(); } catch { be = null; }
  if (!be) be = localBackend();
  let writing = Promise.resolve();
  const serial = (fn) => (writing = writing.then(fn, fn));
  return {
    kind: be.kind,
    list: () => be.list(),
    put: (scan) => serial(() => be.save(scan)),
    setOutcome: (scanId, predId, outcome) =>
      serial(async () => {
        const scan = await be.get(scanId);
        if (!scan) return;
        const p = scan.result?.predictions?.find((x) => x.id === predId);
        if (!p || p.outcome === outcome) return;
        p.outcome = outcome;
        await be.save(scan);
      }),
    exportJSON: async () => JSON.stringify({ app: "trend-scout", exportedAt: new Date().toISOString(), scans: await be.list() }, null, 2),
  };
}
