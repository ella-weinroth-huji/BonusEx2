/**
 * LangWeave v2.4 — Background service worker:
 *   - Cloud mode (Gemini API key): auto-discovers live Flash-Lite / Flash models from `/v1beta/models`,
 *     omits deprecated Gemini 2.x thinking-config flags (which trigger HTTP 400 INVALID_ARGUMENT on Gemini 3.x+),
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
- ALWAYS return {"i": <i>, "verdict": "fix", "span": "self", "lvl": "<A1..C2>", "en": "<English translation>"} — NEVER return "reject" for kind="sentence"!
- ADAPT VOCABULARY TO TARGET "level":
  * If level is "A1" or "A2": write in Simple English using basic, everyday words and short clear phrasing (e.g. "asked the people close to him" instead of "showered his associates"; "start the war again" instead of "resume the war"), while keeping names & facts accurate!
  * If level is "B1" or "B2": clear, natural standard English.
  * If level is "C1" or "C2": rich, idiomatic high-register English.
- Set "lvl" to the TRUE CEFR difficulty ("A1".."C2") of the English clause you actually produced (be honest if proper terms/topic make a clause B1/B2 even after simplifying!).
- Translate ONLY the exact span in "hebrew" (use contexts[c] only to resolve meaning/pronouns) and do NOT add trailing comma/period if "hebrew" does not end with one.

=== MODE B: WHEN candidate.kind === "word" (SINGLE WORD / PHRASE WEAVING INSIDE HEBREW) ===
0. CRITICAL TARGET FOCUS — "target_hebrew" IS THE ONLY WORD BEING REPLACED!
   - In "around", ONLY the bracketed word **[target_hebrew]** is replaced on screen (any surrounding words outside [brackets] STAY VISIBLE IN HEBREW unless you explicitly absorb ONE neighbor via "absorb_word")!
   - NEVER translate a neighboring word instead of "target_hebrew"! (BUG examples to NEVER commit:
     * around "התרחש ... [קרע] מר" -> "target_hebrew" is "קרע" ("rift"), NOT "מר" ("bitter")! Returning "bitter" produces "bitter מר"!
     * around "ב-[שבוע] שעבר" -> "target_hebrew" is "שבוע" ("week"), NOT "שעבר" ("past/last")! Either absorb "שעבר" -> {"verdict":"fix","absorb_word":"שעבר","en":"last week"} OR keep "week", NEVER return "past" which produces "ב-past שעבר"!)
   - PHRASE EXPANSION WITH "absorb_word": "neighbors" lists up to two adjacent words {"before", "after"}. ONLY when [target_hebrew] + ONE adjacent word form a 2-word idiom / construct-state (סמיכות) / modifier phrase, set "absorb_word" to that EXACT Hebrew neighbor string and translate BOTH words together:
     * before "להפנות" + target_hebrew "עורף" -> {"verdict":"fix","absorb_word":"להפנות","en":"turn his back"}
     * before "יותר" + target_hebrew "טוב" -> {"verdict":"fix","absorb_word":"יותר","en":"better"}
     * before "אנחת" + target_hebrew "רווחה" -> {"verdict":"fix","absorb_word":"אנחת","en":"sigh of relief"}
     * target_hebrew "שיחת" + after "הברכה" -> {"verdict":"fix","absorb_word":"הברכה","en":"congratulatory call"}
     * target_hebrew "שבוע" (prefix "ב") + after "שעבר" -> {"verdict":"fix","absorb_word":"שעבר","en":"last week"}
     * target_hebrew "מערכת" + after "יחסים" -> {"verdict":"fix","absorb_word":"יחסים","en":"relationship"}
   - NEVER absorb a preposition/conjunction ("לאחר", "לפני", "תחת", "מול", "בקרב") unless your English includes it.
1. STRICT HOMONYM & SENSE CHECK — NEVER RETURN "keep" ON WRONG SENSE/PART-OF-SPEECH!
   - Hebrew unvocalized words are often homographs! Check how [hebrew] actually functions in contexts[c]:
     * "אולם" before a noun ("את אולם העצרת") = "hall" (noun) -> MUST "fix" to "hall", NEVER "keep" "however"!
     * "נמצא" as state ("נמצא בשפל" = "is at a low") -> "reject" (or "fix" to "is"), NEVER "keep" "found"!
     * "לצד" before a person/country ("לצד ביבי") = "alongside", NEVER "keep" "side"!
     * "במהלך" before a noun ("במהלך קמפיין") = "during", NEVER "keep" "ב-move"!
     * "החל" before infinitive ("החל לנאום") = "began" (past verb), NEVER "keep" "starting"!
     * "צורך" after ה- ("הדגשת הצורך") = "need" (noun), NEVER "keep" "necessary" (adjective)!
     * "הודעות" ("לפרסם הודעות") = "statements" / "announcements" (plural!), NEVER singular "message"!
     * "דף" + "חלק" ("דף חלק" = clean slate) -> {"verdict":"fix","absorb_word":"דף","en":"clean slate"}, NEVER "דף part"!
   - Whenever "english" has the wrong sense, wrong part of speech (adj vs noun), or wrong number/tense (singular vs plural, -ing vs past), return "fix" with the exact contextual English word (or "reject" if it's a grammatical particle/copula) and set "lvl" ("A1".."C2")!
2. PREFIX RULE: When "prefix" is non-empty (e.g. "ב" -> shown as "ב-[en]"), that Hebrew prefix stays on screen! "en" must translate ONLY "stem", without English prepositions/articles ("in", "of", "to", "from", "the").
3. CONTENT VOCABULARY ONLY: Never return "fix" with bare English function words ("of", "in", "to", "for", "with", "the", "is", "are", "this", "that", "it", "so").
4. PROPER NAMES (for kind="word" ONLY): Reject standalone person/place/org names (e.g. "מאיר כהן" -> reject "מאיר").

Return JSON {"results":[{"i":0,"verdict":"keep"|"fix"|"reject","absorb_word"?:string,"lvl"?:"A1".."C2","en"?:string}]} covering every candidate index "i".`;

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
          absorb_word: { type: "STRING" },
          span: { type: "STRING" },
          lvl: { type: "STRING" },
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
      if (chrome.storage && chrome.storage.local) {
        chrome.storage.local.remove("lwCachedModels");
      }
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

  // Balance speed & reasoning accuracy:
  //   - Stable GA `gemini-2.5-flash-lite` (~0.35s, non-thinking, sharp instruction following) is #1 if available.
  //   - Stable GA `gemini-2.5-flash` (~0.6s, high accuracy on Hebrew homographs & clauses) beats old 2.0-flash-lite!
  //   - Preview/experimental Gemini 3.x thinking models stay as healthy backups behind GA 2.5 models.
  if (id === "gemini-2.5-flash-lite") score += 260;
  else if (id === "gemini-2.5-flash") score += 420;
  if (id.includes("exp")) score -= 320;
  else if (id.includes("preview")) score -= 180;
  if (/-\d{3,}$/.test(id) || /-\d{2}-\d{2,4}$/.test(id)) score -= 5;

  return score;
}

async function resolveGeminiModels(apiKey, forceRefresh = false) {
  if (rankedApiModels.length > 0 && !forceRefresh) return rankedApiModels;
  if (modelDiscoveryPromise && !forceRefresh) return modelDiscoveryPromise;

  // Fast cold-start recovery: reuse persisted model list (12h TTL) so waking MV3 worker skips GET /models!
  if (!forceRefresh && chrome.storage && chrome.storage.local) {
    const cached = await new Promise((resolve) => {
      chrome.storage.local.get({ lwCachedModels: null }, (d) => resolve(d && d.lwCachedModels));
    });
    if (
      cached &&
      cached.v === 3 &&
      Array.isArray(cached.models) &&
      cached.models.length > 0 &&
      Date.now() - (cached.ts || 0) < 12 * 3600 * 1000
    ) {
      rankedApiModels = cached.models;
      activeApiModel = cached.active || cached.models[0];
      return rankedApiModels;
    }
  }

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
    if (chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({
        lwCachedModels: { v: 3, models: rankedApiModels, active: activeApiModel, ts: Date.now() }
      });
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
    contexts: batch.contexts.map((c) => (c && c.length > 520 ? c.slice(0, 520) : c)),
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
            target_hebrew: it.he,
            prefix: it.prefix || "",
            stem: it.stem || it.he,
            dict_english: it.en,
            around: it.around || "",
            woven: it.woven || "",
            neighbors:
              it.prevWord || it.nextWord
                ? { before: it.prevWord || "", after: it.nextWord || "" }
                : undefined,
            possible_name: Boolean(it.possibleName)
          }
    )
  };
  return `Return JSON {"results":[{"i":number,"verdict":"keep"|"fix"|"reject","absorb_word"?:string,"lvl"?:"A1".."C2","en"?:string}]} for all candidates:\n${JSON.stringify(payload)}`;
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

function salvagePartialResultsJson(raw) {
  // Recover every complete `{"i": ...}` object inside `"results": [...]` even if the response was truncated at maxOutputTokens!
  const resultsStart = raw.indexOf('"results"');
  const scanFrom = resultsStart !== -1 ? resultsStart : 0;
  const salvaged = [];
  let i = raw.indexOf("{", scanFrom);
  while (i !== -1 && salvaged.length < 64) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let j = i; j < raw.length; j++) {
      const ch = raw[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }
    }
    if (end === -1) break;
    const candidate = raw.slice(i, end + 1);
    if (candidate.includes('"i"') && candidate.includes('"verdict"')) {
      try {
        const obj = JSON.parse(candidate);
        if (obj && typeof obj.i === "number" && typeof obj.verdict === "string") {
          salvaged.push(obj);
        }
      } catch (_) {}
    }
    i = raw.indexOf("{", end + 1);
  }
  if (salvaged.length > 0) {
    return { results: salvaged };
  }
  return null;
}

function parseModelJson(raw) {
  const trimmed = (raw || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch (_) {}
    }
    const salvaged = salvagePartialResultsJson(trimmed);
    if (salvaged) return salvaged;
    const err = new Error("gemini-invalid-json");
    err.isMalformedJson = true;
    throw err;
  }
}

const VALID_CEFR = new Set(["A1", "A2", "B1", "B2", "C1", "C2"]);

const COMMON_NEIGHBOR_GLOSSES = new Map([
  ["שעבר", new Set(["past", "last", "previous", "ago"])],
  ["הבא", new Set(["next", "upcoming", "following"])],
  ["הבאה", new Set(["next", "upcoming", "following"])],
  ["הקודם", new Set(["previous", "former", "prior"])],
  ["הקודמת", new Set(["previous", "former", "prior"])],
  ["מר", new Set(["bitter", "mr"])],
  ["מרה", new Set(["bitter"])],
  ["טוב", new Set(["good", "well"])],
  ["טובה", new Set(["good", "well"])],
  ["רע", new Set(["bad", "evil", "poor"])],
  ["גדול", new Set(["big", "large", "great", "major"])],
  ["גדולה", new Set(["big", "large", "great", "major"])],
  ["קטן", new Set(["small", "little", "minor"])],
  ["חדש", new Set(["new"])],
  ["חדשה", new Set(["new"])],
  ["ישן", new Set(["old"])],
  ["נוסף", new Set(["additional", "another", "extra"])],
  ["נוספת", new Set(["additional", "another", "extra"])],
  ["רב", new Set(["many", "much", "great"])],
  ["רבים", new Set(["many", "numerous"])],
  ["רבות", new Set(["many", "numerous"])],
  ["בכיר", new Set(["senior", "top"])],
  ["בכירים", new Set(["senior", "top"])],
  ["האחרון", new Set(["last", "recent", "final"])],
  ["האחרונה", new Set(["last", "recent", "final"])],
  ["האחרונים", new Set(["recent", "last"])]
]);

const HEBREW_PREPOSITION_WORDS = new Map([
  ["לאחר", /^(after|following)\b/i],
  ["אחרי", /^(after|following)\b/i],
  ["לפני", /^(before|prior)\b/i],
  ["תחת", /^under\b/i],
  ["מול", /^(against|versus|facing|opposite|before)\b/i],
  ["בקרב", /^among\b/i],
  ["עבור", /^for\b/i],
  ["למען", /^for\b/i],
  ["לגבי", /^(regarding|about|concerning)\b/i],
  ["בנוגע", /^(regarding|about|concerning)\b/i],
  ["לפי", /^according\b/i],
  ["בגלל", /^(because|due)\b/i],
  ["למרות", /^(despite|although)\b/i]
]);

function normalizeResults(request, parsed, fallbackKeepRegular = false) {
  const items = (request && request.items) || [];
  const itemByIdx = new Map(items.map((it) => [it.i, it]));
  const byIdx = new Map();

  for (const r of (parsed && parsed.results) || []) {
    if (typeof r.i !== "number") continue;
    const item = itemByIdx.get(r.i) || {};
    const prefix = item.prefix || "";
    const lvl = VALID_CEFR.has(r.lvl) ? r.lvl : undefined;
    let verdict = r.verdict;
    let en = typeof r.en === "string" ? r.en.trim() : "";

    if (item.kind === "sentence") {
      if (verdict !== "reject" && en.length >= 2 && en.length <= 900 && /[A-Za-z]/.test(en) && !/[<>]/.test(en)) {
        const heTrim = ((item.he || "") + "").trim();
        if (!/[.!?;:,]$/.test(heTrim)) {
          en = en.replace(/[.,;:]+$/, "").trim();
        }
        byIdx.set(r.i, { i: r.i, verdict: "fix", en, lvl });
      } else {
        byIdx.set(r.i, { i: r.i, verdict: "reject" });
      }
      continue;
    }

    if (verdict === "fix") {
      const absorbWord = typeof r.absorb_word === "string" ? r.absorb_word.trim() : "";
      let span = "self";
      if (absorbWord) {
        if (absorbWord === item.prevWord && absorbWord !== item.nextWord) {
          span = "prev";
        } else if (absorbWord === item.nextWord && absorbWord !== item.prevWord) {
          span = "next";
        } else if (absorbWord === item.prevWord) {
          span = "prev";
        } else {
          // Model tried to absorb a word that is NOT immediately adjacent -> unsafe, reject!
          byIdx.set(r.i, { i: r.i, verdict: "reject" });
          continue;
        }
      } else if (r.span === "prev" || r.span === "next") {
        span = r.span;
      }

      // Deterministic guard 1: "יותר" + English comparative ("better", "faster", "more ...") MUST absorb "יותר"!
      if (
        span === "self" &&
        item.prevWord === "יותר" &&
        /^(better|worse|more\b|less\b|fewer\b|[a-z]{3,}er)$/i.test(en)
      ) {
        span = "prev";
      }

      // Deterministic guard 2: NEVER swallow a standalone Hebrew preposition ("לאחר", "לפני", "תחת", "בקרב"...)
      // unless the English phrase actually translates that preposition ("after ...", "under ...")!
      // If the model slipped and picked `prev` ("לאחר") instead of `next` ("הברכה") on `"לאחר שיחת הברכה"` -> `"congratulatory call"`,
      // block absorbing `"לאחר"` (and if `nextWord` is a content noun/adj like `"הברכה"`, redirect or reject safely)!
      if (span === "prev" && HEBREW_PREPOSITION_WORDS.has(item.prevWord)) {
        const prepRe = HEBREW_PREPOSITION_WORDS.get(item.prevWord);
        if (!prepRe.test(en)) {
          byIdx.set(r.i, { i: r.i, verdict: "reject" });
          continue;
        }
      }

      // Deterministic guard 3a: a 1-word Hebrew token cannot become a 3+ word English idiom ("turn his back")
      // with span="self" (that means the model translated prev_word+hebrew without setting absorb_word)!
      if (span === "self" && !(item.he || "").includes(" ") && en.split(/\s+/).length >= 3) {
        byIdx.set(r.i, { i: r.i, verdict: "reject" });
        continue;
      }

      // Deterministic guard 3b: block neighbor-translation leaks when `span === "self"`!
      // e.g. "[קרע] מר" -> model returned "bitter" (meaning "מר", leaving "bitter מר"!),
      // or "ב-[שבוע] שעבר" -> model returned "past" (meaning "שעבר", leaving "ב-past שעבר"!).
      if (span === "self") {
        const enLow = en.toLowerCase();
        const nextGloss = item.nextWord && item.nextWord !== item.he ? COMMON_NEIGHBOR_GLOSSES.get(item.nextWord) : null;
        const prevGloss = item.prevWord && item.prevWord !== item.he ? COMMON_NEIGHBOR_GLOSSES.get(item.prevWord) : null;
        if ((nextGloss && nextGloss.has(enLow)) || (prevGloss && prevGloss.has(enLow))) {
          byIdx.set(r.i, { i: r.i, verdict: "reject" });
          continue;
        }
      }

      const neighbor = span === "prev" ? item.prevWord : span === "next" ? item.nextWord : "";
      if (span !== "self") {
        const okPhrase =
          neighbor &&
          en &&
          /^[A-Za-z][A-Za-z '\-]{0,60}$/.test(en) &&
          en.split(/\s+/).length <= 5 &&
          !ENGLISH_FUNCTION_WORDS.has(en.toLowerCase());
        if (okPhrase) {
          byIdx.set(r.i, { i: r.i, verdict: "fix", span, en, lvl });
        } else {
          byIdx.set(r.i, { i: r.i, verdict: "reject" });
        }
        continue;
      }
      if (prefix.endsWith("ה") && /^the\s+/i.test(en)) {
        en = en.replace(/^the\s+/i, "").trim();
      }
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
    byIdx.set(r.i, { i: r.i, verdict, en: verdict === "fix" ? en : undefined, lvl });
  }
  return items.map((it) => {
    if (byIdx.has(it.i)) return byIdx.get(it.i);
    if (it.kind === "sentence") {
      return { i: it.i, verdict: "reject", fallbackWeave: true };
    }
    const defaultVerdict = fallbackKeepRegular && !it.possibleName ? "keep" : "reject";
    return { i: it.i, verdict: defaultVerdict, missing: true };
  });
}

function buildRequestBody(batch, mode) {
  // NOTE: Do NOT set a small `maxOutputTokens` (like 512) on Gemini 2.5 / 3.x!
  // On thinking-capable Gemini models, `maxOutputTokens` includes internal `thought` tokens BEFORE the JSON starts —
  // a 512-token cap cuts off during internal thinking, returning ONLY `{ thought: true }` -> `parseModelJson` salvage
  // returns empty / partial -> every missing item defaults to `verdict: "reject"` while `reviewedWordsCount` still increments!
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

  let data;
  try {
    data = await resp.json();
  } catch (jsonErr) {
    const err = new Error(`[${modelName.replace(/^models\//, "")}] truncated-http-json: ${jsonErr.message}`);
    err.isMalformedJson = true;
    throw err;
  }
  const cand = data && data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  // Strictly ignore internal `{ thought: true }` parts — never fall back to `parts[0]` if it's a thought!
  const nonThoughtParts = parts.filter((p) => typeof p.text === "string" && !p.thought);
  const raw = nonThoughtParts.map((p) => p.text).join("").trim();

  if (!raw) {
    const err = new Error("gemini-api-empty");
    err.isMalformedJson = true;
    throw err;
  }
  const parsed = parseModelJson(raw);
  const expectedCount = (batch.items && batch.items.length) || 0;
  const gotSet = new Set(
    ((parsed && parsed.results) || [])
      .map((r) => (r && typeof r.i === "number" ? r.i : -1))
      .filter((idx) => idx >= 0 && idx < expectedCount)
  );
  // If the model returned fewer than 75% of requested items (e.g. truncated or dropped half the batch),
  // treat as malformed so `reviewWithGeminiApi` retries the cleaner mode/backup model instead of faking "keep"!
  if (expectedCount >= 2 && gotSet.size < Math.ceil(expectedCount * 0.75)) {
    const err = new Error("gemini-incomplete-results");
    err.isMalformedJson = true;
    throw err;
  }
  // Never blindly auto-"keep" unverified cloud items (`fallbackKeepRegular = false`)!
  return normalizeResults(batch, parsed, false);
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
        if (st === 400 || (err && err.isMalformedJson) || (err && err.message === "gemini-api-empty")) {
          continue; // step down to simpler configMode ("json" -> "plain"), then fail over to next model!
        }
        if (st === 404) {
          // Model retired or unavailable for this key -> permanently evict from `rankedApiModels` so subsequent batches never waste 404 calls on it!
          rankedApiModels = rankedApiModels.filter((m) => m !== modelName);
          if (activeApiModel === modelName) {
            activeApiModel = rankedApiModels[0] || "";
          }
          if (chrome.storage && chrome.storage.local && rankedApiModels.length > 0) {
            chrome.storage.local.set({
              lwCachedModels: { v: 3, models: rankedApiModels, active: activeApiModel, ts: Date.now() }
            });
          }
          break; // try next model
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
      finalByIdx.set(it.i, { i: it.i, verdict: hit.verdict, span: hit.span, lvl: hit.lvl, en: hit.en });
    } else {
      let compactC = usedCtxMap.get(it.c || 0);
      if (compactC === undefined) {
        compactC = compactContexts.length;
        usedCtxMap.set(it.c || 0, compactC);
        compactContexts.push(ctxText);
      }
      uncachedItems.push({ ...it, i: uncachedItems.length, _origIdx: it.i, c: compactC, _cacheKey: key });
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
    const res = freshResults[k] || { i: item.i, verdict: "reject", missing: true };
    // Never poison the cache with truncated/missing items that the model never actually answered!
    if (shouldCache && !res.missing) {
      cacheSet(item._cacheKey, { verdict: res.verdict, span: res.span, lvl: res.lvl, en: res.en });
    }
    finalByIdx.set(item._origIdx, { ...res, i: item._origIdx });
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
