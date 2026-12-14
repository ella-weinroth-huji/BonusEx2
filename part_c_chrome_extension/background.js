/**
 * LangWeave v2.4 — Background service worker:
 *   - Cloud mode (Gemini API key): auto-discovers live Flash-Lite / Flash models from `/v1beta/models`,
 *     avoids deprecated `thinkingBudget: 0` (which triggers HTTP 400 INVALID_ARGUMENT on Gemini 3.x+),
 *     and automatically falls back across generationConfig modes & candidate models on 400/404.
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

Return JSON of the exact form {"results":[{"i":0,"verdict":"keep"}]} with one entry per candidate:
- "keep": "english" is an accurate, natural translation of "hebrew" AS USED in contexts[c].
- "fix": "hebrew" is a regular translatable content word, but a different English word (1-3 words, matching tense/number/meaning in context, lowercase unless proper noun like "Thursday") fits much better. Include "en": "<better english>".
- "reject": "hebrew" is part of a person's name, surname, place, political party/Hasidic court/organization, pronoun/demonstrative (e.g. "האלה" = these, NOT goddess), clitic/preposition form (e.g. "בפיו" = in his mouth, NOT phew), or idiom that breaks when translated alone.

Examples:
- "מאיר כהן": "מאיר" -> {"i":0,"verdict":"reject"}
- "אתמול (חמישי)": "חמישי" -> {"i":1,"verdict":"fix","en":"Thursday"}
- "אפשר היה לראות": "לראות" -> {"i":2,"verdict":"fix","en":"see"}
- "מוכר היטב": "מוכר" -> {"i":3,"verdict":"fix","en":"familiar"}`;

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
let rankedApiModels = [];         // e.g. ["models/gemini-3.5-flash-lite", "models/gemini-2.5-flash"]
let activeApiModel = "";          // winning model that succeeded
let activeConfigMode = "schema";  // "schema" | "json" | "plain"
let modelDiscoveryPromise = null;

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
      rankedApiModels = [];
      activeApiModel = "";
      activeConfigMode = "schema";
      modelDiscoveryPromise = null;
      lastAiError = "";
      itemCache.clear();
    }
  });
}

function extractCleanApiError(status, rawText, modelName = "") {
  let msg = (rawText || "").trim();
  try {
    const parsed = JSON.parse(msg);
    if (parsed && parsed.error && parsed.error.message) {
      msg = parsed.error.message;
    }
  } catch (_) {}
  const prefix = modelName ? `[${modelName.replace(/^models\//, "")}] ` : "";
  return `${prefix}HTTP ${status}: ${msg.slice(0, 120)}`;
}

function scoreGeminiModel(m) {
  if (!m || !m.name) return -1;
  const methods = m.supportedGenerationMethods || [];
  if (!methods.includes("generateContent")) return -1;

  const id = m.name.replace(/^models\//, "").toLowerCase();
  if (!id.startsWith("gemini-")) return -1;

  const banned = [
    "tts", "image", "imagen", "audio", "live", "embedding", "veo",
    "aqa", "robotics", "computer-use", "thinking", "vision",
    "dialog", "native", "speech", "transcribe", "learn"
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

  // Strongly prefer stable GA releases over preview/experimental builds
  if (id.includes("exp")) score -= 260;
  else if (id.includes("preview")) score -= 140;
  if (/-\d{3,}$/.test(id) || /-\d{2}-\d{2,4}$/.test(id)) score -= 5;

  return score;
}

async function resolveGeminiModels(apiKey, forceRefresh = false) {
  if (rankedApiModels.length > 0 && !forceRefresh) return rankedApiModels;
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
    const scored = [];

    for (const m of models) {
      const s = scoreGeminiModel(m);
      if (s > 0) {
        const fullName = m.name.startsWith("models/") ? m.name : `models/${m.name}`;
        scored.push({ name: fullName, score: s });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    let top = scored.slice(0, 5).map((x) => x.name);

    if (top.length === 0) {
      const anyGemini = models.find(
        (m) =>
          m &&
          typeof m.name === "string" &&
          m.name.includes("gemini-") &&
          (m.supportedGenerationMethods || []).includes("generateContent")
      );
      const fallback = (anyGemini && anyGemini.name) || "models/gemini-flash-lite-latest";
      top = [fallback.startsWith("models/") ? fallback : `models/${fallback}`];
    }

    rankedApiModels = top;
    if (!activeApiModel || !top.includes(activeApiModel)) {
      activeApiModel = top[0];
      activeConfigMode = "schema";
    }
    return rankedApiModels;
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
      model: activeApiModel ? activeApiModel.replace(/^models\//, "") : "auto",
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
  return `Return JSON {"results":[{"i":number,"verdict":"keep"|"fix"|"reject","en"?:string}]} for all candidates:\n${JSON.stringify(payload)}`;
}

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

function parseModelJson(raw) {
  const trimmed = (raw || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error("gemini-invalid-json");
  }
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

function buildRequestBody(batch, mode) {
  if (mode === "schema") {
    return {
      systemInstruction: { parts: [{ text: API_SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: buildApiBatchPrompt(batch) }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: GEMINI_API_SCHEMA
      }
    };
  }
  if (mode === "json") {
    return {
      systemInstruction: { parts: [{ text: API_SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: buildApiBatchPrompt(batch) }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json"
      }
    };
  }
  // "plain" — zero optional fields (universal across every generateContent model)
  return {
    contents: [
      {
        role: "user",
        parts: [{ text: `${API_SYSTEM_PROMPT}\n\n${buildApiBatchPrompt(batch)}` }]
      }
    ],
    generationConfig: { temperature: 0.1 }
  };
}

async function callGeminiSingleAttempt(batch, apiKey, modelName, mode) {
  const resp = await fetch(`${GEMINI_API_BASE}/${modelName}:generateContent`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify(buildRequestBody(batch, mode))
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    const err = new Error(extractCleanApiError(resp.status, errText, modelName));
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
  return normalizeResults(batch, parseModelJson(raw), false);
}

/**
 * Tries the winning (model, configMode) first; on HTTP 400 / 404 automatically steps down
 * config modes ("schema" -> "json" -> "plain") and ranked candidate models until one succeeds!
 */
