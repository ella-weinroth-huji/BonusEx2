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
const NANO_SYSTEM_PROMPT = `You review candidate English word substitutions inside a Hebrew sentence (Diglot Weave).
Each candidate shows "around" (Hebrew words around [hebrew]) and "woven" (how the mixed Hebrew+English text will actually read on screen, including any Hebrew prefix like "b-").
Return {"i","verdict":"keep"|"fix"|"reject","en"?:string}:
- "keep": "woven" reads naturally and "english" accurately translates the standalone content word.
- "fix": standalone content word (noun/verb/adjective/adverb), put a better English content word (1-2 words, no prepositions/articles) in "en".
- "reject": person/place/org name, multi-word Hebrew collocation/idiom that breaks when 1 word is replaced, pronoun/function word, or awkward prefix+[en].`;

// Rich system prompt for cloud Gemini Flash-Lite / Flash — strictly separates `kind="sentence"` vs `kind="word"`.
const API_SYSTEM_PROMPT = `You power a bilingual Hebrew->English reading extension. Each candidate in "candidates" has a "kind" field: EITHER "sentence" OR "word". Follow the rules for that candidate's "kind":

=== MODE A: WHEN candidate.kind === "sentence" (CLAUSE / SENTENCE TRANSLATION) ===
- You MUST ALWAYS return {"i": <i>, "verdict": "fix", "en": "<English translation>"} — NEVER return "reject" for kind="sentence"!
- Even if "hebrew" contains person names, surnames, places, news outlets, quotes, idioms, or only 1-3 words (e.g. "לישראל", "טראמפ ל-N12", "אמר לי הנשיא טראמפ", "השם נתניהו היה שם נרדף לישראל"), translate ALL of "hebrew" into natural, idiomatic English calibrated to CEFR level "level" and transliterate proper names into standard English (e.g. "President Trump", "Gadi Eisenkot", "Benjamin Netanyahu", "Israel", "N12").
- Translate ONLY the exact span in "hebrew" (do NOT repeat surrounding clauses from contexts[c]; use contexts[c] only to resolve meaning, tense, and pronouns).
- Do NOT add a trailing comma or period if "hebrew" does not end with one.

=== MODE B: WHEN candidate.kind === "word" (SINGLE WORD / PHRASE WEAVING INSIDE HEBREW) ===
0. PHRASE EXPANSION (preferred over reject!): Each word candidate also has "prev_word" and "next_word" (the adjacent Hebrew words on screen, or ""). If [hebrew] forms a bound phrase / construct-state compound (סמיכות) / collocation / idiom together with ONE adjacent word, return {"i":<i>,"verdict":"fix","span":"prev" or "next","en":"<English for the WHOLE 2-word phrase, 1-4 words>"}. The adjacent word will be merged into the replacement, so the reader sees ONE clean English phrase.
   - prev_word "קודם" + hebrew "לכן" -> {"verdict":"fix","span":"prev","en":"earlier"}
   - hebrew "בגובה" + next_word "של" -> {"verdict":"fix","span":"next","en":"amounting to"}
   - hebrew "מערכת" + next_word "יחסים" -> {"verdict":"fix","span":"next","en":"relationship"}
   - prev_word "מערכת" + hebrew "יחסים" -> {"verdict":"fix","span":"prev","en":"relationship"}
   Use "reject" only if the phrase needs MORE than one adjacent word, or the result would still be awkward.
1. DIGLOT WEAVE & PREFER "fix" OVER "reject": Judge "around" and "woven". Whenever [hebrew] is a real content word (noun, verb, adjective, adverb) whose dictionary guess "english" had the wrong sense/tense for this sentence (e.g. "אולם" in "אולם העצרת" -> fix to "hall" instead of "however"; "דאגה" -> fix to "concern"; "האחרונים" in "בימים האחרונים" -> fix to "recent"), DO NOT reject — return {"verdict":"fix","en":"<accurate English>"}! Reserve "reject" ONLY for proper names or pure grammatical particles.
2. PREFIX RULE: When "prefix" is non-empty (e.g. "ב" -> shown as "ב-[en]"), that Hebrew prefix stays on screen! "en" must translate ONLY "stem", NEVER include English prepositions/articles ("in", "of", "to", "from", "the"), and if "prefix-[en]" sounds awkward, return "reject".
3. CONTENT VOCABULARY ONLY: Never return "fix" with English function words/prepositions/articles/auxiliaries ("of", "in", "to", "for", "with", "the", "is", "are", "this", "that", "it", "so"). Return "reject" instead.
4. PROPER NAMES (for kind="word" ONLY): Reject standalone person names, surnames, places, parties, or brands (e.g. "מאיר כהן" -> reject "מאיר"; "מגור" -> reject).

Return JSON {"results":[{"i":0,"verdict":"keep"|"fix"|"reject","span"?:"self"|"prev"|"next","en"?:string}]} covering every candidate index "i".`;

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
          span: { type: "string", enum: ["self", "prev", "next"] },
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
          span: { type: "STRING", enum: ["self", "prev", "next"] },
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
const overloadedUntil = new Map(); // modelName -> timestamp ms (60s cooldown after 503/429)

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
    return await Promise.race([
      self.LanguageModel.availability(MODEL_OPTIONS),
      new Promise((resolve) => setTimeout(() => resolve("unavailable"), 800))
    ]);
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
  const hasWordItems = batch.items.some((it) => it.kind !== "sentence");
  const payload = {
    contexts: batch.contexts,
    name_hints: hasWordItems ? batch.nameHints || [] : [],
    candidates: batch.items.map((it) =>
      it.kind === "sentence"
        ? {
            i: it.i,
            c: it.c || 0,
            kind: "sentence",
            level: it.level || "B2",
            hebrew: it.he
          }
        : {
            i: it.i,
            c: it.c || 0,
            kind: "word",
            hebrew: it.he,
            prefix: it.prefix || "",
            stem: it.stem || it.he,
            english: it.en,
            around: it.around || "",
            woven: it.woven || "",
            prev_word: it.prevWord || "",
            next_word: it.nextWord || "",
            possible_name: Boolean(it.possibleName)
          }
    )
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
      prefix: it.prefix || "",
      english: it.en,
      around: it.around || "",
      woven: it.woven || "",
      possible_name: Boolean(it.possibleName)
    }))
  };
  return `JSON only:\n${JSON.stringify(payload)}`;
}

