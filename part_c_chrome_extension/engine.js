/**
 * LangWeave Linguistic Scoring & Replacement Engine (v2 — Fast, Anti-Repetition & True CEFR Bands)
 *
 *   Score = w_ctx * ContextClarity + (1 - w_ctx) * CEFRFit + CacheBoost - PageRepetitionPenalty
 */
(function (root) {
  const { CEFR_LEVELS, BLOCKED_SURFACE_FORMS, LEXICON } = root.LangWeaveDictionary;

  const NAMES = root.LangWeaveNames || {
    FIRST_NAMES: new Set(),
    SURNAMES: new Set(),
    PERSON_TITLES: new Set(),
    FUNCTION_WORDS: new Set()
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    aiReview: true,         // v2: review chosen words in context with Gemini Nano (on-device)
    targetLevel: "B2",      // A1..C2
    density: 0.16,          // Target fraction of words (0.04..0.35)
    contextWeight: 0.55,    // Balance between context clues and strict CEFR level match
    skipMastered: false,
    pausedDomains: []
  };

  const MAX_PER_PAGE_NORMAL = 2; // Prevent repeating "money"/"government" endlessly on one page!
  const MAX_PER_PAGE_CACHED = 5; // Cached practice words appear more often, still bounded

  // Inseparable Hebrew prefixes (checked longest-first ONLY if exact match fails & not blocked)
  const HEBREW_PREFIXES = ["וכש", "שה", "וה", "מה", "לה", "בה", "כש", "ה", "ו", "ב", "ל", "מ", "ש", "כ"];

  // Fast O(1) lookup structures
  const singleWordMap = new Map();
  const multiWordByFirstBase = new Map();

  for (const entry of LEXICON) {
    for (const form of entry.he) {
      const clean = form.trim();
      if (clean.includes(" ")) {
        const parts = clean.split(/\s+/);
        const firstBase = parts[0];
        if (!multiWordByFirstBase.has(firstBase)) {
          multiWordByFirstBase.set(firstBase, []);
        }
        multiWordByFirstBase.get(firstBase).push({ parts, entry });
      } else {
        singleWordMap.set(clean, entry);
      }
    }
  }
  for (const list of multiWordByFirstBase.values()) {
    list.sort((a, b) => b.parts.length - a.parts.length);
  }

  function levelIndex(level) {
    const idx = CEFR_LEVELS.indexOf(level);
    return idx === -1 ? 2 : idx;
  }

  function isHebrewWord(token) {
    return /^[\u0590-\u05FF"״׳'-]{2,}$/.test(token);
  }

  function normalizeHebrewToken(token) {
    return token
      .replace(/[\u0591-\u05C7]/g, "")
      .replace(/^["״׳'-]+|["״׳'-]+$/g, "");
  }

  /**
   * Match a single Hebrew token against the lexicon with homograph protection.
   */
  function matchSingleHebrewToken(clean) {
    if (clean.length < 2) return null;

    // 1. Exact match always wins (unless explicitly blocked)
    if (singleWordMap.has(clean)) {
      return { entry: singleWordMap.get(clean), prefix: "", stem: clean };
    }

    // 2. Homograph protection (e.g., "מספר", "לספר", "החדשות", "חברות")
    if (BLOCKED_SURFACE_FORMS && BLOCKED_SURFACE_FORMS.has(clean)) {
      return null;
    }

    // 3. Prefix stripping (e.g., "הממשלה" -> "ה" + "ממשלה", "בבוקר" -> "ב" + "בוקר")
    for (let i = 0; i < HEBREW_PREFIXES.length; i++) {
      const prefix = HEBREW_PREFIXES[i];
      if (clean.length - prefix.length >= 2 && clean.startsWith(prefix)) {
        const stem = clean.slice(prefix.length);
        if (singleWordMap.has(stem)) {
          return { entry: singleWordMap.get(stem), prefix, stem };
        }
      }
    }
    return null;
  }

  /**
   * Possible stems for multi-word first-token lookup (exact or stripped prefix).
   */
  function possibleFirstStems(clean) {
    const out = [{ prefix: "", stem: clean }];
    for (let i = 0; i < HEBREW_PREFIXES.length; i++) {
      const prefix = HEBREW_PREFIXES[i];
      if (clean.length - prefix.length >= 2 && clean.startsWith(prefix)) {
        out.push({ prefix, stem: clean.slice(prefix.length) });
      }
    }
    return out;
  }

  // Prefixes a personal name can carry ("למאיר", "ומאיר", "שמאיר"...). No "ה" — names don't take it.
  const NAME_PREFIXES = ["וש", "ול", "וב", "ומ", "וכ", "ו", "ל", "ב", "מ", "ש", "כ"];

  function nameVariants(word) {
    const out = [word];
    for (const p of NAME_PREFIXES) {
      if (word.length - p.length >= 2 && word.startsWith(p)) out.push(word.slice(p.length));
    }
    return out;
  }

  function inNameSet(set, word) {
    if (!word) return false;
    return nameVariants(word).some((v) => set.has(v));
  }

  /**
   * v2: Detect words that are probably part of a person's name ("מאיר כהן", "השר כהן", "יוסי מאיר").
   * Returns the suspected word indices (with a reason) and the full name spans found in the text,
   * so the LLM can be told about ALL names in the paragraph, not only the translated words.
   */
  function detectNameSuspects(words) {
    const n = words.length;
    const isFirst = (i) => i >= 0 && i < n && inNameSet(NAMES.FIRST_NAMES, words[i]);
    const isSur = (i) => i >= 0 && i < n && inNameSet(NAMES.SURNAMES, words[i]);
    const isTitle = (i) =>
      i >= 0 && i < n && (NAMES.PERSON_TITLES.has(words[i]) ||
        (words[i].startsWith("ו") && NAMES.PERSON_TITLES.has(words[i].slice(1))));
    const isFunc = (i) => i >= 0 && i < n && NAMES.FUNCTION_WORDS.has(words[i]);
    const isUnknownWord = (i) =>
      i >= 0 && i < n && words[i].length >= 2 && !isFunc(i) && !isTitle(i) &&
      !matchSingleHebrewToken(words[i]);

    const suspects = new Map();   // wordIdx -> reason
    const nameWords = new Set();  // every word that belongs to a detected name span

    for (let i = 0; i < n; i++) {
      const first = isFirst(i);
      const sur = isSur(i);
      if (!first && !sur) continue;

      let reason = null;
      if (first && (isSur(i + 1) || isFirst(i + 1))) {
        reason = `שם פרטי לפני שם משפחה ("${words[i]} ${words[i + 1]}")`;
        nameWords.add(i + 1);
      } else if (isTitle(i - 1)) {
        reason = `מופיע אחרי תואר ("${words[i - 1]}")`;
      } else if (sur && isFirst(i - 1)) {
        reason = `שם משפחה אחרי שם פרטי ("${words[i - 1]} ${words[i]}")`;
        nameWords.add(i - 1);
      } else if (first && isUnknownWord(i + 1)) {
        reason = `שם פרטי לפני מילה לא מוכרת (אולי שם משפחה: "${words[i + 1]}")`;
        nameWords.add(i + 1);
      }

      if (reason) {
        suspects.set(i, reason);
        nameWords.add(i);
      }
    }

    // Collect contiguous name spans (e.g. "מאיר כהן", "יוסי בן דוד") as hints for the LLM
    const spans = [];
    const sorted = Array.from(nameWords).sort((a, b) => a - b);
    let run = [];
    for (const idx of sorted) {
      if (run.length && idx !== run[run.length - 1] + 1) {
        spans.push(run.map((k) => words[k]).join(" "));
        run = [];
      }
      run.push(idx);
    }
    if (run.length) spans.push(run.map((k) => words[k]).join(" "));

    return { suspects, spans: Array.from(new Set(spans)) };
  }

  /**
   * Guard common Hebrew bound multi-word collocations where replacing 1 word alone
   * breaks the expression (e.g. "קודם לכן" -> NOT "קודם therefore", "בגובה של" -> NOT "ב-height של").
   */
  function isPartOfFixedCollocation(words, idx, singleMatch) {
    const w = words[idx] || "";
    const prev = idx > 0 ? words[idx - 1] : "";
    const next = idx + 1 < words.length ? words[idx + 1] : "";
    const stem = (singleMatch && singleMatch.stem) || w;

    if (w === "לכן" && prev === "קודם") return true;
    if ((w === "כן" || w === "מכן") && ["כמו", "לפני", "אחרי", "לאחר", "פי", "על", "גם"].includes(prev)) return true;
    if ((w === "בגובה" || stem === "גובה") && next === "של") return true;
    if (stem === "מנת" && prev === "על") return true;
    if (w === "על" && (next === "מנת" || next === "ידי" || next === "פי")) return true;
    if (stem === "ידי" && ["על", "בא", "באה", "באו", "באים"].includes(prev)) return true;
    if (w === "לידי" && next === "ביטוי") return true;
    if (stem === "ביטוי" && prev === "לידי") return true;
    if (w === "בסופו" && next === "של") return true;
    if ((w === "מאות" || w === "עשרות") && (next === "אלפי" || next === "אלפים" || next === "מיליוני")) return true;
    if (w === "אלפי" && (prev === "מאות" || prev === "עשרות")) return true;
    if (w === "זאת" && ["עם", "למרות", "בכל"].includes(prev)) return true;
    if (stem === "בית" && ["הלבן", "משפט", "המשפט", "חולים", "החולים", "כנסת", "הכנסת", "קברות", "הספר"].includes(next)) {
      return true;
    }
    return false;
  }

  /**
   * Estimate how easy it is to infer `entry` from surrounding Hebrew context.
   */
  function computeContextClarity(entry, sentenceHebrewWords, candidateWordIdx) {
    const totalWords = sentenceHebrewWords.length;

    let lengthScore = 0.45;
    if (totalWords >= 6 && totalWords <= 30) {
      lengthScore = 0.85;
    } else if (totalWords >= 3 && totalWords < 6) {
      lengthScore = 0.65;
    } else if (totalWords > 30) {
      lengthScore = 0.78;
    }

    const matchedAnchors = [];
    const anchors = entry.anchors || [];
    for (let i = 0; i < totalWords && matchedAnchors.length < 3; i++) {
      if (i === candidateWordIdx) continue;
      const w = sentenceHebrewWords[i];
      for (let a = 0; a < anchors.length; a++) {
        const anchor = anchors[a];
        if (w === anchor || (w.length === anchor.length + 1 && w.endsWith(anchor))) {
          if (!matchedAnchors.includes(anchor)) {
            matchedAnchors.push(anchor);
          }
        }
      }
    }

    let anchorBoost = 0;
    if (matchedAnchors.length === 1) anchorBoost = 0.25;
    else if (matchedAnchors.length >= 2) anchorBoost = 0.38;

    const positionBonus =
      candidateWordIdx > 0 && candidateWordIdx < totalWords - 1 ? 0.07 : 0.0;

    const score = Math.min(1.0, lengthScore * 0.65 + anchorBoost + positionBonus);
    const reason =
      matchedAnchors.length > 0
        ? `הקשר חזק (רמזים במשפט: ${matchedAnchors.join(", ")})`
        : totalWords >= 6
          ? "הקשר תחבירי ברור ממשפט מלא"
          : "הקשר קומפקטי";

    return { score, matchedAnchors, reason };
  }

  /**
   * True CEFR Band Fit:
   * Selecting C2 now focuses on C2 & C1 (with occasional B2), completely filtering out
   * basic A1/A2/B1 words like "money" or "government" unless pinned in user's Cache!
   */
  function computeCefrFit(entryLevel, targetLevel, contextScore, isCachedForPractice) {
    if (isCachedForPractice) return 0.98;

    const wIdx = levelIndex(entryLevel);
    const tIdx = levelIndex(targetLevel);
    const diff = wIdx - tIdx;

    if (diff > 1) return -1;                        // Too advanced (> i+1)
    if (diff === 1) {
      return contextScore >= 0.50 ? 0.74 : -1;      // Krashen (i+1) stretch when context is clear
    }
    if (diff === 0) return 1.00;                    // Exact chosen CEFR level!
    if (diff === -1) return 0.82;                   // Adjacent lower level
    if (diff === -2) return 0.44;                   // Fallback 2 levels below
    return -1;                                      // 3+ levels below: skip! (No A1 spam in C2!)
  }

  /**
   * Dynamic word gap so high density settings (25%-35%) genuinely replace more words,
   * while still keeping at least 1 untouched Hebrew word between replacements.
   */
  function computeEffectiveGap(density) {
    if (density >= 0.22) return 1;
    if (density >= 0.14) return 2;
    if (density >= 0.09) return 3;
    return 4;
  }

  /**
   * Plan non-adjacent replacements for a single text node, updating `pageCounts`
   * (Map<wordId, count>) so the same word isn't repeated 10 times down an article.
   */
  function planTextReplacements(text, settingsInput, wordCacheInput, pageCountsInput) {
    const settings = { ...DEFAULT_SETTINGS, ...(settingsInput || {}) };
    const wordCache = wordCacheInput || {};
    const pageCounts = pageCountsInput || new Map();

    if (!settings.enabled || !text || text.length < 6 || !/[\u0590-\u05FF]/.test(text)) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0 };
    }

    const rawTokens = text.match(/[\u0590-\u05FF"״׳'-]+|[^\u0590-\u05FF]+/g);
    if (!rawTokens) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0 };
    }

    const wordPositions = [];
    const normalizedHebrewWords = [];
    for (let t = 0; t < rawTokens.length; t++) {
      if (isHebrewWord(rawTokens[t])) {
        wordPositions.push(t);
        normalizedHebrewWords.push(normalizeHebrewToken(rawTokens[t]));
      }
    }

    const totalHebWords = wordPositions.length;
    if (totalHebWords < 2) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0 };
    }

    // Fast O(W) candidate scan using Map indexes
    const candidates = [];
    let wIdx = 0;
    while (wIdx < totalHebWords) {
      const firstClean = normalizedHebrewWords[wIdx];
      let matchedMulti = null;

      const firstStems = possibleFirstStems(firstClean);
      for (let s = 0; s < firstStems.length && !matchedMulti; s++) {
        const { prefix, stem } = firstStems[s];
        const phraseCandidates = multiWordByFirstBase.get(stem);
        if (!phraseCandidates) continue;

        for (let m = 0; m < phraseCandidates.length; m++) {
          const mw = phraseCandidates[m];
          const k = mw.parts.length;
          if (wIdx + k > totalHebWords) continue;

          let ok = true;
          for (let p = 1; p < k; p++) {
            if (normalizedHebrewWords[wIdx + p] !== mw.parts[p]) {
              ok = false;
              break;
            }
            const prevRaw = wordPositions[wIdx + p - 1];
            const curRaw = wordPositions[wIdx + p];
            if (curRaw !== prevRaw + 2 || !/^\s+$/.test(rawTokens[prevRaw + 1])) {
              ok = false;
              break;
            }
          }
          if (ok) {
            matchedMulti = {
              entry: mw.entry,
              prefix,
              startWordIdx: wIdx,
              endWordIdx: wIdx + k - 1,
              startRawIdx: wordPositions[wIdx],
              endRawIdx: wordPositions[wIdx + k - 1]
            };
            break;
          }
        }
      }

      if (matchedMulti) {
        candidates.push(matchedMulti);
        wIdx = matchedMulti.endWordIdx + 1;
        continue;
      }

      const single = matchSingleHebrewToken(firstClean);
      if (single && !isPartOfFixedCollocation(normalizedHebrewWords, wIdx, single)) {
        candidates.push({
          entry: single.entry,
          prefix: single.prefix,
          startWordIdx: wIdx,
          endWordIdx: wIdx,
          startRawIdx: wordPositions[wIdx],
          endRawIdx: wordPositions[wIdx]
        });
      }
      wIdx++;
    }

    if (candidates.length === 0) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0 };
    }

    // v2: mark (do NOT drop) candidates that look like parts of a person's name
    const nameInfo = detectNameSuspects(normalizedHebrewWords);
    for (const cand of candidates) {
      for (let k = cand.startWordIdx; k <= cand.endWordIdx; k++) {
        if (nameInfo.suspects.has(k)) {
          cand.nameSuspect = true;
          cand.nameReason = nameInfo.suspects.get(k);
          break;
        }
      }
    }

    // Score candidates with CEFR Band Fit + Context Clarity + Cache Boost - Page Repetition Penalty
    const wCtx = Math.max(0, Math.min(1, Number(settings.contextWeight)));
    const scoredCandidates = [];

    for (let c = 0; c < candidates.length; c++) {
      const cand = candidates[c];
      // Without an LLM to verify, suspected names are skipped so another word can take the slot
      if (cand.nameSuspect && settings.blockNameSuspects) continue;
      const id = cand.entry.id;
      const cacheRecord = wordCache[id] || null;
      const isMastered = Boolean(cacheRecord && cacheRecord.mastered);
      if (isMastered && settings.skipMastered) continue;

      const isCachedForPractice = Boolean(
        cacheRecord && !cacheRecord.mastered && (cacheRecord.pinned || cacheRecord.clicks > 0)
      );

      // Page-level anti-repetition cap!
      const seenOnPage = pageCounts.get(id) || 0;
      const maxAllowedOnPage = isCachedForPractice ? MAX_PER_PAGE_CACHED : MAX_PER_PAGE_NORMAL;
      if (seenOnPage >= maxAllowedOnPage) continue;

      const ctx = computeContextClarity(cand.entry, normalizedHebrewWords, cand.startWordIdx);
      const cefrFit = computeCefrFit(
        cand.entry.level,
        settings.targetLevel,
        ctx.score,
        isCachedForPractice
      );
      if (cefrFit < 0) continue;

      let totalScore = wCtx * ctx.score + (1 - wCtx) * cefrFit;

      // Personal Cache practice boost
      if (isCachedForPractice) {
        const clicks = cacheRecord.clicks || 1;
        totalScore += Math.min(0.65, 0.32 + clicks * 0.08 + (cacheRecord.pinned ? 0.15 : 0));
      } else if (isMastered) {
        totalScore -= 0.25;
      }

      // Page repetition penalty so unvisited vocabulary wins over already-shown words!
      if (seenOnPage > 0 && !isCachedForPractice) {
        totalScore -= 0.28 * seenOnPage;
      } else if (seenOnPage > 0 && isCachedForPractice) {
        totalScore -= 0.10 * seenOnPage;
      }

      const minThreshold = isCachedForPractice ? 0.28 : 0.42;
      if (totalScore >= minThreshold) {
        scoredCandidates.push({
          ...cand,
          totalScore,
          contextScore: ctx.score,
          contextReason: ctx.reason,
          isCachedForPractice
        });
      }
    }

    if (scoredCandidates.length === 0) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0 };
    }

    scoredCandidates.sort((a, b) => b.totalScore - a.totalScore);

    const maxReplacements = Math.max(1, Math.ceil(totalHebWords * settings.density));
    const minGap = computeEffectiveGap(settings.density);

    const chosen = [];
    const usedIdsInBlock = new Set();

    for (let i = 0; i < scoredCandidates.length; i++) {
      if (chosen.length >= maxReplacements) break;
      const cand = scoredCandidates[i];
      if (usedIdsInBlock.has(cand.entry.id)) continue;

      const tooClose = chosen.some(
        (sel) =>
          cand.startWordIdx <= sel.endWordIdx + minGap &&
          cand.endWordIdx + minGap >= sel.startWordIdx
      );
      if (tooClose) continue;

      chosen.push(cand);
      usedIdsInBlock.add(cand.entry.id);
      pageCounts.set(cand.entry.id, (pageCounts.get(cand.entry.id) || 0) + 1);
    }

    if (chosen.length === 0) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0 };
    }

    chosen.sort((a, b) => a.startRawIdx - b.startRawIdx);

    const segments = [];
    let cursor = 0;
    for (let i = 0; i < chosen.length; i++) {
      const sel = chosen[i];
      if (sel.startRawIdx > cursor) {
        segments.push({
          type: "text",
          value: rawTokens.slice(cursor, sel.startRawIdx).join("")
        });
      }

      const originalSlice = rawTokens.slice(sel.startRawIdx, sel.endRawIdx + 1).join("");
      const leadPunctMatch = originalSlice.match(/^["״׳']+/);
      const trailPunctMatch = originalSlice.match(/["״׳']+$/);
      const leadPunct = leadPunctMatch ? leadPunctMatch[0] : "";
      const trailPunct =
        trailPunctMatch && leadPunct.length < originalSlice.length ? trailPunctMatch[0] : "";
      const cleanOriginal = originalSlice.slice(
        leadPunct.length,
        originalSlice.length - trailPunct.length
      );

      if (leadPunct) segments.push({ type: "text", value: leadPunct });
      if (sel.prefix) segments.push({ type: "text", value: `${sel.prefix}-` });

      segments.push({
        type: "word",
        id: sel.entry.id,
        english: sel.entry.en,
        originalHebrew: cleanOriginal,
        baseHebrew: sel.entry.he[0],
        prefix: sel.prefix,
        level: sel.entry.level,
        pos: sel.entry.pos,
        example: sel.entry.example,
        contextScore: Math.round(sel.contextScore * 100),
        totalScore: Math.round(sel.totalScore * 100),
        contextReason: sel.contextReason,
        isCachedForPractice: sel.isCachedForPractice,
        nameSuspect: Boolean(sel.nameSuspect),
        nameReason: sel.nameReason || ""
      });

      if (trailPunct) segments.push({ type: "text", value: trailPunct });
      cursor = sel.endRawIdx + 1;
    }

    if (cursor < rawTokens.length) {
      segments.push({
        type: "text",
        value: rawTokens.slice(cursor).join("")
      });
    }

    return { segments, replacedCount: chosen.length, nameHints: nameInfo.spans };
  }

  function applyPaceCalibration(currentSettings, direction) {
    const next = { ...DEFAULT_SETTINGS, ...(currentSettings || {}) };
    const idx = levelIndex(next.targetLevel);

    if (direction === "faster") {
      if (next.density < 0.22) {
        next.density = Math.min(0.32, +(next.density + 0.05).toFixed(2));
      } else if (idx < CEFR_LEVELS.length - 1) {
        next.targetLevel = CEFR_LEVELS[idx + 1];
        next.density = 0.16;
      } else {
        next.density = Math.min(0.35, +(next.density + 0.04).toFixed(2));
      }
    } else if (direction === "slower") {
      if (next.density > 0.08) {
        next.density = Math.max(0.05, +(next.density - 0.05).toFixed(2));
      } else if (idx > 0) {
        next.targetLevel = CEFR_LEVELS[idx - 1];
        next.density = 0.14;
      } else {
        next.density = 0.04;
      }
    }
    return next;
  }

  root.LangWeaveEngine = {
    DEFAULT_SETTINGS,
    HEBREW_PREFIXES,
    normalizeHebrewToken,
    matchSingleHebrewToken,
    computeContextClarity,
    computeCefrFit,
    detectNameSuspects,
    planTextReplacements,
    applyPaceCalibration
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
