# Trend Scout: design

_2026-12-06_

## Why
A creator wants to post on a trend **before** it peaks. The tool reads what is rising on TikTok search and Google, finds links between several rising topics, and predicts the next trend, with video ideas specific enough to film this week. This is the first version of a planned business that will add trend finding and automatic dead-space cutting for videos. For now it is a free tool to check whether the predictions are any good.

## Goals
- Turn 2–3 minutes of screenshots into a ranked list of predicted trends.
- Every prediction traces back to the signals it came from (no unsupported guesses).
- Keep a history so topics that rise across several scans count for more, and so predictions can later be marked hit or miss.

## Non-goals (this version)
- No automatic TikTok or Google fetching, and no scraping.
- No video editing (dead-space cutting is a later product).
- No accounts, billing or team features.

## Anti-goals (a failure even if it works)
- Generic advice ("AI content is popular").
- Predictions that ignore the data that was put in.
- Ideas too vague to film.

## Approaches considered
1. **Paste or screenshot, AI does the rest** ← chosen. Safe for the account and doesn't break when sites change.
2. Automated TikTok scraping: fragile, against TikTok's terms, puts the account at risk.
3. Google only, automatic: misses the strongest early signal (TikTok search).

Form: **A web page inside Claude (free)** ← chosen, over a standalone app with a server (automatic Google, but needs an API key and hosting). The standalone app is the likely next step if the predictions prove useful.

## How it works
A single published Claude artifact page, "Trend Scout".

**New scan.** The user can upload screenshots or paste text from:
- TikTok Creator Search Insights (any tab: Suggested, Content gap, Popular, and so on)
- Google Trends (Trending now or Explore)
- Optional: their niche and region, used to focus the ideas.

**Step 1: Extract.** Claude reads the images and text into a list of topics: term, source, signal type (search popularity, content gap, % rise, and so on), and category.

**Step 2: Connect and predict.** Claude receives this scan's topics, plus how often each topic appeared in recent past scans, and returns:
- Themes: groups of related topics.
- Cross-signals: topics rising in both sources, or content gaps that match a Google rise.
- 3–5 **predicted trends**, each combining 2 or more signals: name, the signals it came from, why they connect, confidence, stage (early/rising/peaking), expected window, and 2–3 video ideas, each with a hook, a format and caption search keywords.

**History.** Each scan (its topics and predictions) is saved per user. A topic that shows up in several scans gets a "momentum" tag. Past predictions can be marked hit or miss, which shows the accuracy over time. Export to JSON, so the data moves to the future app.

**Screens:** New scan · Results · History.

## Left to the builder
Visual style, the exact prompt wording, and how many past scans count toward momentum (default: the last 10).
