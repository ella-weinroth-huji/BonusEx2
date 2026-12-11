/**
 * LangWeave v2 — Background service worker: in-context review with Gemini Nano.
 *
 * The content script picks candidate words with the fast dictionary engine, then asks
 * this worker to verify them against the FULL sentence. Gemini Nano (Chrome's built-in
 * Prompt API, runs on-device, no key / no server) answers per word:
 *   keep   — the dictionary translation is right in this context
 *   fix    — real word, but another English sense fits this sentence (returns `en`)
 *   reject — part of a name / place / organization / idiom, or not translatable alone
 */
const MODEL_OPTIONS = {
  expectedInputs: [{ type: "text", languages: ["en"] }],
  expectedOutputs: [{ type: "text", languages: ["en"] }]
};

const SYSTEM_PROMPT = `You review a browser extension that helps Hebrew speakers learn English.
The extension replaces SOME Hebrew words inside Hebrew text with their English translation.
A simple dictionary chose the candidate words, so it often makes mistakes.

For every candidate you get the Hebrew context, the Hebrew word and the proposed English.
Return one verdict per candidate:
- "keep": the English is a correct translation of this Hebrew word AS USED in this context.
- "fix": the Hebrew word is a regular word, but a different English word fits this context better. Put the better English (1-3 words, lowercase unless a proper noun) in "en".
- "reject": the Hebrew word is part of a person's name, a place, an organization, a brand, a title of a work, part of an idiom that cannot be translated word by word, or you are not sure.

Hebrew personal names often look like regular words: "מאיר" (Meir, not "illuminating"), "אור" (Or, not "light"),
"שחר", "טל", "ברק", "כהן", "שמש", "גל", "חיים". Candidates marked "possible_name": true were flagged
by a heuristic and "name_hints" lists name-like spans found in the text. Use them as hints, but decide from the context:
reject when the word is used as (part of) a name, keep or fix when it is used as a regular word.`;

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          i: { type: "integer" },
          verdict: { type: "string", enum: ["keep", "fix", "reject"] },
          en: { type: "string" }
        },
        required: ["i", "verdict"]
      }
    }
  },
  required: ["results"]
};

const RESULT_CACHE_LIMIT = 600;
const resultCache = new Map(); // key -> results (LRU via Map insertion order)

let baseSessionPromise = null;
let queue = Promise.resolve();

function hasPromptApi() {
  return typeof self.LanguageModel !== "undefined";
}

async function getAvailability() {
  if (!hasPromptApi()) return "unsupported";
  try {
    return await self.LanguageModel.availability(MODEL_OPTIONS);
  } catch (err) {
    return "unavailable";
  }
}

async function getBaseSession() {
  if (!baseSessionPromise) {
    baseSessionPromise = self.LanguageModel.create({
      ...MODEL_OPTIONS,
      temperature: 0.2,
      topK: 3,
      initialPrompts: [{ role: "system", content: SYSTEM_PROMPT }]
    }).catch((err) => {
      baseSessionPromise = null;
      throw err;
    });
  }
  return baseSessionPromise;
}

function cacheGet(key) {
  if (!resultCache.has(key)) return null;
  const val = resultCache.get(key);
  resultCache.delete(key);
  resultCache.set(key, val);
  return val;
}

function cacheSet(key, val) {
  resultCache.set(key, val);
  while (resultCache.size > RESULT_CACHE_LIMIT) {
    resultCache.delete(resultCache.keys().next().value);
  }
}

function buildUserPrompt(request) {
  const payload = {
    context: request.context,
    name_hints: request.nameHints || [],
    candidates: request.items.map((it) => ({
      i: it.i,
      hebrew: it.he,
      english: it.en,
      possible_name: Boolean(it.possibleName)
    }))
  };
  return `Review these candidates. Answer with JSON only.\n${JSON.stringify(payload)}`;
}

function normalizeResults(request, parsed) {
  const byIdx = new Map();
  for (const r of (parsed && parsed.results) || []) {
    if (typeof r.i !== "number") continue;
    let verdict = r.verdict;
    let en = typeof r.en === "string" ? r.en.trim() : "";
    if (verdict === "fix" && (!en || !/^[A-Za-z][A-Za-z '\-]{0,40}$/.test(en))) {
      verdict = "keep"; // malformed fix -> fall back to dictionary translation
      en = "";
    }
    if (!["keep", "fix", "reject"].includes(verdict)) continue;
    byIdx.set(r.i, { i: r.i, verdict, en: verdict === "fix" ? en : undefined });
  }
  // Anything the model forgot: names are rejected (safe), regular words kept
  return request.items.map(
    (it) => byIdx.get(it.i) || { i: it.i, verdict: it.possibleName ? "reject" : "keep" }
  );
}

async function reviewCandidates(request) {
  const key = JSON.stringify([request.context, request.items.map((it) => [it.he, it.en])]);
  const cached = cacheGet(key);
  if (cached) return { ok: true, results: cached, cached: true };

  const base = await getBaseSession();
  const session = await base.clone(); // fresh context per request, keeps the system prompt
  try {
    const raw = await session.prompt(buildUserPrompt(request), {
      responseConstraint: RESPONSE_SCHEMA
    });
    const results = normalizeResults(request, JSON.parse(raw));
    cacheSet(key, results);
    return { ok: true, results };
  } finally {
    session.destroy();
  }
}

// Gemini Nano runs one prompt at a time; serialize requests from all tabs
function enqueue(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;

  if (msg.type === "lw-ai-status") {
    getAvailability().then((availability) => sendResponse({ availability }));
    return true;
  }

  if (msg.type === "lw-review") {
    enqueue(async () => {
      const availability = await getAvailability();
      if (availability !== "available") {
        return { ok: false, error: `model-${availability}` };
      }
      return reviewCandidates(msg.request);
    })
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  return false;
});
