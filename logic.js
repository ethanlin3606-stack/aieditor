// Trend Scout — pure logic (no DOM, no network). Unit-tested in Node.

export const STAGES = ["early", "rising", "peaking"];
export const CONFIDENCES = ["low", "medium", "high"];
export const SOURCES = ["tiktok", "google"];
const MAX_PREDICTIONS = 5;
const MAX_IDEAS = 3;

const str = (v) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim());

export function normKey(term) {
  return str(term).toLowerCase().replace(/^#+/, "").replace(/\s+/g, " ").trim();
}

export function validateTopics(raw) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.topics) ? raw.topics : [];
  const seen = new Set();
  const out = [];
  for (const t of list) {
    if (!t || typeof t !== "object") continue;
    const term = str(t.term);
    const source = str(t.source).toLowerCase();
    if (!term || !SOURCES.includes(source)) continue;
    const k = normKey(term) + "|" + source;
    if (!normKey(term) || seen.has(k)) continue;
    seen.add(k);
    out.push({ term, source, signal: str(t.signal), strength: str(t.strength), category: str(t.category) });
  }
  return out;
}

export function momentum(topics, pastScans, window = 10) {
  const recent = [...(pastScans || [])]
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, window);
  const sets = recent.map((s) => new Set((s.topics || []).map((t) => normKey(t.term))));
  const out = {};
  for (const t of topics) {
    const k = normKey(t.term);
    if (k in out) continue;
    out[k] = sets.filter((set) => set.has(k)).length;
  }
  return out;
}

export function buildExtractPrompt({ texts = [], imageCount = 0, imageSources = [] }) {
  const order = imageSources.length
    ? "Image order: " + imageSources.map((src, i) => `image ${i + 1} = ${src}`).join(", ") + "."
    : "";
  const pasted = texts
    .map((t, i) => (t && t.text?.trim() ? `--- Pasted text ${i + 1} (source: ${t.source}) ---\n${t.text.trim()}` : ""))
    .filter(Boolean)
    .join("\n\n");
  return `You are a data extractor for a social-media trend tool.
You are given ${imageCount} screenshot(s) and/or pasted text from:
- TikTok Creator Search Insights (tabs like "Suggested", "Content gap", "Popular", "Trending"; shows search terms with popularity or "content gap" labels), source = "tiktok"
- Google Trends ("Trending now" or "Explore"; shows search terms with search volume and % increase), source = "google"
${order}
Decide the source of each item from what the screenshot shows; the image order says which upload box it came from, but trust what you see if they disagree.

Extract EVERY trend/search term visible. Do not invent terms. Ignore UI chrome, ads, usernames and navigation.
If the images/text contain no trend data at all, return {"topics": []}.

Return ONLY JSON, no prose:
{"topics":[{"term":"exact search term","source":"tiktok"|"google","signal":"what kind of signal, e.g. content gap, popular search, trending now, breakout","strength":"the number or label shown, e.g. 'High', '+500%', '200K+ searches', or ''","category":"short category, e.g. beauty, gaming, food, news, music"}]}
${pasted ? "\n" + pasted : ""}`;
}

export function buildPredictPrompt({ topics, momentum: mom = {}, niche = "", region = "" }) {
  const by = (s) => topics.filter((t) => t.source === s);
  const fmt = (list) => (list.length ? JSON.stringify(list, null, 1) : "none");
  const repeats = Object.entries(mom).filter(([, n]) => n > 0).map(([k, n]) => `${k}: seen in ${n} earlier scan(s)`);
  return `You are a trend forecaster for short-form video creators. Your job: find connections between several currently-rising topics and predict the NEXT trend before it peaks, with video ideas a creator could film this week.

Creator niche: ${str(niche) || "(not given — pick ideas any general creator could film)"}
Region: ${str(region) || "(not given)"}

Rising topics this scan:
"tiktok": ${fmt(by("tiktok"))}
"google": ${fmt(by("google"))}

Momentum (topics that also appeared in earlier scans — repeated appearance = sustained rise, weigh these higher):
${repeats.length ? repeats.join("\n") : "none (first scan or no repeats)"}

Method:
1. Group the topics into themes.
2. Find cross-signals: the same or related topic rising in BOTH sources, or a TikTok "content gap" (demand > supply) that lines up with a Google rise. If one source is "none", say there are no cross-source signals and work within the one source.
3. Predict ${3}-${MAX_PREDICTIONS} next trends. Each MUST combine at least 2 of the input topics (list their exact terms in "signals") into something new — a mash-up, a format applied to a rising subject, a next step of a story. Prefer early-stage opportunities over things already peaking.
4. For each prediction give 2-${MAX_IDEAS} concrete video ideas: an exact opening hook line, a format (e.g. "15s POV skit", "green-screen reaction", "get-ready-with-me"), and 3-6 caption/search keywords taken from or near the input terms.

Hard rules:
- No generic advice ("AI content is popular", "post consistently"). Every prediction must be specific and traceable to its signals.
- Ideas must be filmable by one person with a phone.
- stage is one of: early, rising, peaking. confidence is one of: low, medium, high. window is a short estimate like "next 1-2 weeks".

Return ONLY JSON:
{"themes":[{"name":"","terms":[""]}],
 "crossSignals":[{"terms":[""],"note":""}],
 "predictions":[{"name":"","signals":["exact input term",""],"why":"1-2 sentences connecting the signals","confidence":"medium","stage":"early","window":"","ideas":[{"hook":"","format":"","keywords":[""]}]}]}`;
}

