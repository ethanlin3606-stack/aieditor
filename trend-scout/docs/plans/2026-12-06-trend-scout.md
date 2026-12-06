# Trend Scout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A free Claude artifact page that turns TikTok Creator Search Insights and Google Trends screenshots or text into ranked trend predictions with filmable video ideas, and keeps a scan history.

**Architecture:** A multi-file artifact: `index.html` (the screens), `app.js` (the UI and the pipeline that calls Claude through the `sample` capability), `logic.js` (pure functions, unit-tested in Node), `store.js` (history in the `db` capability, falling back to localStorage). There are two Claude calls per scan: extract, then predict.

**Tech Stack:** Vanilla ES modules, no build step. `node --test` for logic tests. Artifact capabilities: `sample` (images), `db`, `user`.

**Spec:** `docs/design.md`

## Global Constraints
- Free: no API keys, no servers; Claude only through `sample`.
- 3–5 predictions per scan; each prediction uses ≥2 signals; 2–3 video ideas each, with hook, format, keywords.
- Stage is one of `early | rising | peaking`; confidence is one of `low | medium | high`.
- Momentum window: the last 10 scans.
- Values from Claude are set with `textContent`, never as markup.
- Export: all scans as one JSON file.

## Review Focus
1. Screenshot that is neither Search Insights nor Trends → extract gives 0 topics → show "No trend data found in these images", don't call predict. (Task 1 `validateTopics` test, Task 3 flow)
2. Only one source supplied → still predicts; the cross-source section says no cross-signals. (Task 1 prompt test)
3. Claude returns broken JSON or the wrong shape → one retry, then a readable error; never a blank screen. (Task 1 `validatePredictions` tests)
4. The same topic written differently ("Labubu " vs "labubu") → counts as one for momentum. (Task 1 `normKey` test)
5. `sample` unavailable or consent denied → the page explains it instead of hanging. (Task 3)

---

### Task 1: Pure logic (`logic.js`)

**Files:** Create `logic.js`, `test/logic.test.js`, `package.json` (`{"type":"module","scripts":{"test":"node --test"}}`)

**Interfaces — Produces:**
- `normKey(term: string) -> string`: lowercase, trimmed, inner whitespace collapsed, leading `#` removed.
- `validateTopics(raw: any) -> Topic[]`; `Topic = {term, source:"tiktok"|"google", signal:string, strength:string, category:string}`. Drops entries without a term or with an unknown source; dedupes by `normKey`+source.
- `momentum(topics: Topic[], pastScans: Scan[], window=10) -> Record<key, number>`: the number of the last `window` scans (by `createdAt`) whose topics contain that key.
- `buildExtractPrompt({texts: string[], imageCount: number}) -> string`
- `buildPredictPrompt({topics, momentum, niche, region}) -> string`: includes the topics as JSON, the momentum counts, niche and region, the constraints above, and the anti-goals (no generic advice; every prediction cites its source terms).
- `validatePredictions(raw: any, topics: Topic[]) -> {themes, crossSignals, predictions: Prediction[]}`; throws `Error("bad_shape")` if `predictions` is not an array. `Prediction = {id, name, signals: string[], why, confidence, stage, window, ideas: {hook, format, keywords: string[]}[], outcome: null}`. It drops predictions with <2 signals or <1 idea, keeps ≤3 ideas and ≤5 predictions, and coerces an unknown stage or confidence to `rising` or `medium`.
- `accuracy(scans: Scan[]) -> {hits, misses, rate|null}`
- `Scan = {id, createdAt: ISO, niche, region, topics: Topic[], result}`

- [ ] **Step 1: Write failing tests**: `normKey("  #Labubu  Dolls ")==="labubu dolls"`; `validateTopics([{term:"x",source:"tiktok"},{term:"",source:"google"},{term:"X ",source:"tiktok"},{term:"y",source:"insta"}])` has length 1; momentum counts two of three past scans that contain the key, and ignores scans beyond the window; the predict prompt with only TikTok topics contains `"google": none`; `validatePredictions` drops a 1-signal prediction, trims 4 ideas to 3, trims 7 predictions to 5, coerces stage `"viral"` to `"rising"`, and throws on `{}`; `accuracy` over outcomes hit/hit/miss/null gives rate ≈ 0.667, and gives `null` with no outcomes.
- [ ] **Step 2:** `npm test` → FAIL (module missing)
- [ ] **Step 3:** Implement `logic.js`
- [ ] **Step 4:** `npm test` → all pass
- [ ] **Step 5:** Commit `feat: trend logic`

### Task 2: History store (`store.js`)

**Files:** Create `store.js`

**Interfaces — Consumes:** `Scan`. **Produces:** `openStore() -> Promise<{list(): Promise<Scan[]>, put(scan): Promise<void>, setOutcome(scanId, predId, "hit"|"miss"|null): Promise<void>, exportJSON(): Promise<string>, kind: "db"|"local"}>`

- [ ] **Step 1:** Read `describe_capabilities("db")` and `("user")`; store each scan as one per-user document (collection `scans`).
- [ ] **Step 2:** Implement it, falling back to localStorage key `trendscout.scans` when `claude.use("db")` is null. `list()` sorts newest first.
- [ ] **Step 3:** Commit `feat: scan history store`

(Tested end-to-end in Task 4; db cannot run in Node.)

### Task 3: Page and pipeline (`index.html`, `app.js`)

**Files:** Create `index.html`, `app.js`

**Interfaces — Consumes:** everything from Tasks 1–2.

- [ ] **Step 1:** Read `guide(topic:"pages")` and `guide(topic:"design")`.
- [ ] **Step 2:** `index.html` has three tabs. **New scan:** two drop zones (TikTok Search Insights, Google Trends), each taking images (max 8 total) plus a paste box, and niche and region fields. **Results:** prediction cards (name, stage and confidence chips, window, "built from" signal chips, why, idea list), then themes and cross-signals. **History:** scans list, hit/miss buttons per prediction, accuracy, Export JSON.
- [ ] **Step 3:** `app.js` runs `runScan()`: `sample(buildExtractPrompt, {images, modelTier:"default"})` → `sample.json` parse → `validateTopics`. If 0 topics, show the Review Focus #1 message and stop. Otherwise call `sample(buildPredictPrompt, {modelTier:"complex"})` → `validatePredictions`, retrying once on parse or `bad_shape`, then `store.put` and render. It shows progress ("Reading screenshots…", "Connecting signals…"). If `sample` is null or `not_granted`, it shows an explainer; on `rate_limited` it shows "try again in a minute".
- [ ] **Step 4:** Commit `feat: page and scan pipeline`

### Task 4: Publish and verify

- [ ] **Step 1:** `publish_files` (index.html, app.js, logic.js, store.js), title "Trend Scout", icon "chart".
- [ ] **Step 2:** `declare_capabilities({sample:{images:true}, db:{}, user:{}})`.
- [ ] **Step 3:** Use the artifact-emulator skill to open the page, check for no console errors, check that the three tabs render, and check that the empty-input and no-`sample` paths show their messages.
- [ ] **Step 4:** Commit `chore: publish`; give the user the link.