async function reviewWithGeminiApi(batch, apiKey, forceRediscover = false) {
  const candidates = await resolveGeminiModels(apiKey, forceRediscover);
  const orderedModels = activeApiModel && candidates.includes(activeApiModel)
    ? [activeApiModel, ...candidates.filter((m) => m !== activeApiModel)]
    : candidates;

  let lastErr = null;
  for (let mIdx = 0; mIdx < orderedModels.length; mIdx++) {
    const modelName = orderedModels[mIdx];
    const modes =
      mIdx === 0 && activeConfigMode === "json"
        ? ["json", "plain"]
        : mIdx === 0 && activeConfigMode === "plain"
          ? ["plain"]
          : ["schema", "json", "plain"];

    for (const mode of modes) {
      try {
        const results = await callGeminiSingleAttempt(batch, apiKey, modelName, mode);
        activeApiModel = modelName;
        activeConfigMode = mode;
        return results;
      } catch (err) {
        lastErr = err;
        if (err && err.status === 429) {
          await new Promise((r) => setTimeout(r, 1500));
          try {
            const retryRes = await callGeminiSingleAttempt(batch, apiKey, modelName, mode);
            activeApiModel = modelName;
            activeConfigMode = mode;
            return retryRes;
          } catch (retryErr) {
            lastErr = retryErr;
            break; // try next model if this model's quota is exhausted
          }
        }
        if (err && err.status === 400) {
          continue; // step down to simpler configMode ("json" -> "plain"), then next model
        }
        if (err && err.status === 404) {
          break; // model not found -> try next model
        }
        // Auth error (401/403) or network error: fail immediately
        throw err;
      }
    }
  }
  throw lastErr || new Error("gemini-api-failed");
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
    return normalizeResults(batch, parseModelJson(raw), true);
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
    freshResults = await reviewWithGeminiApi(subBatch, apiKey, false);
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
    model: activeApiModel ? activeApiModel.replace(/^models\//, "") : undefined,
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
      activeApiModel = "";
      activeConfigMode = "schema";
      reviewWithGeminiApi(probe, key, true)
        .then((results) => {
          lastAiError = "";
          sendResponse({
            ok: true,
            model: activeApiModel.replace(/^models\//, ""),
            mode: activeConfigMode,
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