// Never allow bare English function words / prepositions / articles as vocabulary replacements (e.g. "ב-of של").
const ENGLISH_FUNCTION_WORDS = new Set([
  "of", "in", "on", "at", "to", "for", "from", "with", "by", "as", "into", "onto", "upon",
  "the", "a", "an", "is", "am", "are", "was", "were", "be", "been", "being",
  "do", "does", "did", "have", "has", "had", "will", "would", "can", "could", "may", "might",
  "this", "that", "these", "those", "it", "its", "he", "she", "they", "we", "you", "i",
  "me", "him", "her", "them", "us", "my", "his", "our", "their", "your",
  "or", "and", "but", "if", "so", "than", "then", "there", "here", "who", "whom", "whose", "which", "what", "not", "no", "yes"
]);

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
  const itemByIdx = new Map(items.map((it) => [it.i, it]));
  const byIdx = new Map();

  for (const r of (parsed && parsed.results) || []) {
    if (typeof r.i !== "number") continue;
    const item = itemByIdx.get(r.i) || {};
    const prefix = item.prefix || "";
    let verdict = r.verdict;
    let en = typeof r.en === "string" ? r.en.trim() : "";

    if (item.kind === "sentence") {
      if (verdict !== "reject" && en.length >= 2 && en.length <= 900 && /[A-Za-z]/.test(en) && !/[<>]/.test(en)) {
        // Strip trailing comma/period if the Hebrew clause didn't end with one (delimiter is outside <bdi>)
        const heTrim = ((item.he || "") + "").trim();
        if (!/[.!?;:,]$/.test(heTrim)) {
          en = en.replace(/[.,;:]+$/, "").trim();
        }
        byIdx.set(r.i, { i: r.i, verdict: "fix", en });
      } else {
        byIdx.set(r.i, { i: r.i, verdict: "reject" });
      }
      continue;
    }

    if (verdict === "fix") {
      // v3.3: dynamic phrase expansion — merge with ONE adjacent Hebrew word
      const span = r.span === "prev" || r.span === "next" ? r.span : "self";
      const neighbor = span === "prev" ? item.prevWord : span === "next" ? item.nextWord : "";
      if (span !== "self") {
        const okPhrase =
          neighbor &&
          en &&
          /^[A-Za-z][A-Za-z '\-]{0,60}$/.test(en) &&
          en.split(/\s+/).length <= 5 &&
          !ENGLISH_FUNCTION_WORDS.has(en.toLowerCase());
        if (okPhrase) {
          byIdx.set(r.i, { i: r.i, verdict: "fix", span, en });
        } else {
          byIdx.set(r.i, { i: r.i, verdict: "reject" });
        }
        continue;
      }
      // Strip duplicate leading "the " when Hebrew "ה-" prefix is already rendered before the slot
      if (prefix.endsWith("ה") && /^the\s+/i.test(en)) {
        en = en.replace(/^the\s+/i, "").trim();
      }
      // Reject if model translated a preposition prefix ("ב"/"ל"/"מ"/"כ") into an English preposition ("ב-in ...", "ב-of")
      if (prefix && /^(in|at|on|of|to|for|from|by|with|as)\b/i.test(en)) {
        verdict = "reject";
        en = "";
      } else if (!en || !/^[A-Za-z][A-Za-z '\-]{0,40}$/.test(en) || ENGLISH_FUNCTION_WORDS.has(en.toLowerCase())) {
        verdict = "reject";
        en = "";
      }
    } else if (verdict === "keep") {
      const origEn = ((item.en || "") + "").trim().toLowerCase();
      if (ENGLISH_FUNCTION_WORDS.has(origEn)) {
        verdict = "reject";
      }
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
  const now = Date.now();
  const baseOrder =
    activeApiModel && candidates.includes(activeApiModel)
      ? [activeApiModel, ...candidates.filter((m) => m !== activeApiModel)]
      : candidates;
  // Put healthy (non-cooldown) models ahead of recently overloaded 503/429 models
  const healthy = baseOrder.filter((m) => (overloadedUntil.get(m) || 0) <= now);
  const cooling = baseOrder.filter((m) => (overloadedUntil.get(m) || 0) > now);
  const orderedModels = [...healthy, ...cooling];

  let lastErr = null;
  for (let mIdx = 0; mIdx < orderedModels.length; mIdx++) {
    const modelName = orderedModels[mIdx];
    const isCurrentWinner = modelName === activeApiModel;
    const modes =
      isCurrentWinner && activeConfigMode === "json"
        ? ["json", "plain"]
        : isCurrentWinner && activeConfigMode === "plain"
          ? ["plain"]
          : ["schema", "json", "plain"];

    for (const mode of modes) {
      try {
        const results = await callGeminiSingleAttempt(batch, apiKey, modelName, mode);
        overloadedUntil.delete(modelName);
        activeApiModel = modelName;
        activeConfigMode = mode;
        return results;
      } catch (err) {
        lastErr = err;
        const st = err && err.status;
        if (st === 503 || st === 500 || st === 502 || st === 504) {
          // Model overloaded / unavailable right now -> 60s cooldown & immediately fail over to next model!
          overloadedUntil.set(modelName, Date.now() + 60000);
          break;
        }
        if (st === 429) {
          overloadedUntil.set(modelName, Date.now() + 45000);
          // If another model is available, fail over immediately without stalling; otherwise backoff 1.2s
          if (mIdx + 1 < orderedModels.length) {
            break;
          }
          await new Promise((r) => setTimeout(r, 1200));
          try {
            const retryRes = await callGeminiSingleAttempt(batch, apiKey, modelName, mode);
            overloadedUntil.delete(modelName);
            activeApiModel = modelName;
            activeConfigMode = mode;
            return retryRes;
          } catch (retryErr) {
            lastErr = retryErr;
            break;
          }
        }
        if (st === 400) {
          continue; // step down to simpler configMode ("json" -> "plain"), then next model
        }
        if (st === 404) {
          break; // model not found -> try next model
        }
        // Network error or auth error (401/403): stop trying other cloud models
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
    const kind = it.kind || "word";
    const posKey = kind === "sentence" ? it.he : it.around || ctxText;
    const key = `${provider}|${kind}|${it.level || ""}|${posKey}|${it.prefix || ""}|${it.prevWord || ""}|${it.he}|${it.nextWord || ""}|${it.en}`;
    const hit = cacheGet(key);
    if (hit) {
      finalByIdx.set(it.i, { i: it.i, verdict: hit.verdict, span: hit.span, en: hit.en });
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
  let actualProvider = provider;
  let shouldCache = true;

  if (apiKey) {
    try {
      freshResults = await reviewWithGeminiApi(subBatch, apiKey, false);
      lastAiError = "";
    } catch (apiErr) {
      lastAiError = String((apiErr && apiErr.message) || apiErr);
      // Automatic Tier-2 failover: try on-device Gemini Nano if available!
      const nanoAvail = await getNanoAvailability();
      if (nanoAvail === "available") {
        actualProvider = "gemini-nano";
        shouldCache = false; // temporary failover; let cloud retry once recovered
        const wordOnlyItems = uncachedItems.filter((it) => it.kind !== "sentence");
        let nanoWordMap = new Map();
        if (wordOnlyItems.length > 0) {
          try {
            const nanoRes = await enqueueNano(() =>
              reviewWithNano({
                contexts: compactContexts,
                nameHints: batch.nameHints || [],
                items: wordOnlyItems
              })
            );
            nanoWordMap = new Map(nanoRes.map((r) => [r.i, r]));
          } catch (_) {}
        }
        freshResults = uncachedItems.map((it) => {
          if (it.kind === "sentence") {
            return { i: it.i, verdict: "reject", fallbackWeave: true };
          }
          return nanoWordMap.get(it.i) || { i: it.i, verdict: it.possibleName ? "reject" : "keep" };
        });
      } else {
        throw apiErr; // Tier-3 failover in content.js will weave with local dictionary!
      }
    }
  } else {
    freshResults = await enqueueNano(async () => {
      const availability = await getNanoAvailability();
      if (availability !== "available") {
        throw new Error(`model-${availability}`);
      }
      return reviewWithNano(subBatch);
    });
    lastAiError = "";
  }

  for (let k = 0; k < uncachedItems.length; k++) {
    const item = uncachedItems[k];
    const res = freshResults[k] || { i: item.i, verdict: "reject" };
    if (shouldCache) {
      cacheSet(item._cacheKey, { verdict: res.verdict, span: res.span, en: res.en });
    }
    finalByIdx.set(item.i, res);
  }

  reviewedWordsCount += uncachedItems.length;

  return {
    ok: true,
    provider: actualProvider,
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