let _n = 0;
const newId = () => "p" + Date.now().toString(36) + (_n++).toString(36) + Math.random().toString(36).slice(2, 6);

export function validatePredictions(raw, topics = []) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.predictions)) throw new Error("bad_shape");
  const arr = (v) => (Array.isArray(v) ? v : []);
  // A signal counts only if it matches an input topic (exact, or one contains the other).
  const keys = (topics || []).map((t) => normKey(t.term)).filter(Boolean);
  const grounded = (sig) => { const k = normKey(sig); return !!k && keys.some((t) => t === k || t.includes(k) || k.includes(t)); };
  const predictions = [];
  for (const p of raw.predictions) {
    if (!p || typeof p !== "object") continue;
    const signals = arr(p.signals).map(str).filter((sig) => sig && (!keys.length || grounded(sig)));
    const ideas = arr(p.ideas)
      .filter((i) => i && typeof i === "object" && (str(i.hook) || str(i.format)))
      .slice(0, MAX_IDEAS)
      .map((i) => ({ hook: str(i.hook), format: str(i.format), keywords: arr(i.keywords).map(str).filter(Boolean) }));
    if (signals.length < 2 || ideas.length < 1 || !str(p.name)) continue;
    const stage = str(p.stage).toLowerCase();
    const confidence = str(p.confidence).toLowerCase();
    predictions.push({
      id: newId(),
      name: str(p.name),
      signals,
      why: str(p.why),
      confidence: CONFIDENCES.includes(confidence) ? confidence : "medium",
      stage: STAGES.includes(stage) ? stage : "rising",
      window: str(p.window),
      ideas,
      outcome: null,
    });
    if (predictions.length >= MAX_PREDICTIONS) break;
  }
  const themes = arr(raw.themes)
    .filter((t) => t && str(t.name))
    .map((t) => ({ name: str(t.name), terms: arr(t.terms).map(str).filter(Boolean) }));
  const crossSignals = arr(raw.crossSignals)
    .filter((c) => c && (str(c.note) || arr(c.terms).length))
    .map((c) => ({ terms: arr(c.terms).map(str).filter(Boolean), note: str(c.note) }));
  return { themes, crossSignals, predictions };
}

export function accuracy(scans) {
  let hits = 0, misses = 0;
  for (const s of scans || []) {
    for (const p of s?.result?.predictions || []) {
      if (p.outcome === "hit") hits++;
      else if (p.outcome === "miss") misses++;
    }
  }
  return { hits, misses, rate: hits + misses ? hits / (hits + misses) : null };
}

export function parseLooseJSON(text) {
  const s = str(text);
  if (!s) return null;
  const tryParse = (x) => { try { return JSON.parse(x); } catch { return undefined; } };
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  for (const cand of [s, fenced?.[1]]) {
    if (cand == null) continue;
    const v = tryParse(cand.trim());
    if (v !== undefined) return v;
  }
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a >= 0 && b > a) {
    const v = tryParse(s.slice(a, b + 1));
    if (v !== undefined) return v;
  }
  return null;
}

export function readTopics(raw) {
  const readable = Array.isArray(raw) || Array.isArray(raw?.topics);
  return { readable, topics: readable ? validateTopics(raw) : [] };
}
