/**
 * LangWeave v2.2 — Background service worker: fast batched in-context review
 * with Gemini API (gemini-2.5-flash-lite) or on-device Gemini Nano (LanguageModel).
 */
const GEMINI_API_MODEL = "gemini-2.5-flash-lite";
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_API_MODEL}:generateContent`;

const MODEL_OPTIONS = {
  expectedInputs: [{ type: "text", languages: ["en"] }],
  expectedOutputs: [{ type: "text", languages: ["en"] }]
};

// Pure ASCII/English system prompt for Chrome's built-in Gemini Nano:
// avoids non-English characters in `initialPrompts` that can trigger Chrome's NotSupportedError guardrail.
const NANO_SYSTEM_PROMPT = `You review candidate word translations for a browser extension that teaches English to Hebrew readers.
Each candidate has index "i", context index "c" (referring to contexts[c]), "hebrew", "english", and "possible_name".
Return JSON {"results":[{"i":number,"verdict":"keep"|"fix"|"reject","en"?:string}]} for every candidate:
- "keep": "english" accurately translates "hebrew" in contexts[c].
- "fix": "hebrew" is a regular translatable word, but another English word/phrase (1-3 words) fits contexts[c] better; put it in "en".
- "reject": "hebrew" is part of a person's name, place, organization, brand, pronoun/demonstrative, broken prefix split, or idiom.`;

// Rich system prompt for cloud Gemini 2.5 Flash-Lite (strong native Hebrew understanding).
const API_SYSTEM_PROMPT = `You review candidate word translations for a browser extension that replaces selected Hebrew words with English inside Hebrew articles.
Each candidate has index "i", context index "c" (referring to contexts[c]), "hebrew", "english", and "possible_name".

Return one verdict per candidate:
- "keep": "english" is an accurate, natural translation of "hebrew" AS USED in contexts[c].
- "fix": "hebrew" is a regular translatable content word, but a different English word (1-3 words, matching tense/number/meaning in context, lowercase unless proper noun like "Thursday") fits much better. Put it in "en".
- "reject": "hebrew" is part of a person's name, surname, place, political party/Hasidic court/organization, pronoun/demonstrative (e.g. "האלה" = these, NOT goddess), clitic/preposition form (e.g. "בפיו" = in his mouth, NOT phew), or idiom that breaks when translated alone.

Examples:
- "מאיר כהן": "מאיר" -> reject (person's name, not "illuminating").
- "אתמול (חמישי)": "חמישי" -> fix, en: "Thursday" (not "fifth").
- "אפשר היה לראות": "לראות" -> fix, en: "see" (not "visibility").
- "מוכר היטב": "מוכר" -> fix, en: "familiar" (not "selling").`;

// Chrome Prompt API (`responseConstraint`) uses standard lowercase JSON Schema.
const NANO_RESPONSE_SCHEMA = {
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

// Gemini REST API v1beta (`generationConfig.responseSchema`) uses uppercase OpenAPI Schema types.
const GEMINI_API_SCHEMA = {
  type: "OBJECT",
  properties: {
    results: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          i: { type: "INTEGER" },
          verdict: { type: "STRING", enum: ["keep", "fix", "reject"] },
          en: { type: "STRING" }
        },
        required: ["i", "verdict"]
      }
    }
  },
  required: ["results"]
};

const RESULT_CACHE_LIMIT = 2000;
const itemCache = new Map(); // `${provider}|${ctx}|${he}|${en}` -> { verdict, en }

let cachedApiKey = null;
let baseSessionPromise = null;
let nanoQueue = Promise.resolve();
let lastAiError = "";
let reviewedWordsCount = 0;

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
      lastAiError = "";
      itemCache.clear();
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
    return {
      availability: "available",
      provider: "gemini-api",
      model: GEMINI_API_MODEL,
      lastError: lastAiError,
      reviewedWordsCount
    };
  }
  const availability = await getNanoAvailability();
  return {
    availability,
    provider: "gemini-nano",
    lastError: lastAiError,
    reviewedWordsCount
  };
}

