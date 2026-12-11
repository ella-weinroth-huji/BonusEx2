/**
 * LangWeave v2 — Background service worker: in-context review with Gemini API or Gemini Nano.
 *
 * Priority:
 *   1. If the user configured a Gemini API key -> calls `gemini-2.5-flash-lite` (fast, strong Hebrew, parallel).
 *   2. Otherwise -> falls back to Chrome's built-in on-device `LanguageModel` (Gemini Nano).
 *
 * For each candidate word in its full Hebrew sentence, returns:
 *   keep   — dictionary translation fits this context
 *   fix    — regular word, but another English sense fits better (returns `en`)
 *   reject — name, place, organization, idiom, or wrong prefix split (e.g. "האלה" -> "goddess")
 */
const GEMINI_API_MODEL = "gemini-2.5-flash-lite";
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_API_MODEL}:generateContent`;

const MODEL_OPTIONS = {
  expectedInputs: [{ type: "text", languages: ["en"] }],
  expectedOutputs: [{ type: "text", languages: ["en"] }]
};

const SYSTEM_PROMPT = `You review a browser extension that helps Hebrew speakers learn English.
The extension replaces SOME Hebrew words inside Hebrew text with their English translation.
A simple dictionary chose the candidate words, so it often makes mistakes (wrong sense, wrong prefix split, or translating names).

For every candidate you get the Hebrew context, the Hebrew word and the proposed English.
Return one verdict per candidate:
- "keep": the English is an accurate, natural translation of this Hebrew word AS USED in this exact sentence.
- "fix": the Hebrew word is a regular translatable word, but a different English word fits this context much better. Put the better English (1-3 words, lowercase unless a proper noun like "Thursday") in "en".
- "reject": the Hebrew word is part of a person's name, place, organization, Hasidic group/brand, title, idiom/collocation that breaks if translated alone, a function word/pronoun (e.g. "האלה" = "these", NOT "goddess"), or a broken prefix split (e.g. "בפיו" = "in his mouth", NOT "phew"; "מגור" = "from Gur", NOT "puppy").

Examples of common mistakes to catch:
- "מאיר כהן": "מאיר" is a name -> reject (not "illuminating").
- "השיחות האלה": "האלה" means "these" -> reject (not "goddess").
- "בפיו של": "בפיו" means "in his mouth" -> reject (not "phew").
- "האדמו\"רים מגור": "מגור" is a proper name (Gur) -> reject (not "puppy").
- "אתמול (חמישי)": "חמישי" means "Thursday" -> fix to "Thursday" (not "fifth").
- "אפשר היה לראות": "לראות" means "see" -> fix to "see" (not "visibility").
- "מוכר היטב": "מוכר" means "well-known" / "familiar" -> fix to "familiar" (not "selling").

Candidates marked "possible_name": true were flagged by a heuristic and "name_hints" lists name-like spans in the text. Use them as hints, but always decide from the full context.`;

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

const RESULT_CACHE_LIMIT = 800;
const resultCache = new Map(); // key -> { results, provider } (LRU)

let cachedApiKey = null;
let baseSessionPromise = null;
let nanoQueue = Promise.resolve();

async function getApiKey() {
  if (cachedApiKey !== null) return cachedApiKey;
  if (!chrome.storage || !chrome.storage.local) return "";
  return new Promise((resolve) => {
    chrome.storage.local.get({ geminiApiKey: "" }, (data) => {
      cachedApiKey = (data.geminiApiKey || "").trim();
      resolve(cachedApiKey);
    });
  });
}

if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.geminiApiKey) {
      cachedApiKey = (changes.geminiApiKey.newValue || "").trim();
      resultCache.clear();
    }
  });
}

function hasPromptApi() {
  return typeof self.LanguageModel !== "undefined";
}

async function getNanoAvailability() {
  if (!hasPromptApi()) return "unsupported";
  try {
    return await self.LanguageModel.availability(MODEL_OPTIONS);
  } catch (_) {
    return "unavailable";
  }
}

async function getStatus() {
  const apiKey = await getApiKey();
  if (apiKey) {
    return { availability: "available", provider: "gemini-api", model: GEMINI_API_MODEL };
  }
  const availability = await getNanoAvailability();
  return { availability, provider: "gemini-nano" };
}

async function getBaseNanoSession() {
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
      verdict = "reject"; // malformed fix -> stay safely in Hebrew
      en = "";
    }
    if (!["keep", "fix", "reject"].includes(verdict)) continue;
    byIdx.set(r.i, { i: r.i, verdict, en: verdict === "fix" ? en : undefined });
  }
  // Anything the model omitted: reject safely (stay in Hebrew)
  return request.items.map((it) => byIdx.get(it.i) || { i: it.i, verdict: "reject" });
}

async function reviewWithGeminiApi(request, apiKey) {
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: buildUserPrompt(request) }] }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: RESPONSE_SCHEMA
    }
  };

  const resp = await fetch(GEMINI_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`gemini-api-${resp.status}: ${errText.slice(0, 160)}`);
  }

  const data = await resp.json();
  const raw =
    data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts &&
    data.candidates[0].content.parts[0] &&
    data.candidates[0].content.parts[0].text;

  if (!raw) throw new Error("gemini-api-empty");
  return normalizeResults(request, JSON.parse(raw));
}

async function reviewWithNano(request) {
  const base = await getBaseNanoSession();
  const session = await base.clone();
  try {
    const raw = await session.prompt(buildUserPrompt(request), {
      responseConstraint: RESPONSE_SCHEMA
    });
    return normalizeResults(request, JSON.parse(raw));
  } finally {
    session.destroy();
  }
}

function enqueueNano(task) {
  const run = nanoQueue.then(task, task);
  nanoQueue = run.catch(() => {});
  return run;
}

async function reviewCandidates(request) {
  const apiKey = await getApiKey();
  const provider = apiKey ? "gemini-api" : "gemini-nano";
  const key = JSON.stringify([provider, request.context, request.items.map((it) => [it.he, it.en])]);

  const cached = cacheGet(key);
  if (cached) return { ok: true, results: cached.results, provider: cached.provider, cached: true };

  if (apiKey) {
    const results = await reviewWithGeminiApi(request, apiKey);
    cacheSet(key, { results, provider });
    return { ok: true, results, provider };
  }

  return enqueueNano(async () => {
    const availability = await getNanoAvailability();
    if (availability !== "available") {
      return { ok: false, error: `model-${availability}` };
    }
    const results = await reviewWithNano(request);
    cacheSet(key, { results, provider });
    return { ok: true, results, provider };
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;

  if (msg.type === "lw-ai-status") {
    getStatus().then((status) => sendResponse(status));
    return true;
  }

  if (msg.type === "lw-review") {
    reviewCandidates(msg.request)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  return false;
});
