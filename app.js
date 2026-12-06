import { normKey, readTopics, momentum, buildExtractPrompt, buildPredictPrompt, validatePredictions, accuracy, parseLooseJSON, STAGES } from "./logic.js";
import { openStore } from "./store.js";

const MAX_IMAGES = 8;
const $ = (s, r = document) => r.querySelector(s);

// Build DOM safely: every value goes in as text, never markup.
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

const state = { files: { tiktok: [], google: [] }, sample: undefined, store: null, scans: [], current: null, busy: false };

// ---------- views ----------
const VIEWS = ["scan", "results", "history"];
function show() {
  const v = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "scan";
  for (const name of VIEWS) $("#v-" + name).hidden = name !== v;
  for (const a of document.querySelectorAll("nav a")) a.toggleAttribute("aria-current", a.dataset.v === v) && a.setAttribute("aria-current", "page");
  if (v === "results") renderResults();
  if (v === "history") renderHistory();
}
window.addEventListener("hashchange", show);

function banner(msg) { $("#banner").textContent = msg || ""; }
function status(msg, err = false) { const s = $("#status"); s.textContent = msg || ""; s.classList.toggle("err", err); }

// ---------- uploads ----------
function totalImages() { return state.files.tiktok.length + state.files.google.length; }
function addFiles(src, list) {
  const imgs = [...list].filter((f) => /^image\/(png|jpeg|webp|gif)$/.test(f.type));
  const room = MAX_IMAGES - totalImages();
  if (imgs.length > room) status(`Up to ${MAX_IMAGES} screenshots per scan — added the first ${Math.max(room, 0)}.`, true);
  state.files[src].push(...imgs.slice(0, Math.max(room, 0)).map((f) => ({ file: f, url: URL.createObjectURL(f) })));
  renderThumbs(src);
}
function renderThumbs(src) {
  const box = $(`.zone[data-src=${src}] .thumbs`);
  box.replaceChildren(...state.files[src].map((f, i) =>
    h("div", { class: "thumb" }, h("img", { src: f.url, alt: `${src} screenshot ${i + 1}` }),
      h("button", { type: "button", "aria-label": "Remove screenshot", onclick: () => { URL.revokeObjectURL(f.url); state.files[src].splice(i, 1); renderThumbs(src); } }, "×"))));
}
for (const zone of document.querySelectorAll(".zone")) {
  const src = zone.dataset.src;
  $("input[type=file]", zone).addEventListener("change", (e) => { addFiles(src, e.target.files); e.target.value = ""; });
  zone.addEventListener("dragover", (e) => { e.preventDefault(); zone.classList.add("over"); });
  zone.addEventListener("dragleave", () => zone.classList.remove("over"));
  zone.addEventListener("drop", (e) => { e.preventDefault(); zone.classList.remove("over"); addFiles(src, e.dataTransfer.files); });
}

// ---------- Claude ----------
function sampleError(e) {
  const code = e?.code;
  if (code === "not_granted") return "Trend Scout needs permission to ask Claude. Allow it when prompted, then try again.";
  if (code === "rate_limited") return "Claude is busy for you right now — try again in a minute.";
  return "Claude couldn't finish this scan" + (e?.message ? `: ${e.message}` : ".") + " Try again.";
}
async function askJSON(prompt, opts) {
  const r = await state.sample(prompt, opts);
  return parseLooseJSON(r?.text);
}

