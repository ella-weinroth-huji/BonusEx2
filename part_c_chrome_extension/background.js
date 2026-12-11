/**
 * LangWeave v2.3 — Background service worker:
 *   - Cloud mode (Gemini API key): auto-discovers the fastest live Flash-Lite / Flash model
 *     from `/v1beta/models` (never 404s on retired model IDs!) and batches whole-viewport reviews.
 *   - Local mode (Gemini Nano): lightweight single-sentence prompt for fast on-device review.
 */
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

const MODEL_OPTIONS = {
  expectedInputs: [{ type: "text", languages: ["en"] }],
  expectedOutputs: [{ type: "text", languages: ["en"] }]
};

// Compact pure-ASCII system prompt for on-device Gemini Nano (fast prefill, no language-filter trip).
const NANO_SYSTEM_PROMPT = `You review candidate English translations inside a Hebrew sentence.
For each candidate {"i","hebrew","english","possible_name"} return {"i","verdict":"keep"|"fix"|"reject","en"?:string}:
- "keep": "english" fits "hebrew" in this sentence.
- "fix": regular word, better English (1-3 words) in "en".
- "reject": person/place/org name, pronoun, bad prefix split, or idiom.`;

// Rich system prompt for cloud Gemini Flash-Lite / Flash.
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
const itemCache = new Map();

let cachedApiKey = null;
let resolvedApiModel = "";        // e.g. "models/gemini-3.5-flash-lite"
let modelDiscoveryPromise = null;
const noThinkingModels = new Set();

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

if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.geminiApiKey) {
      cachedApiKey = (changes.geminiApiKey.newValue || "").trim();
      resolvedApiModel = "";
      modelDiscoveryPromise = null;
      lastAiError = "";
      itemCache.clear();
    }
  });
}

function extractCleanApiError(status, rawText) {
  let msg = (rawText || "").trim();
  try {
    const parsed = JSON.parse(msg);
    if (parsed && parsed.error && parsed.error.message) {
      msg = parsed.error.message;
    }
  } catch (_) {}
  return `HTTP ${status}: ${msg.slice(0, 120)}`;
}

