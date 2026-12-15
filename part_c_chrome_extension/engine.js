/**
 * LangWeave Linguistic Scoring, 4-Stage Diglot Morphing (4%–100%) & Adaptive Progression Engine (v3)
 *
 * Research foundations implemented here:
 *   1. Burling (1968) / Christensen et al. (2007) 4-Stage Diglot Weave:
 *      - Stage 1 (4%–18%): High-salience lexical insertion inside intact L1 syntax.
 *      - Stage 2 (19%–45%): Dense lexical + multi-word phrase chunks across cumulative CEFR bands.
 *      - Stage 3 (46%–85%): Alternating full-sentence L2 immersion + woven L1/L2 scaffolding.
 *      - Stage 4 (86%–100%): Full L2 sentence immersion calibrated to target CEFR level.
 *   2. Hu & Nation (2000) 95–98% Lexical Coverage & Lookup Friction monitoring.
 *   3. Pellicer-Sánchez (2016) / Webb (2007) Incidental Acquisition (~8 unclicked exposures).
 *   4. Vygotsky ZPD & Bjork's Desirable Difficulties for self-paced automatic progression.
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
    aiReview: true,
    targetLevel: "B2",        // A1..C2
    density: 0.16,            // 0.04..1.00 (4%..100%)
    contextWeight: 0.55,      // 0.20..0.90 balance: strict CEFR band <-> morphological/phrase certainty
    skipMastered: false,
    pausedDomains: [],
    autoMode: false,          // v3: automatic research-backed progression
    autoStartLevel: "B1",
    autoStartDensity: 0.12
  };

  const DEFAULT_AUTO_STATE = {
    windowExposures: 0,
    windowClicks: 0,
    totalAutoSteps: 0,
    passivelyMastered: 0,
    wordExposures: {},        // wordId -> unclicked exposure count (8+ => passively recognized)
    lastStepAt: 0,
    lastReason: "מוכן להתחלה — המערכת תנטר חשיפות ולחיצות תרגום ותעלה בהדרגה."
  };

  const PASSIVE_MASTERY_EXPOSURES = 8; // Pellicer-Sánchez (2016) eye-tracking threshold
  const MAX_PER_PAGE_NORMAL = 2;       // Base anti-repetition cap (scales up smoothly at high density)
  const MAX_PER_PAGE_CACHED = 5;

  const HEBREW_PREFIXES = ["וכש", "שה", "וה", "מה", "לה", "בה", "כש", "ה", "ו", "ב", "ל", "מ", "ש", "כ"];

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

  function matchSingleHebrewToken(clean) {
    if (clean.length < 2) return null;

    if (singleWordMap.has(clean)) {
      return { entry: singleWordMap.get(clean), prefix: "", stem: clean };
    }

    if (BLOCKED_SURFACE_FORMS && BLOCKED_SURFACE_FORMS.has(clean)) {
      return null;
    }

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

  function detectNameSuspects(words) {
    const n = words.length;
    const isFirst = (i) => i >= 0 && i < n && inNameSet(NAMES.FIRST_NAMES, words[i]);
    const isSur = (i) => i >= 0 && i < n && inNameSet(NAMES.SURNAMES, words[i]);
    const isTitle = (i) =>
      i >= 0 &&
      i < n &&
      (NAMES.PERSON_TITLES.has(words[i]) ||
        (words[i].startsWith("ו") && NAMES.PERSON_TITLES.has(words[i].slice(1))));
    const isFunc = (i) => i >= 0 && i < n && NAMES.FUNCTION_WORDS.has(words[i]);
    const isUnknownWord = (i) =>
      i >= 0 &&
      i < n &&
      words[i].length >= 2 &&
      !isFunc(i) &&
      !isTitle(i) &&
      !matchSingleHebrewToken(words[i]);

    const suspects = new Map();
    const nameWords = new Set();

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
   * Guard remaining bound bigrams when a phrase wasn't matched as a multi-word unit.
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
   * Estimate contextual & morphological unambiguity of `entry` in the sentence.
   * Differentiates multi-word phrases, curated semantic anchors, and stem length so
   * the `contextWeight` slider genuinely shifts word selection!
   */
  function computeContextClarity(entry, sentenceHebrewWords, candidateWordIdx, isMultiWord = false, stemLen = 4) {
    const totalWords = sentenceHebrewWords.length;

    let lengthScore = 0.36;
    if (totalWords >= 8 && totalWords <= 32) {
      lengthScore = 0.68;
    } else if (totalWords >= 4 && totalWords < 8) {
      lengthScore = 0.52;
    } else if (totalWords > 32) {
      lengthScore = 0.62;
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
    if (matchedAnchors.length === 1) anchorBoost = 0.24;
    else if (matchedAnchors.length >= 2) anchorBoost = 0.36;

    // Multi-word chunks and longer unvocalized Hebrew stems have far fewer homograph collisions
    let morphBonus = 0;
    if (isMultiWord) morphBonus = 0.24;
    else if (stemLen >= 6) morphBonus = 0.14;
    else if (stemLen >= 5) morphBonus = 0.09;
    else if (stemLen === 4) morphBonus = 0.03;
    else if (stemLen <= 2) morphBonus = -0.14;
    else morphBonus = -0.05; // 3-letter unvocalized Hebrew roots carry more ambiguity

    const curatedBonus = entry.pos ? 0.08 : 0;
    const positionBonus =
      candidateWordIdx > 0 && candidateWordIdx < totalWords - 1 ? 0.06 : 0.0;

    const score = Math.max(
      0.12,
      Math.min(1.0, lengthScore * 0.62 + anchorBoost + morphBonus + curatedBonus + positionBonus)
    );
    const reason =
      matchedAnchors.length > 0
        ? `הקשר חזק (רמזים במשפט: ${matchedAnchors.join(", ")})`
        : isMultiWord
          ? "ביטוי שלם וברור בהקשר"
          : totalWords >= 6
            ? "הקשר תחבירי ברור ממשפט מלא"
            : "הקשר קומפקטי";

    return { score, matchedAnchors, reason };
  }

  /**
   * CEFR Band Fit with cumulative unlocking at higher densities:
   * - At <= 22% density: focuses tightly on [target-2 .. target+1] (no A1 spam at C1/C2).
   * - Above 22% density: cumulatively unlocks easier already-known bands so high-density
   *   Diglot text weaves everyday vocabulary alongside target-level vocabulary!
   */
  function computeCefrFit(entryLevel, targetLevel, contextScore, isCachedForPractice, density = 0.16) {
    const wIdx = levelIndex(entryLevel);
    const tIdx = levelIndex(targetLevel);
    const diff = wIdx - tIdx;

    if (isCachedForPractice) {
      // Don't inject C1/C2 clicked words when user explicitly switched down to A1/A2!
      return diff > 2 ? -1 : 0.98;
    }

    if (diff > 1) {
      return density >= 0.25 && diff === 2 && contextScore >= 0.50 ? 0.52 : -1;
    }
    if (diff === 1) {
      return contextScore >= 0.40 ? 0.80 : -1;      // Krashen (i+1) stretch
    }
    if (diff === 0) return 1.00;                    // Exact chosen CEFR level (strictly dominates!)
    if (diff === -1) return 0.86;                   // Adjacent lower level
    if (diff === -2) return 0.56;                   // 2 levels below

    // 3+ levels below (e.g. A1 words when user chose B2/C1/C2): kept strictly below target-band
    // scores (0.24..0.40) so they ONLY fill leftover slots after all B1/B2/C1 words are chosen!
    if (density > 0.18) {
      const unlock = Math.min(1, (density - 0.18) / 0.30);
      return 0.24 + 0.16 * unlock;
    }
    return -1;
  }

  function computeEffectiveGap(density) {
    // Always keep >= 1 Hebrew word between separate single-word replacements so Hebrew
    // construct-state/noun-adjective pairs never become backwards English ("system relationship")!
    // Multi-word phrases ("מערכת יחסים" -> "relationship") match as a single unit before this.
    if (density >= 0.21) return 1;
    if (density >= 0.13) return 2;
    if (density >= 0.08) return 3;
    return 4;
  }

  function getDiglotStage(density) {
    const pct = Math.round((Number(density) || 0.16) * 100);
    if (pct <= 18) {
      return {
        stage: 1,
        label: "שלב 1 • מילות מפתח בודדות (כיסוי 95%+)",
        shortLabel: "שלב 1: מילים"
      };
    }
    if (pct <= 45) {
      return {
        stage: 2,
        label: "שלב 2 • שזירת מילים וצירופים (Diglot Chunks)",
        shortLabel: "שלב 2: צירופים"
      };
    }
    if (pct <= 85) {
      return {
        stage: 3,
        label: "שלב 3 • פסוקיות באנגלית + שזירה",
        shortLabel: "שלב 3: פסוקיות"
      };
    }
    return {
      stage: 4,
      label: "שלב 4 • קריאה מלאה באנגלית (Full Immersion)",
      shortLabel: "שלב 4: אנגלית"
    };
  }

  /**
   * Internal word+phrase weaver for a single span of text at `wordDensity` (0.04..1.00).
   */
  function planWordWeaveSpan(text, settings, wordCache, pageCounts, pageBudget, wordDensity) {
    const rawTokens = text.match(/[\u0590-\u05FF"״׳'-]+|[^\u0590-\u05FF]+/g);
    if (!rawTokens) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0, nameHints: [] };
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
      return { segments: [{ type: "text", value: text }], replacedCount: 0, nameHints: [] };
    }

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
              stemLen: mw.parts.join("").length,
              isMultiWord: true,
              wordSpan: k,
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
      if (
        single &&
        (settings.allowPhraseExpansion || !isPartOfFixedCollocation(normalizedHebrewWords, wIdx, single))
      ) {
        candidates.push({
          entry: single.entry,
          prefix: single.prefix,
          stemLen: single.stem.length,
          isMultiWord: false,
          wordSpan: 1,
          startWordIdx: wIdx,
          endWordIdx: wIdx,
          startRawIdx: wordPositions[wIdx],
          endRawIdx: wordPositions[wIdx]
        });
      }
      wIdx++;
    }

    const nameInfo = detectNameSuspects(normalizedHebrewWords);
    if (candidates.length === 0) {
      if (pageBudget) {
        pageBudget.wordCarry = Math.min(2.4, (pageBudget.wordCarry || 0) + totalHebWords * wordDensity);
      }
      return { segments: [{ type: "text", value: text }], replacedCount: 0, nameHints: nameInfo.spans };
    }

    for (const cand of candidates) {
      for (let k = cand.startWordIdx; k <= cand.endWordIdx; k++) {
        if (nameInfo.suspects.has(k)) {
          cand.nameSuspect = true;
          cand.nameReason = nameInfo.suspects.get(k);
          break;
        }
      }
    }

    const wCtx = Math.max(0, Math.min(1, Number(settings.contextWeight)));
    const dynamicPageCap = Math.max(
      MAX_PER_PAGE_NORMAL + 1,
      Math.round(MAX_PER_PAGE_NORMAL + wordDensity * 32)
    );
    const minThresholdBase = wordDensity >= 0.22 ? 0.24 : 0.36;
    const scoredCandidates = [];

    for (let c = 0; c < candidates.length; c++) {
      const cand = candidates[c];
      if (cand.nameSuspect && settings.blockNameSuspects) continue;
      const id = cand.entry.id;
      const cacheRecord = wordCache[id] || null;
      const isMastered = Boolean(cacheRecord && cacheRecord.mastered);
      if (isMastered && settings.skipMastered) continue;

      const isCachedForPractice = Boolean(
        cacheRecord && !cacheRecord.mastered && (cacheRecord.pinned || cacheRecord.clicks > 0)
      );

      const seenOnPage = pageCounts.get(id) || 0;
      const maxAllowedOnPage = isCachedForPractice
        ? Math.max(MAX_PER_PAGE_CACHED, dynamicPageCap + 2)
        : dynamicPageCap;
      if (seenOnPage >= maxAllowedOnPage) continue;

      const ctx = computeContextClarity(
        cand.entry,
        normalizedHebrewWords,
        cand.startWordIdx,
        cand.isMultiWord,
        cand.stemLen
      );
      const cefrFit = computeCefrFit(
        cand.entry.level,
        settings.targetLevel,
        ctx.score,
        isCachedForPractice,
        wordDensity
      );
      if (cefrFit < 0) continue;

      let totalScore = wCtx * ctx.score + (1 - wCtx) * cefrFit;

      if (isCachedForPractice) {
        const clicks = cacheRecord.clicks || 1;
        totalScore += Math.min(0.65, 0.32 + clicks * 0.08 + (cacheRecord.pinned ? 0.15 : 0));
      } else if (isMastered && wordDensity < 0.30) {
        totalScore -= 0.22;
      }

      if (seenOnPage > 0 && !isCachedForPractice) {
        const repPenalty = wordDensity >= 0.24 ? 0.06 : 0.15;
        totalScore -= Math.min(0.22, repPenalty * seenOnPage);
      } else if (seenOnPage > 0 && isCachedForPractice) {
        totalScore -= Math.min(0.16, 0.06 * seenOnPage);
      }

      const minThreshold = isCachedForPractice ? 0.25 : minThresholdBase;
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

    // Compute exact replacement budget:
    // For real prose blocks (>= 8 Hebrew words where totalHebWords * wordDensity >= 0.95), ALWAYS guarantee
    // at least 1 replacement so a negative/zero fractional carry never causes an entire paragraph to be skipped!
    const expectedHere = totalHebWords * wordDensity;
    let maxReplacements;
    if (pageBudget) {
      const exact = expectedHere + (pageBudget.wordCarry || 0);
      maxReplacements = Math.floor(exact);
      if (maxReplacements === 0 && totalHebWords >= 8 && expectedHere >= 0.95) {
        maxReplacements = 1;
        pageBudget.wordCarry = 0;
      } else {
        pageBudget.wordCarry = exact - maxReplacements;
      }
    } else {
      // Standalone single-string call (e.g. unit tests): accurate rounding with floor of 1 if >= 0.35 word expected
      maxReplacements = expectedHere >= 0.35 ? Math.max(1, Math.round(expectedHere)) : 0;
    }

    if (scoredCandidates.length === 0 || maxReplacements <= 0) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0, nameHints: nameInfo.spans };
    }

    scoredCandidates.sort((a, b) => b.totalScore - a.totalScore);

    const minGap = computeEffectiveGap(wordDensity);
    const chosen = [];
    const usedIdsInBlock = new Set();
    let coveredWords = 0;

    for (let i = 0; i < scoredCandidates.length; i++) {
      if (coveredWords >= maxReplacements) break;
      const cand = scoredCandidates[i];
      if (wordDensity < 0.45 && usedIdsInBlock.has(cand.entry.id)) continue;

      const tooClose =
        minGap > 0 &&
        chosen.some(
          (sel) =>
            cand.startWordIdx <= sel.endWordIdx + minGap &&
            cand.endWordIdx + minGap >= sel.startWordIdx
        );
      if (tooClose) continue;

      // Never allow overlapping word spans even when minGap === 0
      const overlaps = chosen.some(
        (sel) => cand.startWordIdx <= sel.endWordIdx && cand.endWordIdx >= sel.startWordIdx
      );
      if (overlaps) continue;

      chosen.push(cand);
      coveredWords += cand.wordSpan || 1;
      usedIdsInBlock.add(cand.entry.id);
      pageCounts.set(cand.entry.id, (pageCounts.get(cand.entry.id) || 0) + 1);
    }

    if (pageBudget && coveredWords < maxReplacements) {
      // Carry unused budget softly to the next paragraph (bounded so it never spikes)
      pageBudget.wordCarry = Math.min(2.4, (pageBudget.wordCarry || 0) + (maxReplacements - coveredWords) * 0.5);
    }

    if (chosen.length === 0) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0, nameHints: nameInfo.spans };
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
        pos: sel.entry.pos || (sel.isMultiWord ? "צירוף" : "מילה"),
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

  function countHebrewWords(str) {
    const m = str && str.match(/[\u0590-\u05FF"״׳'-]{2,}/g);
    return m ? m.length : 0;
  }

  /**
   * Split prose into logical syntactic clauses:
   *   - Short/medium sentences (<= 10 Hebrew words) stay intact.
   *   - Longer sentences (> 10 Hebrew words) split at clause delimiters (`, `, `; `, `: `, ` – `, ` — `)
   *     while merging tiny <4-word fragments (like "כאמור," or short list items) with their neighbor,
   *     and keeping trailing punctuation/delimiters OUTSIDE `core` so RTL/LTR BiDi punctuation never flips!
   */
  function splitIntoLogicalClauses(text, maxWordsBeforeSplit = 10) {
    // 100% lossless sentence slicer (handles `?" `, `." `, decimals `3.5`, and numbers `68,000`)
    const boundaryRe = /[.!?]+["”״'’׳)\]]*\s+|\n+\s*/g;
    const rawSentences = [];
    let sLast = 0;
    let sm;
    while ((sm = boundaryRe.exec(text)) !== null) {
      rawSentences.push(text.slice(sLast, sm.index + sm[0].length));
      sLast = sm.index + sm[0].length;
    }
    if (sLast < text.length) rawSentences.push(text.slice(sLast));
    if (rawSentences.length === 0) rawSentences.push(text);

    const clauses = [];

    for (const sent of rawSentences) {
      if (countHebrewWords(sent) <= maxWordsBeforeSplit) {
        const leadWs = (sent.match(/^[\s,:;–—-]+/) || [""])[0];
        const trailMatch = sent.match(/([.!?;:,–—-]*\s*)$/);
        const delim =
          trailMatch && leadWs.length + trailMatch[1].length <= sent.length
            ? trailMatch[1]
            : "";
        const core = sent.slice(leadWs.length, sent.length - delim.length);
        clauses.push({ raw: sent, leadWs, core, delim });
        continue;
      }

      const delimRe = /(?:[,;:]\s+|\s+[–—-]\s+)/g;
      const pieces = [];
      let lastIdx = 0;
      let m;
      while ((m = delimRe.exec(sent)) !== null) {
        pieces.push({
          body: sent.slice(lastIdx, m.index),
          sep: m[0]
        });
        lastIdx = m.index + m[0].length;
      }
      pieces.push({ body: sent.slice(lastIdx), sep: "" });

      const merged = [];
      let accBody = "";
      for (let i = 0; i < pieces.length; i++) {
        const p = pieces[i];
        const candidateBody = accBody + p.body;
        const isLast = i === pieces.length - 1;
        const tailWords = !isLast
          ? countHebrewWords(
              pieces
                .slice(i + 1)
                .map((x) => x.body)
                .join(" ")
            )
          : 99;

        if (!isLast && (countHebrewWords(candidateBody) < 4 || tailWords < 4)) {
          accBody = candidateBody + p.sep;
        } else {
          merged.push({ body: candidateBody, sep: p.sep });
          accBody = "";
        }
      }
      if (accBody) {
        if (merged.length > 0) {
          const last = merged[merged.length - 1];
          last.body = last.body + last.sep + accBody;
          last.sep = "";
        } else {
          merged.push({ body: accBody, sep: "" });
        }
      }

      // Second pass: if a comma-less clause is STILL long (> 11 words), split at Hebrew clausal conjunctions
      // (e.g. "והאם", "ואם", "כאשר", "בנוגע ל", "לאחר ש", "כדי ש", "משום ש", "למרות ש", "תוך ")
      const conjSplit = [];
      const conjThreshold = Math.max(11, maxWordsBeforeSplit);
      const conjRe = /\s+(?=(?:והאם\s|ואם\s|כאשר\s|בנוגע ל|לאחר ש|כדי ש|משום ש|למרות ש|בזמן ש|אלא ש|שכן\s|תוך ))/g;
      for (const item of merged) {
        if (countHebrewWords(item.body) <= conjThreshold) {
          conjSplit.push(item);
          continue;
        }
        let cLast = 0;
        let cm;
        const subPieces = [];
        while ((cm = conjRe.exec(item.body)) !== null) {
          const left = item.body.slice(cLast, cm.index);
          const rightRem = item.body.slice(cm.index + cm[0].length);
          if (countHebrewWords(left) >= 5 && countHebrewWords(rightRem) >= 5) {
            subPieces.push({ body: left, sep: cm[0] });
            cLast = cm.index + cm[0].length;
          }
        }
        if (subPieces.length === 0) {
          conjSplit.push(item);
        } else {
          subPieces.push({ body: item.body.slice(cLast), sep: item.sep });
          conjSplit.push(...subPieces);
        }
      }

      for (const item of conjSplit) {
        const full = item.body + item.sep;
        const leadWs = (item.body.match(/^[\s,:;–—-]+/) || [""])[0];
        const endPunctMatch = item.body.match(/([.!?]+)$/);
        const endPunct =
          endPunctMatch && leadWs.length + endPunctMatch[1].length <= item.body.length
            ? endPunctMatch[1]
            : "";
        const core = item.body.slice(leadWs.length, item.body.length - endPunct.length);
        const delim = endPunct + item.sep;
        clauses.push({ raw: full, leadWs, core, delim });
      }
    }
    return clauses;
  }

  /**
   * Plan Diglot replacements across the full 4%..100% range:
   *   - 4%..45%: fractional word & multi-word phrase weaving.
   *   - 46%..94% (with `allowSentenceImmersion`): alternating logical-clause English immersion + 45% weaving.
   *   - 95%..100% (with `allowSentenceImmersion`): full-sentence English immersion (including 1-2 word spans!).
   */
  function planTextReplacements(text, settingsInput, wordCacheInput, pageCountsInput, pageBudgetInput) {
    const settings = { ...DEFAULT_SETTINGS, ...(settingsInput || {}) };
    const wordCache = wordCacheInput || {};
    const pageCounts = pageCountsInput || new Map();
    const density = Math.max(0.04, Math.min(1.0, Number(settings.density) || 0.16));
    const sentenceStart = levelIndex(settings.targetLevel) <= 1 ? 0.48 : 0.45;
    const canImmerseSentences = Boolean(settings.allowSentenceImmersion) && density > sentenceStart;
    const minTextLen = canImmerseSentences && density >= 0.86 ? 2 : 6;

    if (!settings.enabled || !text || text.length < minTextLen || !/[\u0590-\u05FF]/.test(text)) {
      return { segments: [{ type: "text", value: text }], replacedCount: 0, nameHints: [] };
    }

    if (!canImmerseSentences) {
      const compensated = settings.compensateAiRejections
        ? Math.min(0.58, density * 1.25)
        : density;
      return planWordWeaveSpan(text, settings, wordCache, pageCounts, pageBudgetInput, compensated);
    }

    // Stage 3: split >10-word sentences into logical clauses (by commas AND Hebrew conjunctions).
    // Stage 4 (86%..100%): translate even 1-2 word inline spans, and at >=95% keep sentences up to 20 words cohesive!
    // Responsive curve: at 75% density, ~70% of clauses are immersed as full English clauses!
    const rawLinear = (density - sentenceStart) / (0.96 - sentenceStart);
    const sentenceShare =
      density >= 0.96 ? 1.0 : Math.min(1.0, Math.pow(Math.max(0, rawLinear), 0.78));
    const minClauseWords = density >= 0.86 ? 1 : 4;
    const maxWordsBeforeSplit = density >= 0.95 ? 20 : 10;

    const clauses = splitIntoLogicalClauses(text, maxWordsBeforeSplit);
    const allSegments = [];
    const hintSet = new Set();
    let totalReplaced = 0;

    // At density >= 0.48, distribute clause immersion evenly per paragraph (localCarry) so entire
    // paragraphs are NEVER skipped as 0-clause blocks; below 0.48 use pageBudgetInput across paragraphs.
    const useLocalCarry = sentenceShare >= 0.16 && clauses.length >= 2;
    let localCarry = 0.5; // start centered so a 2-clause paragraph at 50% immerses 1 clause and weaves 1!

    for (const cl of clauses) {
      const wordCount = countHebrewWords(cl.core);
      if (wordCount < minClauseWords || !cl.core) {
        const sub = planWordWeaveSpan(cl.raw, settings, wordCache, pageCounts, pageBudgetInput, 0.45);
        allSegments.push(...sub.segments);
        totalReplaced += sub.replacedCount;
        for (const h of sub.nameHints || []) hintSet.add(h);
        continue;
      }

      let immerseThis = false;
      if (sentenceShare >= 0.99) {
        immerseThis = true;
      } else if (useLocalCarry) {
        localCarry += sentenceShare;
        if (localCarry >= 1.0) {
          immerseThis = true;
          localCarry -= 1.0;
        }
      } else if (pageBudgetInput) {
        const acc = (pageBudgetInput.sentenceCarry || 0) + sentenceShare;
        if (acc >= 1.0) {
          immerseThis = true;
          pageBudgetInput.sentenceCarry = acc - 1.0;
        } else {
          pageBudgetInput.sentenceCarry = acc;
        }
      } else {
        immerseThis = sentenceShare >= 0.5;
      }

      if (immerseThis) {
        if (cl.leadWs) allSegments.push({ type: "text", value: cl.leadWs });
        allSegments.push({
          type: "sentence",
          id: `clause_${settings.targetLevel}`,
          english: "",
          originalHebrew: cl.core,
          isFullSentenceEnd: /[.!?]/.test(cl.delim),
          level: settings.targetLevel,
          pos: "פסוקית / משפט",
          contextScore: 95,
          contextReason: `תרגום פסוקית לוגית (Diglot Stage ${density >= 0.86 ? 4 : 3})`
        });
        if (cl.delim) allSegments.push({ type: "text", value: cl.delim });
        totalReplaced += Math.max(1, Math.round(wordCount * 0.5));
      } else {
        const sub = planWordWeaveSpan(cl.raw, settings, wordCache, pageCounts, pageBudgetInput, 0.45);
        allSegments.push(...sub.segments);
        totalReplaced += sub.replacedCount;
        for (const h of sub.nameHints || []) hintSet.add(h);
      }
    }

    return {
      segments: allSegments,
      replacedCount: totalReplaced,
      nameHints: Array.from(hintSet)
    };
  }

  function applyPaceCalibration(currentSettings, direction) {
    const next = { ...DEFAULT_SETTINGS, ...(currentSettings || {}) };
    const idx = levelIndex(next.targetLevel);

    if (direction === "faster") {
      const step = next.density >= 0.40 ? 0.08 : 0.05;
      if (next.density < 0.24 && idx < CEFR_LEVELS.length - 1) {
        next.density = +(next.density + step).toFixed(2);
      } else if (next.density >= 0.24 && next.density < 0.30 && idx < CEFR_LEVELS.length - 1) {
        next.targetLevel = CEFR_LEVELS[idx + 1];
        next.density = 0.20;
      } else {
        next.density = Math.min(1.0, +(next.density + step).toFixed(2));
      }
    } else if (direction === "slower") {
      const step = next.density > 0.40 ? 0.08 : 0.05;
      if (next.density > 0.09) {
        next.density = Math.max(0.04, +(next.density - step).toFixed(2));
      } else if (idx > 0) {
        next.targetLevel = CEFR_LEVELS[idx - 1];
        next.density = 0.14;
      } else {
        next.density = 0.04;
      }
    }
    return next;
  }

  /**
   * Research-backed Automatic Progression (evaluated cleanly between articles/page loads):
   *   - Hu & Nation (2000): <= 4% lookup friction means >= 96% effortless comprehension -> advance!
   *   - Vygotsky ZPD / Bjork: 4%..13% lookup friction -> optimal learning zone (gentle micro-step or hold).
   *   - Cognitive Overload (> 16% friction with >= 4 lookups) -> step density down by 4% to protect flow.
   */
  function evaluateAutoProgression(settingsInput, autoStateInput) {
    const settings = { ...DEFAULT_SETTINGS, ...(settingsInput || {}) };
    const autoState = {
      ...DEFAULT_AUTO_STATE,
      ...(autoStateInput || {}),
      wordExposures: { ...((autoStateInput && autoStateInput.wordExposures) || {}) }
    };

    if (!settings.autoMode || autoState.windowExposures < 28) {
      return { changed: false, settings, autoState };
    }

    const exposures = autoState.windowExposures;
    const clicks = autoState.windowClicks || 0;
    const friction = clicks / Math.max(1, exposures);
    const frictionPct = Math.round(friction * 100);
    const idx = levelIndex(settings.targetLevel);
    let changed = false;

    if (friction <= 0.04) {
      // >= 96% comprehension (Nation's threshold exceeded!) -> advance density and/or CEFR band
      const step = settings.density < 0.30 ? 0.03 : settings.density < 0.65 ? 0.05 : 0.06;
      const nextDensity = Math.min(1.0, +(settings.density + step).toFixed(2));

      // Promote CEFR level at comfortable density milestones (24%, 42%, 62%) before pushing to 100%
      const crossedMilestone =
        idx < CEFR_LEVELS.length - 1 &&
        ((settings.density < 0.24 && nextDensity >= 0.24) ||
          (settings.density < 0.42 && nextDensity >= 0.42) ||
          (settings.density < 0.62 && nextDensity >= 0.62));

      if (crossedMilestone) {
        settings.targetLevel = CEFR_LEVELS[idx + 1];
        settings.density = Math.max(0.14, +(nextDensity - 0.04).toFixed(2));
        changed = true;
        autoState.totalAutoSteps = (autoState.totalAutoSteps || 0) + 1;
        autoState.lastStepAt = Date.now();
        autoState.lastReason = `קריאה שוטפת (${100 - frictionPct}% ללא לחיצה) — עלית לרמה ${settings.targetLevel} (${Math.round(settings.density * 100)}%)!`;
      } else if (nextDensity !== settings.density) {
        settings.density = nextDensity;
        changed = true;
        autoState.totalAutoSteps = (autoState.totalAutoSteps || 0) + 1;
        autoState.lastStepAt = Date.now();
        autoState.lastReason = `כיסוי לקסיקלי גבוה (${100 - frictionPct}% הבנה חלקה) — הצפיפות עלתה ל-${Math.round(settings.density * 100)}%.`;
      }
    } else if (friction <= 0.09) {
      // Sweet-spot ZPD with low-moderate lookups: gentle +2% micro-step
      const nextDensity = Math.min(1.0, +(settings.density + 0.02).toFixed(2));
      if (nextDensity !== settings.density) {
        settings.density = nextDensity;
        changed = true;
        autoState.totalAutoSteps = (autoState.totalAutoSteps || 0) + 1;
        autoState.lastStepAt = Date.now();
        autoState.lastReason = `אזור למידה אופטימלי (ZPD, ${frictionPct}% לחיצות) — עלייה עדינה ל-${Math.round(settings.density * 100)}%.`;
      }
    } else if (friction <= 0.16 || clicks < 4) {
      autoState.lastReason = `טווח אתגר מיטבי (${frictionPct}% לחיצות) — שומרים על ${settings.targetLevel} • ${Math.round(settings.density * 100)}% לביסוס.`;
    } else {
      // Cognitive overload (> 16% lookups) -> ease density down so reading stays effortless
      const nextDensity = Math.max(0.04, +(settings.density - 0.04).toFixed(2));
      if (nextDensity !== settings.density) {
        settings.density = nextDensity;
        changed = true;
        autoState.lastStepAt = Date.now();
        autoState.lastReason = `זוהה עומס קוגניטיבי (${frictionPct}% לחיצות) — הצפיפות מותנה ל-${Math.round(settings.density * 100)}%.`;
      }
    }

    autoState.windowExposures = 0;
    autoState.windowClicks = 0;
    return { changed, settings, autoState };
  }

  root.LangWeaveEngine = {
    DEFAULT_SETTINGS,
    DEFAULT_AUTO_STATE,
    PASSIVE_MASTERY_EXPOSURES,
    HEBREW_PREFIXES,
    normalizeHebrewToken,
    matchSingleHebrewToken,
    computeContextClarity,
    computeCefrFit,
    computeEffectiveGap,
    getDiglotStage,
    splitIntoLogicalClauses,
    detectNameSuspects,
    planTextReplacements,
    applyPaceCalibration,
    evaluateAutoProgression
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