async function getBaseNanoSession() {
  if (!baseSessionPromise) {
    baseSessionPromise = self.LanguageModel.create({
      ...MODEL_OPTIONS,
      temperature: 0.2,
      topK: 3,
      initialPrompts: [{ role: "system", content: NANO_SYSTEM_PROMPT }]
    }).catch((err) => {
      baseSessionPromise = null;
      throw err;
    });
  }
  return baseSessionPromise;
}

function cacheGet(key) {
  if (!itemCache.has(key)) return null;
  const val = itemCache.get(key);
  itemCache.delete(key);
  itemCache.set(key, val);
  return val;
}

function cacheSet(key, val) {
  itemCache.set(key, val);
  while (itemCache.size > RESULT_CACHE_LIMIT) {
    itemCache.delete(itemCache.keys().next().value);
  }
}

/** Convert legacy single-context `{ context, items }` or batched `{ contexts, items }` into uniform batch shape. */
function toBatchRequest(req) {
  if (Array.isArray(req.contexts)) return req;
  return {
    contexts: [req.context || ""],
    nameHints: req.nameHints || [],
    items: (req.items || []).map((it) => ({ ...it, c: 0 }))
  };
}

function buildBatchUserPrompt(batch) {
  const payload = {
    contexts: batch.contexts,
    name_hints: batch.nameHints || [],
    candidates: batch.items.map((it) => ({
      i: it.i,
      c: it.c || 0,
      hebrew: it.he,
      english: it.en,
      possible_name: Boolean(it.possibleName)
    }))
  };
  return `Review all candidates in JSON:\n${JSON.stringify(payload)}`;
}