async function runScan() {
  if (state.busy) return;
  if (!state.sample) { status("This page can't reach Claude here. Open it on claude.ai while signed in.", true); return; }
  const texts = ["tiktok", "google"].map((source) => ({ source, text: $("#t-" + source).value }));
  const images = [...state.files.tiktok, ...state.files.google];
  const imageSources = [...state.files.tiktok.map(() => "tiktok"), ...state.files.google.map(() => "google")];
  if (!images.length && !texts.some((t) => t.text.trim())) { status("Add at least one screenshot or some pasted text first.", true); return; }

  state.busy = true; $("#run").disabled = true;
  try {
    if (images.length) {
      const lim = await state.sample.limits?.();
      if (lim && !lim.images) { status("Screenshots can't be read in this view — paste the text instead.", true); return; }
    }
    status("Reading your trend data…");
    const extractOpts = { modelTier: "default" };
    if (images.length) extractOpts.images = images.map((f) => f.file);
    const extractPrompt = buildExtractPrompt({ texts, imageCount: images.length, imageSources });
    let read = readTopics(await askJSON(extractPrompt, extractOpts));
    if (!read.readable) read = readTopics(await askJSON(extractPrompt, extractOpts));
    if (!read.readable) { status("Claude's reading of your screenshots couldn't be understood. Try the scan again.", true); return; }
    const topics = read.topics;
    if (!topics.length) { status("No trend data found in these screenshots or text. Check they show Search Insights or Google Trends terms.", true); return; }

    status(`Found ${topics.length} rising topics. Connecting signals…`);
    const niche = $("#niche").value, region = $("#region").value;
    const mom = momentum(topics, state.scans);
    const prompt = buildPredictPrompt({ topics, momentum: mom, niche, region });
    let result = null;
    for (let attempt = 0; attempt < 2 && !result; attempt++) {
      try { result = validatePredictions(await askJSON(prompt, { modelTier: "complex" }), topics); }
      catch (e) { if (e?.message !== "bad_shape") throw e; }
      if (result && !result.predictions.length) result = null;
    }
    if (!result) { status("Claude's answer didn't come back in a usable shape. Try the scan again.", true); return; }

    const scan = { id: "s" + Date.now().toString(36), createdAt: new Date().toISOString(), niche: niche.trim(), region: region.trim(), topics, momentum: mom, result };
    state.scans.unshift(scan);
    state.current = scan.id;
    try { await state.store.put(scan); } catch { banner("This scan couldn't be saved to your history, but here are the results."); }
    status("");
    clearInputs();
    location.hash = "#results";
    show();
  } catch (e) {
    status(sampleError(e), true);
  } finally {
    state.busy = false; $("#run").disabled = false;
  }
}
function clearInputs() {
  for (const src of ["tiktok", "google"]) { state.files[src].forEach((f) => URL.revokeObjectURL(f.url)); state.files[src] = []; renderThumbs(src); $("#t-" + src).value = ""; }
}
$("#run").addEventListener("click", runScan);

// ---------- results ----------
const fmtDate = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); };