function scoreGeminiModel(m) {
  if (!m || !m.name) return -1;
  const methods = m.supportedGenerationMethods || [];
  if (!methods.includes("generateContent")) return -1;

  const id = m.name.replace(/^models\//, "").toLowerCase();
  if (!id.startsWith("gemini-")) return -1;

  const banned = [
    "tts", "image", "imagen", "audio", "live", "embedding", "veo",
    "aqa", "robotics", "computer-use", "thinking-exp", "vision"
  ];
  if (banned.some((b) => id.includes(b))) return -1;

  const isFlashLite = id.includes("flash-lite") || id.includes("flash-8b");
  const isFlash = !isFlashLite && id.includes("flash");
  if (!isFlashLite && !isFlash) return -1;

  let score = isFlashLite ? 1000 : 700;

  const verMatch = id.match(/^gemini-(\d+(?:\.\d+)?)/);
  if (verMatch) {
    score += Math.round(parseFloat(verMatch[1]) * 100);
  } else if (id.includes("latest")) {
    score += 320;
  }

  if (id.includes("exp")) score -= 45;
  else if (id.includes("preview")) score -= 20;
  if (/-\d{3,}$/.test(id) || /-\d{2}-\d{2,4}$/.test(id)) score -= 5;

  return score;
}

async function resolveGeminiModel(apiKey, forceRefresh = false) {
  if (resolvedApiModel && !forceRefresh) return resolvedApiModel;
  if (modelDiscoveryPromise && !forceRefresh) return modelDiscoveryPromise;

  modelDiscoveryPromise = (async () => {
    const resp = await fetch(`${GEMINI_API_BASE}/models?pageSize=100`, {
      method: "GET",
      headers: { "x-goog-api-key": apiKey }
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      const err = new Error(extractCleanApiError(resp.status, errText));
      err.status = resp.status;
      throw err;
    }

    const data = await resp.json();
    const models = (data && data.models) || [];
    let bestName = "";
    let bestScore = -1;

    for (const m of models) {
      const s = scoreGeminiModel(m);
      if (s > bestScore) {
        bestScore = s;
        bestName = m.name;
      }
    }

    if (!bestName) {
      // Fallback to any gemini-* model supporting generateContent
      const anyGemini = models.find(
        (m) =>
          m &&
          typeof m.name === "string" &&
          m.name.includes("gemini-") &&
          (m.supportedGenerationMethods || []).includes("generateContent")
      );
      bestName = (anyGemini && anyGemini.name) || "models/gemini-flash-lite-latest";
    }

    resolvedApiModel = bestName.startsWith("models/") ? bestName : `models/${bestName}`;
    return resolvedApiModel;
  })();

  try {
    return await modelDiscoveryPromise;
  } catch (err) {
    modelDiscoveryPromise = null;
    throw err;
  }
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
      model: resolvedApiModel ? resolvedApiModel.replace(/^models\//, "") : "auto",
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

function toBatchRequest(req) {
  if (Array.isArray(req.contexts)) return req;
  return {
    contexts: [req.context || ""],
    nameHints: req.nameHints || [],
    items: (req.items || []).map((it) => ({ ...it, c: 0 }))
  };
}

function buildApiBatchPrompt(batch) {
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

// Original lightweight single-sentence prompt for Gemini Nano (minimal tokens, fastest local speed)
function buildNanoSinglePrompt(batch) {
  const payload = {
    context: batch.contexts[0] || "",
    name_hints: batch.nameHints || [],
    candidates: batch.items.map((it) => ({
      i: it.i,
      hebrew: it.he,
      english: it.en,
      possible_name: Boolean(it.possibleName)
    }))
  };
  return `JSON only:\n${JSON.stringify(payload)}`;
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

async function callGeminiApiModel(batch, apiKey, modelName, allowThinkingConfig) {
  const generationConfig = {
    temperature: 0.1,
    responseMimeType: "application/json",
    responseSchema: GEMINI_API_SCHEMA
  };
  if (allowThinkingConfig && !noThinkingModels.has(modelName)) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const body = {
    systemInstruction: { parts: [{ text: API_SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: buildApiBatchPrompt(batch) }] }],
    generationConfig
  };

  const resp = await fetch(`${GEMINI_API_BASE}/${modelName}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    // If this model rejects thinkingConfig (e.g. older 2.0 generation), retry once without it
    if (resp.status === 400 && generationConfig.thinkingConfig && /thinking/i.test(errText)) {
      noThinkingModels.add(modelName);
      return callGeminiApiModel(batch, apiKey, modelName, false);
    }
    const err = new Error(extractCleanApiError(resp.status, errText));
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
  let modelName = await resolveGeminiModel(apiKey, false);
  try {
    return await callGeminiApiModel(batch, apiKey, modelName, true);
  } catch (err) {
    if (err && err.status === 404) {
      modelName = await resolveGeminiModel(apiKey, true);
      return await callGeminiApiModel(batch, apiKey, modelName, true);
    }
    if (err && err.status === 429) {
      await new Promise((r) => setTimeout(r, 1500));
      return await callGeminiApiModel(batch, apiKey, modelName, true);
    }
    throw err;
  }
}

async function reviewWithNano(batch) {
  const base = await getBaseNanoSession();
  const session = await base.clone();
  try {
    const prompt =
      batch.contexts.length <= 1 ? buildNanoSinglePrompt(batch) : buildApiBatchPrompt(batch);
    const raw = await session.prompt(prompt, {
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
  const usedCtxMap = new Map();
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
    model: resolvedApiModel ? resolvedApiModel.replace(/^models\//, "") : undefined,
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
      resolveGeminiModel(key, true)
        .then((modelName) =>
          callGeminiApiModel(probe, key, modelName, true).then((results) => ({
            modelName,
            results
          }))
        )
        .then(({ modelName, results }) => {
          lastAiError = "";
          sendResponse({
            ok: true,
            model: modelName.replace(/^models\//, ""),
            results
          });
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