function normalizeResults(request, parsed, fallbackKeepRegular = false) {
  const items = (request && request.items) || [];
  const byIdx = new Map();
  for (const r of (parsed && parsed.results) || []) {
    if (typeof r.i !== "number") continue;
    let verdict = r.verdict;
    let en = typeof r.en === "string" ? r.en.trim() : "";
    if (verdict === "fix" && (!en || !/^[A-Za-z][A-Za-z '\-]{0,40}$/.test(en))) {
      verdict = fallbackKeepRegular ? "keep" : "reject";
      en = "";
    }
    if (!["keep", "fix", "reject"].includes(verdict)) continue;
    byIdx.set(r.i, { i: r.i, verdict, en: verdict === "fix" ? en : undefined });
  }
  return items.map((it) => {
    if (byIdx.has(it.i)) return byIdx.get(it.i);
    const defaultVerdict = fallbackKeepRegular && !it.possibleName ? "keep" : "reject";
    return { i: it.i, verdict: defaultVerdict };
  });
}

async function callGeminiApiOnce(batch, apiKey) {
  const body = {
    systemInstruction: { parts: [{ text: API_SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: buildBatchUserPrompt(batch) }] }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: GEMINI_API_SCHEMA,
      thinkingConfig: { thinkingBudget: 0 }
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
    const err = new Error(`HTTP ${resp.status}: ${errText.slice(0, 140)}`);
    err.status = resp.status;
    throw err;
  }

  const data = await resp.json();
  const parts =
    (data &&
      data.candidates &&
      data.candidates[0] &&
      data.candidates[0].content &&
      data.candidates[0].content.parts) ||
    [];
  const textPart = parts.find((p) => typeof p.text === "string" && !p.thought) || parts[0];
  const raw = textPart && textPart.text;

  if (!raw) throw new Error("gemini-api-empty");
  return normalizeResults(batch, JSON.parse(raw), false);
}

async function reviewWithGeminiApi(batch, apiKey) {
  try {
    return await callGeminiApiOnce(batch, apiKey);
  } catch (err) {
    if (err && err.status === 429) {
      await new Promise((r) => setTimeout(r, 1500));
      return await callGeminiApiOnce(batch, apiKey);
    }
    throw err;
  }
}

async function reviewWithNano(batch) {
  const base = await getBaseNanoSession();
  const session = await base.clone();
  try {
    const raw = await session.prompt(buildBatchUserPrompt(batch), {
      responseConstraint: NANO_RESPONSE_SCHEMA
    });
    return normalizeResults(batch, JSON.parse(raw), true);
  } finally {
    session.destroy();
  }
}

function enqueueNano(task) {
  const run = nanoQueue.then(task, task);
  nanoQueue = run.catch(() => {});
  return run;
}

async function reviewBatch(rawRequest) {
  const batch = toBatchRequest(rawRequest);
  const apiKey = await getApiKey();
  const provider = apiKey ? "gemini-api" : "gemini-nano";

  const finalByIdx = new Map();
  const uncachedItems = [];
  const usedCtxMap = new Map(); // oldCtxIdx -> compactCtxIdx
  const compactContexts = [];

  for (const it of batch.items) {
    const ctxText = batch.contexts[it.c || 0] || "";
    const key = `${provider}|${ctxText}|${it.he}|${it.en}`;
    const hit = cacheGet(key);
    if (hit) {
      finalByIdx.set(it.i, { i: it.i, verdict: hit.verdict, en: hit.en });
    } else {
      let compactC = usedCtxMap.get(it.c || 0);
      if (compactC === undefined) {
        compactC = compactContexts.length;
        usedCtxMap.set(it.c || 0, compactC);
        compactContexts.push(ctxText);
      }
      uncachedItems.push({ ...it, c: compactC, _cacheKey: key });
    }
  }

  if (uncachedItems.length === 0) {
    return {
      ok: true,
      provider,
      cached: true,
      results: batch.items.map((it) => finalByIdx.get(it.i))
    };
  }

  const subBatch = {
    contexts: compactContexts,
    nameHints: batch.nameHints || [],
    items: uncachedItems
  };

  let freshResults;
  if (apiKey) {
    freshResults = await reviewWithGeminiApi(subBatch, apiKey);
  } else {
    freshResults = await enqueueNano(async () => {
      const availability = await getNanoAvailability();
      if (availability !== "available") {
        throw new Error(`model-${availability}`);
      }
      return reviewWithNano(subBatch);
    });
  }

  for (let k = 0; k < uncachedItems.length; k++) {
    const item = uncachedItems[k];
    const res = freshResults[k] || { i: item.i, verdict: "reject" };
    cacheSet(item._cacheKey, { verdict: res.verdict, en: res.en });
    finalByIdx.set(item.i, res);
  }

  lastAiError = "";
  reviewedWordsCount += uncachedItems.length;

  return {
    ok: true,
    provider,
    results: batch.items.map((it) => finalByIdx.get(it.i))
  };
}

if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return false;

    if (msg.type === "lw-ai-status") {
      getStatus().then((status) => sendResponse(status));
      return true;
    }

    if (msg.type === "lw-test-api-key") {
      const key = ((msg.apiKey || "") + "").trim();
      if (!key) {
        sendResponse({ ok: false, error: "empty-key" });
        return false;
      }
      const probe = {
        contexts: ["מאיר כהן הודיע היום על התקציב החדש של הממשלה."],
        nameHints: ["מאיר כהן"],
        items: [
          { i: 0, c: 0, he: "מאיר", en: "illuminating", possibleName: true },
          { i: 1, c: 0, he: "התקציב", en: "budget", possibleName: false }
        ]
      };
      callGeminiApiOnce(probe, key)
        .then((results) => {
          lastAiError = "";
          sendResponse({ ok: true, results });
        })
        .catch((err) => {
          const message = String((err && err.message) || err);
          lastAiError = message;
          sendResponse({ ok: false, error: message });
        });
      return true;
    }

    if (msg.type === "lw-review" || msg.type === "lw-review-batch") {
      reviewBatch(msg.request)
        .then((res) => sendResponse(res))
        .catch((err) => {
          const message = String((err && err.message) || err);
          lastAiError = message;
          sendResponse({ ok: false, error: message });
        });
      return true;
    }

    return false;
  });
}