function predictionCard(scan, p) {
  const si = STAGES.indexOf(p.stage);
  const mom = scan.momentum || {};
  return h("article", { class: "card" },
    h("h3", {}, p.name),
    h("div", { class: "meta" },
      h("span", { class: "chip hot" }, p.stage),
      h("span", { class: "chip" }, `${p.confidence} confidence`),
      p.window && h("span", { class: "chip teal" }, p.window)),
    h("div", { class: "track", "aria-hidden": "true" }, STAGES.map((_, i) => h("span", { class: i === si ? "on" : i < si ? "past" : "" }))),
    h("div", { class: "tracklbl", "aria-hidden": "true" }, h("span", {}, "Early"), h("span", { style: "text-align:center" }, "Rising"), h("span", { style: "text-align:right" }, "Peaking")),
    p.why && h("p", { class: "why" }, p.why),
    h("p", { class: "lbl" }, "Built from these signals"),
    h("div", { class: "meta" }, p.signals.map((s) => {
      const n = mom[normKey(s)];
      return h("span", { class: "chip" }, s + (n ? ` · seen ${n}× before` : ""));
    })),
    h("p", { class: "lbl" }, "Videos to film"),
    h("ul", { class: "ideas" }, p.ideas.map((i) => h("li", {},
      h("p", { class: "hook" }, `“${i.hook}”`),
      i.format && h("p", { class: "fmt" }, i.format),
      i.keywords.length > 0 && h("div", { class: "kw" }, i.keywords.map((k) => h("span", {}, "#" + k.replace(/^#+/, "").replace(/\s+/g, ""))))))),
    verdict(scan, p));
}

function verdict(scan, p) {
  const box = h("div", { class: "verdict" }, h("span", { class: "lbl", style: "margin:0" }, "Did it take off?"));
  for (const [val, label] of [["hit", "Hit"], ["miss", "Miss"]]) {
    box.append(h("button", { type: "button", class: "btn ghost sm", "aria-pressed": String(p.outcome === val),
      onclick: async (e) => {
        const next = p.outcome === val ? null : val;
        p.outcome = next;
        for (const b of box.querySelectorAll("button")) b.setAttribute("aria-pressed", String(b === e.currentTarget && next !== null));
        try { await state.store.setOutcome(scan.id, p.id, next); } catch { banner("Couldn't save that — try again."); }
        if (!$("#v-history").hidden) renderHistory();
      } }, label));
  }
  return box;
}

function renderResults() {
  const res = $("#res");
  const scan = state.scans.find((s) => s.id === state.current) || state.scans[0];
  if (!scan) { res.replaceChildren(h("div", { class: "empty" }, "No scans yet. Run one from New scan.")); return; }
  const r = scan.result;
  const g = scan.topics.filter((t) => t.source === "google").length, t = scan.topics.length - g;
  res.replaceChildren(
    h("h2", {}, "Next trends"),
    h("p", { class: "sub", style: "margin:-6px 0 16px" }, `${fmtDate(scan.createdAt)} · ${t} TikTok + ${g} Google topics${scan.niche ? " · " + scan.niche : ""}`),
    h("div", { class: "cards" }, r.predictions.map((p) => predictionCard(scan, p))),
    h("div", { class: "extra" },
      h("div", { class: "card" }, h("h2", {}, "Cross-signals"),
        r.crossSignals.length ? h("ul", {}, r.crossSignals.map((c) => h("li", {}, h("b", {}, c.terms.join(" + ")), c.note ? " — " + c.note : ""))) : h("p", { class: "sub" }, "None this time — add both sources to find overlaps.")),
      h("div", { class: "card" }, h("h2", {}, "Themes"),
        r.themes.length ? h("ul", {}, r.themes.map((th) => h("li", {}, h("b", {}, th.name), th.terms.length ? ": " + th.terms.join(", ") : ""))) : h("p", { class: "sub" }, "No themes returned."))));
}

// ---------- history ----------
function renderHistory() {
  const a = accuracy(state.scans);
  $("#acc").replaceChildren(
    h("div", {}, h("strong", {}, String(state.scans.length)), "scans"),
    h("div", {}, h("strong", {}, a.rate == null ? "–" : Math.round(a.rate * 100) + "%"), `hit rate (${a.hits} hit, ${a.misses} miss)`));
  const list = $("#hist");
  if (!state.scans.length) { list.replaceChildren(h("div", { class: "empty" }, "Your scans will appear here.")); return; }
  list.replaceChildren(...state.scans.map((s) => h("div", { class: "hrow" },
    h("div", {}, h("b", {}, s.result.predictions.map((p) => p.name).slice(0, 3).join(" · ")),
      h("small", {}, `${fmtDate(s.createdAt)} · ${s.topics.length} topics · ${s.result.predictions.length} predictions`)),
    h("button", { type: "button", class: "btn ghost sm", onclick: () => { state.current = s.id; location.hash = "#results"; } }, "Open"))));
}

$("#copy").addEventListener("click", async () => {
  let json = "";
  try { json = await state.store.exportJSON(); } catch { $("#copied").textContent = "Couldn't read your history right now."; return; }
  try { await navigator.clipboard.writeText(json); $("#copied").textContent = "Copied."; return; } catch { /* clipboard blocked: show it instead */ }
  const box = $("#exportbox");
  box.hidden = false; box.value = json; box.focus(); box.select();
  $("#copied").textContent = "Copying is blocked here — the data is selected below. Press Ctrl+C (or ⌘C) to copy it.";
});

// ---------- start ----------
show();
(async () => {
  for (let i = 0; i < 30 && !window.claude?.use; i++) await new Promise((r) => setTimeout(r, 100));
  const use = window.claude?.use ? (n) => window.claude.use(n) : null;
  state.sample = use ? await use("sample").catch(() => null) : null;
  if (!state.sample) banner("Open this page on claude.ai while signed in to run scans.");
  state.store = await openStore(use);
  if (state.store.kind === "local") banner((state.sample ? "" : "Open this page on claude.ai while signed in to run scans. ") + "History is saved in this browser only.");
  const timer = setTimeout(() => banner("Your history is taking a while to load…"), 10000);
  try { state.scans = await state.store.list(); }
  catch { banner("Couldn't load your history right now."); }
  finally { clearTimeout(timer); if ($("#banner").textContent.startsWith("Your history is taking")) banner(""); }
  show();
})();
