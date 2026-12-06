import test from "node:test";
import assert from "node:assert/strict";
import { normKey, validateTopics, momentum, buildExtractPrompt, buildPredictPrompt, validatePredictions, accuracy } from "../logic.js";

test("normKey normalizes case, space, hash", () => {
  assert.equal(normKey("  #Labubu  Dolls "), "labubu dolls");
  assert.equal(normKey("Labubu "), normKey("labubu"));
});

test("validateTopics drops bad entries and dedupes", () => {
  const t = validateTopics([{ term: "x", source: "tiktok" }, { term: "", source: "google" }, { term: "X ", source: "tiktok" }, { term: "y", source: "insta" }]);
  assert.equal(t.length, 1);
  assert.deepEqual(validateTopics(null), []);
  assert.deepEqual(validateTopics({ topics: [{ term: "a", source: "google" }] }).map(x => x.term), ["a"]);
});

const scan = (d, terms) => ({ id: d, createdAt: `2026-12-${String(d).padStart(2, "0")}T00:00:00Z`, topics: terms.map(term => ({ term, source: "tiktok" })) });

test("momentum counts recent scans containing key, within window", () => {
  const past = [scan(1, ["Labubu"]), scan(2, ["other"]), scan(3, ["#labubu"])];
  const m = momentum([{ term: "labubu", source: "google" }], past);
  assert.equal(m["labubu"], 2);
  const m2 = momentum([{ term: "labubu", source: "google" }], past, 1);
  assert.equal(m2["labubu"], 1);
  const m3 = momentum([{ term: "labubu", source: "google" }], [scan(3, ["labubu"]), scan(2, ["x"])], 1);
  assert.equal(m3["labubu"], 1);
});

test("predict prompt notes missing source", () => {
  const p = buildPredictPrompt({ topics: [{ term: "a", source: "tiktok" }], momentum: {}, niche: "", region: "" });
  assert.match(p, /"google": none/);
  assert.match(p, /"a"/);
  const ep = buildExtractPrompt({ texts: [{ source: "google", text: "hello trend" }], imageCount: 2, imageSources: ["tiktok", "google"] });
  assert.match(ep, /image 1 = tiktok, image 2 = google/);
  assert.match(ep, /source: google\) ---\nhello trend/);
});

const pred = (n, extra = {}) => ({ name: "P" + n, signals: ["a", "b"], why: "w", confidence: "high", stage: "early", window: "2 weeks", ideas: [{ hook: "h", format: "f", keywords: ["k"] }], ...extra });

test("validatePredictions enforces rules", () => {
  const ideas4 = Array.from({ length: 4 }, () => ({ hook: "h", format: "f", keywords: ["k"] }));
  const r = validatePredictions({ predictions: [pred(1, { signals: ["a"] }), pred(2, { ideas: ideas4, stage: "viral", confidence: "huge" })] }, []);
  assert.equal(r.predictions.length, 1);
  assert.equal(r.predictions[0].ideas.length, 3);
  assert.equal(r.predictions[0].stage, "rising");
  assert.equal(r.predictions[0].confidence, "medium");
  assert.equal(r.predictions[0].outcome, null);
  assert.ok(r.predictions[0].id);
  const r7 = validatePredictions({ predictions: Array.from({ length: 7 }, (_, i) => pred(i)) }, []);
  assert.equal(r7.predictions.length, 5);
  assert.throws(() => validatePredictions({}, []), /bad_shape/);
  assert.throws(() => validatePredictions(null, []), /bad_shape/);
});

test("accuracy", () => {
  const s = (outs) => ({ result: { predictions: outs.map(o => ({ outcome: o })) } });
  const a = accuracy([s(["hit", "hit"]), s(["miss", null])]);
  assert.equal(a.hits, 2); assert.equal(a.misses, 1);
  assert.ok(Math.abs(a.rate - 2 / 3) < 0.01);
  assert.equal(accuracy([s([null])]).rate, null);
  assert.equal(accuracy([{}]).rate, null);
});

import { parseLooseJSON } from "../logic.js";
test("parseLooseJSON handles fences and prose", () => {
  assert.deepEqual(parseLooseJSON('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseLooseJSON('Here you go: {"a":[1,2]} hope it helps'), { a: [1, 2] });
  assert.equal(parseLooseJSON("no json here"), null);
  assert.equal(parseLooseJSON(""), null);
});

import { readTopics } from "../logic.js";
test("validatePredictions drops signals not in the input topics", () => {
  const topics = [{ term: "Labubu", source: "tiktok" }, { term: "matcha latte", source: "google" }];
  const r = validatePredictions({ predictions: [
    pred(1, { signals: ["AI content", "GRWM"] }),
    pred(2, { signals: ["#labubu", "matcha latte", "made up"] }),
    pred(3, { signals: ["labubu dolls", "matcha"] }),
  ] }, topics);
  assert.deepEqual(r.predictions.map((p) => p.name), ["P2", "P3"]);
  assert.deepEqual(r.predictions[0].signals, ["#labubu", "matcha latte"]);
});

test("readTopics tells unreadable replies from empty ones", () => {
  assert.deepEqual(readTopics({ topics: [] }), { readable: true, topics: [] });
  assert.equal(readTopics({ items: [{ term: "a", source: "google" }] }).readable, false);
  assert.equal(readTopics(null).readable, false);
  assert.equal(readTopics([{ term: "a", source: "google" }]).topics.length, 1);
});
