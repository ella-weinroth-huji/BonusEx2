/**
 * LangWeave Content Script (v2 — Zero-Lag Incremental & Time-Sliced Processing)
 *
 * Performance architecture for heavy news portals (Mako, Ynet, N12, WhatsApp Web):
 *   1. Never re-scans document.body on DOM mutations — queues ONLY newly added subtrees.
 *   2. Uses a WeakSet (`processedNodes`) so no TextNode is ever scanned twice.
 *   3. Time-slices DOM replacements into <= 6ms idle/animation batches so scrolling & UI
 *      never stutter or freeze.
 *   4. Throttles storage stats flushes to once every 2.5s.
 */
(function () {
  if (window.__langWeaveInitialized) return;
  window.__langWeaveInitialized = true;

  const {
    DEFAULT_SETTINGS,
    DEFAULT_AUTO_STATE,
    PASSIVE_MASTERY_EXPOSURES,
    planTextReplacements,
    evaluateAutoProgression
  } = window.LangWeaveEngine;

  const FORBIDDEN_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEXTAREA",
    "INPUT",
    "SELECT",
    "OPTION",
    "CODE",
    "PRE",
    "KBD",
    "SAMP",
    "SVG",
    "MATH",
    "CANVAS",
    "IFRAME",
    "BUTTON",
    "NAV",
    "ASIDE",
    "FOOTER",
    "HEAD",
    "META",
    "LINK"
  ]);

  const PERIPHERAL_ROLES = new Set([
    "complementary",
    "navigation",
    "banner",
    "contentinfo",
    "dialog",
    "alertdialog",
    "menu",
    "menubar",
    "toolbar"
  ]);

  // Token-bounded pattern matching ad slots, Taboola/Outbrain widgets, sidebars & promos
  // (uses strict boundaries so "article-header", "lead", "read-more" are NEVER matched).
  const AD_OR_CHROME_RE =
    /(^|[\s_-])(taboola|outbrain|trc_rbox|trc-content|ob-widget|ob_what|google_ads|adsbygoogle|dfp|gpt-ad|ad-slot|ad-box|ad-unit|ad-banner|ad-container|ad-wrapper|ads-container|advert|advertisement|banner-ad|sponsored|promoted|commercial|marketing|newsletter|cookie-banner|cookie-consent|paywall|share-bar|social-share|related-articles|more-stories|recommended-stories|sidebar|right-rail|left-rail|sticky-ad|floating-ad)($|[\s_-]|[0-9])/i;

  function isExtensionAlive() {
    try {
      return typeof chrome !== "undefined" && Boolean(chrome.runtime && chrome.runtime.id);
    } catch (_) {
      return false;
    }
  }

  const Storage = {
    get hasChromeStorage() {
      return isExtensionAlive() && Boolean(chrome.storage && chrome.storage.local);
    },

    get(defaults, callback) {
      if (this.hasChromeStorage) {
        try {
          chrome.storage.local.get(defaults, (res) => {
            if (!isExtensionAlive()) return;
            callback(res);
          });
          return;
        } catch (_) {}
      }
      if (typeof chrome !== "undefined" && chrome.storage) return; // invalidated extension context
      const out = { ...defaults };
      for (const key of Object.keys(defaults)) {
        try {
          const raw = localStorage.getItem(`langweave_${key}`);
          if (raw !== null) out[key] = JSON.parse(raw);
        } catch (_) {}
      }
      callback(out);
    },

    set(obj, callback) {
      if (this.hasChromeStorage) {
        try {
          chrome.storage.local.set(obj, callback || (() => {}));
          return;
        } catch (_) {}
      }
      if (typeof chrome !== "undefined" && chrome.storage) return; // invalidated extension context
      for (const [key, val] of Object.entries(obj)) {
        try {
          localStorage.setItem(`langweave_${key}`, JSON.stringify(val));
        } catch (_) {}
      }
      if (callback) callback();
    }
  };

  let currentSettings = { ...DEFAULT_SETTINGS };
  let wordCache = {};
  let stats = { exposuresToday: 0, clicksToday: 0 };
  let autoState = { ...(DEFAULT_AUTO_STATE || {}) };
  let pageWordCounts = new Map(); // Anti-repetition memory across the current page
  let pageBudget = { wordCarry: 0, sentenceCarry: 0 }; // Fractional density accumulator across DOM nodes

  let processedTextNodes = new WeakSet();
  let nodeQueue = [];
  let batchScheduled = false;
  let pendingMutationRoots = new Set();
  let mutationTimer = null;
  let statsFlushTimer = null;
  let pendingExposureDelta = 0;
  let pendingExposedCacheIds = new Set();
  let pendingExposedWordIds = [];

  let activeTooltip = null;
  let isApplyingDomChanges = false;
  let renderGeneration = 0;

  // ---- v2: in-context review with Gemini API / Gemini Nano (via background service worker) ----
  const hasRuntime =
    typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.sendMessage === "function";
  let aiAvailability = "unknown"; // unsupported | unavailable | downloadable | downloading | available
  let aiProvider = "";             // "gemini-api" | "gemini-nano"
  let aiActive = false;            // settings.aiReview && model available
  const chunkReviewData = new WeakMap(); // chunk -> { nameHints }
  let reviewQueue = [];
  let activeReviews = 0;
  let batchPumpTimer = null;
  let consecutiveAiFailures = 0;
  const REVIEW_CONTEXT_MAX = 700;

  function sendRuntimeMessage(msg, timeoutMs) {
    return new Promise((resolve) => {
      if (!hasRuntime || !isExtensionAlive()) return resolve(null);
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; resolve(null); }
      }, timeoutMs);
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          void chrome.runtime.lastError; // e.g. extension reloaded
          resolve(res || null);
        });
      } catch (_) {
        done = true;
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  async function refreshAiState() {
    if (!currentSettings.aiReview || !hasRuntime) {
      aiActive = false;
      aiProvider = "";
      return;
    }
    const res = await sendRuntimeMessage({ type: "lw-ai-status" }, 2500);
    aiAvailability = (res && res.availability) || "unsupported";
    aiProvider = (res && res.provider) || "";
    aiActive = aiAvailability === "available";
    consecutiveAiFailures = 0;
  }

  function scheduleBatchPump() {
    if (batchPumpTimer) return;
    const delay = aiProvider === "gemini-api" ? 25 : 10;
    batchPumpTimer = setTimeout(() => {
      batchPumpTimer = null;
      pumpReviewQueue();
    }, delay);
  }

  const reviewObserver =
    "IntersectionObserver" in window
      ? new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              reviewObserver.unobserve(entry.target);
              reviewQueue.push(entry.target);
            }
            scheduleBatchPump();
          },
          { rootMargin: "1200px 0px" }
        )
      : null;

  function scheduleChunkReview(chunk) {
    const rect = chunk.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    // Pre-fetch generously (1200px above & below viewport, OR any real article paragraph)
    // so scrolling up/down NEVER leaves top/bottom article paragraphs untranslated!
    const isCoreArticle = Boolean(chunk.closest("article, main, [role='main']"));
    if (
      isCoreArticle ||
      ((rect.width > 0 || rect.height > 0) && rect.bottom >= -1200 && rect.top <= vh + 1200)
    ) {
      reviewQueue.push(chunk);
      scheduleBatchPump();
      return;
    }
    if (reviewObserver) {
      reviewObserver.observe(chunk);
    } else {
      reviewQueue.push(chunk);
      scheduleBatchPump();
    }
  }

  let blockContextCache = new WeakMap();

  /** Readable context for the LLM: the surrounding block's ORIGINAL Hebrew text (cached per block). */
  function getReviewContext(chunk) {
    const original = chunk.getAttribute("data-lw-original") || "";
    const block =
      chunk.closest("p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, figcaption, dd") ||
      chunk.parentElement;
    let text = original;
    if (block) {
      if (blockContextCache.has(block)) {
        text = blockContextCache.get(block);
      } else {
        const clone = block.cloneNode(true);
        for (const c of clone.querySelectorAll("span.langweave-chunk")) {
          c.replaceWith(document.createTextNode(c.getAttribute("data-lw-original") || ""));
        }
        text = (clone.textContent || original).replace(/\s+/g, " ").trim();
        blockContextCache.set(block, text);
      }
    } else {
      text = text.replace(/\s+/g, " ").trim();
    }
    if (text.length > REVIEW_CONTEXT_MAX) {
      const at = Math.max(0, text.indexOf(original.replace(/\s+/g, " ").trim()));
      const start = Math.max(0, at - 180);
      text = text.slice(start, start + REVIEW_CONTEXT_MAX);
    }
    return text;
  }

  /**
   * Build the exact ~5-word window around `targetSlot` (even across sibling <a>/<span> elements)
   * PLUS a preview of how the woven Hebrew+English phrase (`ב-[height] של`) will actually read.
   */
  function buildSlotWindow(chunk, targetSlot) {
    let beforeHe = "";
    let afterHe = "";
    let beforeWoven = "";
    let afterWoven = "";
    let seen = false;
    const root =
      targetSlot.closest("p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote, figcaption, dd") ||
      chunk;

    function walk(node) {
      if (node === targetSlot) {
        seen = true;
        return;
      }
      if (node.nodeType === Node.ELEMENT_NODE && node.classList.contains("langweave-slot")) {
        const heTxt = node.dataset.he || "";
        const pre = node.dataset.prefix || "";
        const enTxt = node.dataset.en
          ? `${pre ? `${pre}-` : ""}${node.dataset.en}`
          : heTxt;
        if (!seen) {
          beforeHe += heTxt;
          beforeWoven += enTxt;
        } else if (afterHe.length < 70) {
          afterHe += heTxt;
          afterWoven += enTxt;
        }
        return;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        const txt = node.nodeValue || "";
        if (!seen) {
          beforeHe += txt;
          beforeWoven += txt;
        } else if (afterHe.length < 70) {
          afterHe += txt;
          afterWoven += txt;
        }
        return;
      }
      for (let c = node.firstChild; c; c = c.nextSibling) {
        walk(c);
        if (seen && afterHe.length >= 70) break;
      }
    }
    walk(root);

    function trimBefore(s) {
      s = s.replace(/\s+/g, " ");
      if (s.length > 48) {
        const cut = s.indexOf(" ", s.length - 48);
        return cut !== -1 ? s.slice(cut + 1) : s.slice(-48);
      }
      return s;
    }
    function trimAfter(s) {
      s = s.replace(/\s+/g, " ");
      if (s.length > 48) {
        const cut = s.lastIndexOf(" ", 48);
        return cut > 12 ? s.slice(0, cut) : s.slice(0, 48);
      }
      return s;
    }

    const he = targetSlot.dataset.he || "";
    const en = targetSlot.dataset.en || "";
    const prefix = targetSlot.dataset.prefix || "";
    const around = `${trimBefore(beforeHe)}[${he}]${trimAfter(afterHe)}`.trim();
    const woven = `${trimBefore(beforeWoven)}${prefix ? `${prefix}-` : ""}[${en}]${trimAfter(afterWoven)}`.trim();
    return { around, woven };
  }

  function setSlotState(slot, showHebrew) {
    slot.classList.toggle("lw-show-he", showHebrew);
    slot.classList.remove("lw-pending", "lw-inflight");
  }

  /** Check whether `root` still has any VISIBLE Hebrew characters (ignoring hidden .lw-he-part / .lw-en-part). */
  function hasVisibleHebrew(root) {
    function walk(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        return /[\u0590-\u05FF]/.test(node.nodeValue || "");
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return false;
      const el = node;
      if (el.classList.contains("lw-he-part")) {
        const slot = el.parentElement;
        if (slot && !slot.classList.contains("lw-show-he")) return false;
      }
      if (el.classList.contains("lw-en-part")) {
        const slot = el.parentElement;
        if (slot && slot.classList.contains("lw-show-he")) return false;
      }
      for (let c = el.firstChild; c; c = c.nextSibling) {
        if (walk(c)) return true;
      }
      return false;
    }
    return walk(root);
  }

  /**
   * When an entire paragraph/chunk has been translated into English clauses (zero visible Hebrew left),
   * switch its enclosing block to clean LTR (`direction: ltr; text-align: left`) so English punctuation
   * and multi-line wrapping never distort inside an RTL container!
   */
  function updateChunkBidiLayout(chunk) {
    if (!chunk || !chunk.isConnected) return;
    const hasTranslatedClause = Boolean(
      chunk.querySelector("span.lw-sentence-slot:not(.lw-show-he)")
    );
    if (!hasTranslatedClause) return;

    const isStage4FullImmersion = (Number(currentSettings.density) || 0.16) >= 0.86;
    const block = chunk.closest("p, li, blockquote, h1, h2, h3, h4, dd, figcaption");
    if (block && (isStage4FullImmersion || !hasVisibleHebrew(block))) {
      block.classList.add("lw-block-ltr");
      chunk.classList.remove("lw-inline-ltr");
    } else if (!hasVisibleHebrew(chunk)) {
      chunk.classList.add("lw-inline-ltr");
    }
  }

  /**
   * Tier-3 failover for `sentence` slots when cloud models return 503/offline:
   * dynamically weaves the clause's Hebrew text using the local dictionary + phrase engine
   * so high-density pages gracefully degrade to lexical weaving instead of staying plain Hebrew!
   */
  function weaveSentenceSlotFallback(slot) {
    const heText = slot.dataset.he || "";
    if (!heText || !slot.parentNode) {
      setSlotState(slot, true);
      return;
    }
    const fbPlan = planTextReplacements(
      heText,
      {
        ...currentSettings,
        density: Math.min(Number(currentSettings.density) || 0.16, 0.42),
        allowSentenceImmersion: false,
        blockNameSuspects: true,
        compensateAiRejections: true
      },
      wordCache,
      new Map(),
      null
    );
    if (!fbPlan || fbPlan.replacedCount === 0) {
      setSlotState(slot, true);
      return;
    }
    const frag = document.createDocumentFragment();
    for (let i = 0; i < fbPlan.segments.length; i++) {
      const seg = fbPlan.segments[i];
      if (seg.type === "text") {
        frag.appendChild(document.createTextNode(seg.value));
      } else if (seg.type === "word") {
        const chip = document.createElement("bdi");
        chip.className = "langweave-word";
        chip.setAttribute("dir", "ltr");
        chip.textContent = seg.english;
        chip.dataset.wordId = seg.id;
        chip.dataset.english = seg.english;
        chip.dataset.originalHebrew = seg.originalHebrew;
        chip.dataset.baseHebrew = seg.baseHebrew;
        chip.dataset.level = seg.level;
        chip.dataset.pos = seg.pos || "מילה";
        chip.dataset.example = seg.example || "";
        chip.dataset.contextScore = String(seg.contextScore);
        chip.dataset.contextReason = seg.contextReason || "";
        chip.dataset.cached = seg.isCachedForPractice ? "true" : "false";
        chip.title = `לחץ לתרגום (${seg.level})`;
        frag.appendChild(chip);
      }
    }
    slot.parentNode.replaceChild(frag, slot);
  }

  /** Inspect immediately adjacent Hebrew words (separated purely by whitespace, no punctuation). */
  function getSlotNeighbors(slot) {
    let prevWord = "";
    let nextWord = "";

    const prev = slot.previousSibling;
    if (prev && prev.nodeType === Node.TEXT_NODE) {
      const val = prev.nodeValue || "";
      if (/^(?:\s+|\s+[–—-]\s+)$/.test(val)) {
        const prev2 = prev.previousSibling;
        if (
          prev2 &&
          prev2.nodeType === Node.ELEMENT_NODE &&
          prev2.classList.contains("langweave-slot") &&
          prev2.dataset.slotKind !== "sentence"
        ) {
          prevWord = prev2.dataset.he || "";
        }
      } else {
        const m = val.match(/([\u0590-\u05FF"״׳'-]{2,})(?:\s+|\s+[–—-]\s+)$/);
        if (m) prevWord = m[1];
      }
    }

    const next = slot.nextSibling;
    if (next && next.nodeType === Node.TEXT_NODE) {
      const val = next.nodeValue || "";
      if (/^(?:\s+|\s+[–—-]\s+)$/.test(val)) {
        const next2 = next.nextSibling;
        if (
          next2 &&
          next2.nodeType === Node.ELEMENT_NODE &&
          next2.classList.contains("langweave-slot") &&
          next2.dataset.slotKind !== "sentence"
        ) {
          nextWord = next2.dataset.he || "";
        }
      } else {
        const m = val.match(/^(?:\s+|\s+[–—-]\s+)([\u0590-\u05FF"״׳'-]{2,})/);
        if (m) nextWord = m[1];
      }
    }

    return { prevWord, nextWord };
  }

  /**
   * Merge an adjacent Hebrew word ("prev" or "next") into `slot` when Gemini expands
   * a single-word match into a 2-word phrase/construct-state compound (e.g. "[חדר] + כושר" -> "gym").
   */
  function absorbNeighborIntoSlot(slot, span) {
    const chip = slot.querySelector("bdi.langweave-word");
    const heSpan = slot.querySelector("span.lw-he-part");
    if (!chip || !heSpan) return false;

    if (span === "next") {
      const next = slot.nextSibling;
      if (!next || next.nodeType !== Node.TEXT_NODE) return false;
      const val = next.nodeValue || "";
      if (/^(?:\s+|\s+[–—-]\s+)$/.test(val)) {
        const nextSlot = next.nextSibling;
        if (
          !nextSlot ||
          nextSlot.nodeType !== Node.ELEMENT_NODE ||
          !nextSlot.classList.contains("langweave-slot") ||
          nextSlot.dataset.absorbed === "true"
        ) {
          return false;
        }
        const absorbedHe = nextSlot.dataset.he || "";
        nextSlot.dataset.absorbed = "true";
        next.remove();
        nextSlot.remove();
        const fullHe = `${slot.dataset.he} ${absorbedHe}`.trim();
        slot.dataset.he = fullHe;
        heSpan.textContent = fullHe;
        chip.dataset.originalHebrew = fullHe;
        chip.dataset.pos = "צירוף";
        return true;
      }
      const m = val.match(/^(\s+|\s+[–—-]\s+)([\u0590-\u05FF"״׳'-]{2,})([\s\S]*)$/);
      if (!m) return false;
      next.nodeValue = m[3];
      const fullHe = `${slot.dataset.he} ${m[2]}`.trim();
      slot.dataset.he = fullHe;
      heSpan.textContent = fullHe;
      chip.dataset.originalHebrew = fullHe;
      chip.dataset.pos = "צירוף";
      return true;
    }

    if (span === "prev") {
      const prev = slot.previousSibling;
      if (!prev || prev.nodeType !== Node.TEXT_NODE) return false;
      const val = prev.nodeValue || "";
      let absorbedHe = "";
      if (/^(?:\s+|\s+[–—-]\s+)$/.test(val)) {
        const prevSlot = prev.previousSibling;
        if (
          !prevSlot ||
          prevSlot.nodeType !== Node.ELEMENT_NODE ||
          !prevSlot.classList.contains("langweave-slot") ||
          prevSlot.dataset.absorbed === "true"
        ) {
          return false;
        }
        absorbedHe = prevSlot.dataset.he || "";
        prevSlot.dataset.absorbed = "true";
        prev.remove();
        prevSlot.remove();
      } else {
        const m = val.match(/^([\s\S]*?)([\u0590-\u05FF"״׳'-]{2,})(\s+|\s+[–—-]\s+)$/);
        if (!m) return false;
        absorbedHe = m[2];
        prev.nodeValue = m[1];
      }
      // Drop internal prefix span (e.g. "ה-" on second word of construct phrase like "בית החולים")
      for (const preSpan of slot.querySelectorAll("span.lw-en-part")) {
        preSpan.remove();
      }
      const fullHe = `${absorbedHe} ${slot.dataset.he}`.trim();
      slot.dataset.he = fullHe;
      heSpan.textContent = fullHe;
      chip.dataset.originalHebrew = fullHe;
      chip.dataset.pos = "צירוף";
      return true;
    }

    return false;
  }

  function applyReviewResults(slots, results, provider, chunksToRefresh) {
    isApplyingDomChanges = true;
    try {
      for (const r of results) {
        const slot = slots[r.i];
        if (!slot || slot.dataset.absorbed === "true" || !slot.isConnected) continue;
        const chip = slot.querySelector("bdi.langweave-word");
        const isSentence = slot.dataset.slotKind === "sentence";
        if (isSentence && r.fallbackWeave) {
          weaveSentenceSlotFallback(slot);
          continue;
        }
        if (r.verdict === "reject" || (isSentence && !r.en)) {
          slot.classList.add("lw-rejected");
          setSlotState(slot, true);
        } else {
          if (!isSentence && (r.span === "prev" || r.span === "next")) {
            if (!absorbNeighborIntoSlot(slot, r.span)) {
              slot.classList.add("lw-rejected");
              setSlotState(slot, true);
              continue;
            }
          }
          if ((r.verdict === "fix" || isSentence) && r.en && chip) {
            chip.textContent = r.en;
            chip.dataset.english = r.en;
          }
          if (chip) {
            if (r.lvl) {
              chip.dataset.level = r.lvl;
              slot.dataset.level = r.lvl;
              chip.title = isSentence
                ? `לחץ למקור בעברית (רמת המשפט: ${r.lvl})`
                : `לחץ לתרגום (${r.lvl})`;
            }
            if (!r.missing) {
              chip.dataset.aiVerdict = isSentence ? "sentence" : r.verdict;
              if (provider) chip.dataset.aiProvider = provider;
            }
          }
          setSlotState(slot, false);
        }
      }
      if (chunksToRefresh) {
        for (const ch of chunksToRefresh) updateChunkBidiLayout(ch);
      }
    } finally {
      isApplyingDomChanges = false;
    }
  }

  function finalizeWithoutAi(slots) {
    // Fallback when all LLM tiers error/time out: weave sentence slots locally with the dictionary,
    // keep suspected names safely in Hebrew, and reveal regular dictionary words!
    isApplyingDomChanges = true;
    try {
      for (const slot of slots) {
        if (!slot.classList.contains("lw-pending")) continue;
        if (slot.dataset.slotKind === "sentence") {
          weaveSentenceSlotFallback(slot);
        } else {
          const keepHebrew = slot.dataset.nameSuspect === "true";
          setSlotState(slot, keepHebrew);
        }
      }
    } finally {
      isApplyingDomChanges = false;
    }
  }

  function chunkPriority(chunk) {
    const rect = chunk.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    const inView = rect.bottom > 0 && rect.top < vh ? 0 : 10000;
    const isArticleBlock = chunk.closest("p, article, blockquote, li, h1, h2, h3") ? 0 : 3000;
    // Sort top-to-bottom within viewport, and closest-to-viewport when offscreen
    const yOrder =
      inView === 0
        ? Math.max(0, Math.min(2500, Math.round(rect.top)))
        : Math.max(0, Math.min(2900, Math.round(Math.abs(rect.top))));
    return inView + isArticleBlock + yOrder;
  }

  function pumpReviewQueue() {
    const isApi = aiProvider === "gemini-api";
    // Fast parallel batches (24 items x 4 concurrent): visible viewport finishes in 1 parallel wave (~0.4s)!
    const maxConcurrency = isApi ? 4 : 1;
    const maxItemsPerBatch = isApi ? 24 : 999;
    const maxChunksPerBatch = isApi ? 10 : 1;
    const timeoutMs = isApi ? 20000 : 15000;
    const gen = renderGeneration;

    if (reviewQueue.length > 1) {
      reviewQueue = reviewQueue.filter((c) => c && c.isConnected);
      reviewQueue.sort((a, b) => chunkPriority(a) - chunkPriority(b));
    }

    while (activeReviews < maxConcurrency && reviewQueue.length > 0) {
      if (!aiActive) {
        while (reviewQueue.length > 0) {
          const ch = reviewQueue.shift();
          if (ch && ch.isConnected) {
            finalizeWithoutAi(Array.from(ch.querySelectorAll("span.langweave-slot")));
          }
        }
        return;
      }

      const batchChunks = [];
      const batchSlots = [];
      const contexts = [];
      const ctxIndexByText = new Map();
      const hintSet = new Set();
      const items = [];
      let batchWeight = 0;

      while (
        reviewQueue.length > 0 &&
        batchChunks.length < maxChunksPerBatch &&
        batchWeight < maxItemsPerBatch
      ) {
        const nextChunk = reviewQueue[0];
        if (!nextChunk || !nextChunk.isConnected) {
          reviewQueue.shift();
          continue;
        }
        const data = chunkReviewData.get(nextChunk);
        const allPendingSlots = Array.from(
          nextChunk.querySelectorAll("span.langweave-slot.lw-pending:not(.lw-inflight)")
        );
        if (!data || allPendingSlots.length === 0) {
          reviewQueue.shift();
          continue;
        }
        // Slice large paragraphs across concurrent micro-batches so one paragraph with 5+ clauses never sends 20+ weight in 1 call!
        const slots = [];
        let chunkWeight = 0;
        for (let sIdx = 0; sIdx < allPendingSlots.length; sIdx++) {
          const s = allPendingSlots[sIdx];
          const w = s.dataset.slotKind === "sentence" ? 3 : 1;
          if ((batchSlots.length > 0 || slots.length > 0) && batchWeight + chunkWeight + w > maxItemsPerBatch) {
            break;
          }
          slots.push(s);
          chunkWeight += w;
        }
        if (slots.length === 0) {
          break;
        }
        if (slots.length === allPendingSlots.length) {
          reviewQueue.shift();
        }
        batchChunks.push(nextChunk);
        batchWeight += chunkWeight;

        const ctxText = getReviewContext(nextChunk);
        let cIdx = ctxIndexByText.get(ctxText);
        if (cIdx === undefined) {
          cIdx = contexts.length;
          ctxIndexByText.set(ctxText, cIdx);
          contexts.push(ctxText);
        }
        for (const h of data.nameHints || []) hintSet.add(h);

        for (const slot of slots) {
          slot.classList.add("lw-inflight");
          const i = batchSlots.length;
          const isSentence = slot.dataset.slotKind === "sentence";
          const win = isSentence ? { around: "", woven: "" } : buildSlotWindow(nextChunk, slot);
          const neighbors = isSentence ? { prevWord: "", nextWord: "" } : getSlotNeighbors(slot);
          batchSlots.push(slot);
          items.push({
            i,
            c: cIdx,
            kind: isSentence ? "sentence" : "word",
            level: slot.dataset.level || currentSettings.targetLevel,
            he: slot.dataset.he,
            stem: slot.dataset.stem || slot.dataset.he,
            prefix: slot.dataset.prefix || "",
            en: slot.dataset.en || "",
            around: win.around,
            woven: win.woven,
            prevWord: neighbors.prevWord,
            nextWord: neighbors.nextWord,
            possibleName: slot.dataset.nameSuspect === "true"
          });
        }
      }

      if (batchSlots.length === 0) break;

      const request = {
        contexts,
        nameHints: Array.from(hintSet),
        items
      };

      activeReviews++;
      for (const ch of batchChunks) ch.classList.add("lw-reviewing");

      // Keep "lw-review" string reference for compatibility;lw-review-batch handles multi-context batches
      sendRuntimeMessage({ type: "lw-review-batch", fallbackType: "lw-review", request }, timeoutMs).then((res) => {
        if (gen !== renderGeneration) return;
        activeReviews = Math.max(0, activeReviews - 1);
        for (const ch of batchChunks) ch.classList.remove("lw-reviewing");

        if (res && res.ok && Array.isArray(res.results)) {
          consecutiveAiFailures = 0;
          applyReviewResults(batchSlots, res.results, res.provider || aiProvider, batchChunks);
        } else {
          consecutiveAiFailures++;
          finalizeWithoutAi(batchSlots);
          const errStr = (res && res.error) || "";
          if (errStr.startsWith("model-")) {
            aiActive = false;
          } else if (consecutiveAiFailures >= 4) {
            // Only enter a brief 12s cooldown if 4 consecutive batches fail completely across all backup models!
            aiActive = false;
            setTimeout(() => {
              if (currentSettings.aiReview && isExtensionAlive()) {
                aiActive = true;
                consecutiveAiFailures = 0;
              }
            }, 12000);
          }
        }
        pumpReviewQueue();
      });
    }
  }

  function isCurrentSitePaused() {
    const host = (location.hostname || "").toLowerCase();
    if (!host) return false;
    return (currentSettings.pausedDomains || []).includes(host);
  }

  function isAdOrPeripheralElement(el) {
    if (el.tagName === "HEADER" && !el.closest("article")) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (role && PERIPHERAL_ROLES.has(role)) return true;
    if (
      el.hasAttribute("data-ad") ||
      el.hasAttribute("data-ad-unit") ||
      el.hasAttribute("data-google-query-id") ||
      el.hasAttribute("data-taboola") ||
      el.hasAttribute("data-ob-template") ||
      el.hasAttribute("data-sponsored")
    ) {
      return true;
    }
    const id = el.id || "";
    if (id && AD_OR_CHROME_RE.test(id)) return true;
    const cls = typeof el.className === "string" ? el.className : "";
    if (cls && AD_OR_CHROME_RE.test(cls)) return true;
    return false;
  }

  function isEditableOrForbidden(node) {
    let el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    while (el && el !== document.body) {
      if (FORBIDDEN_TAGS.has(el.tagName)) return true;
      if (el.id === "langweave-tooltip" || el.classList.contains("langweave-chunk")) {
        return true;
      }
      if (el.hasAttribute("data-langweave-ignore") || el.getAttribute("aria-hidden") === "true") {
        return true;
      }
      if (
        el.isContentEditable ||
        el.getAttribute("contenteditable") === "true" ||
        el.getAttribute("role") === "textbox"
      ) {
        return true;
      }
      if (isAdOrPeripheralElement(el)) {
        return true;
      }
      el = el.parentElement;
    }
    return false;
  }

  function walkAndEnqueueTextNodes(rootEl) {
    if (!rootEl) return;
    if (rootEl.nodeType === Node.ELEMENT_NODE && isEditableOrForbidden(rootEl)) return;

    const isFullImmersion = (Number(currentSettings.density) || 0.16) >= 0.86;
    const minLen = isFullImmersion ? 2 : 7;

    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (processedTextNodes.has(node)) return NodeFilter.FILTER_REJECT;
        const val = node.nodeValue;
        if (!val || val.trim().length < minLen || !/[\u0590-\u05FF]{2}/.test(val)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (isEditableOrForbidden(node)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    });

    let current;
    while ((current = walker.nextNode())) {
      processedTextNodes.add(current);
      nodeQueue.push(current);
    }
  }

  function collectTextNodes(rootEl) {
    if (!rootEl || !currentSettings.enabled || isCurrentSitePaused()) return;

    // On full-page scan, prioritize <article> / <main> content first so vocabulary caps & LLM calls
    // serve the real article rather than peripheral page chrome!
    if (rootEl === document.body) {
      const primaryBlocks = document.body.querySelectorAll("article, main, [role='main']");
      for (let i = 0; i < primaryBlocks.length; i++) {
        walkAndEnqueueTextNodes(primaryBlocks[i]);
      }
    }
    walkAndEnqueueTextNodes(rootEl);

    if (nodeQueue.length > 0) {
      scheduleNextBatch(renderGeneration);
    }
  }

  function scheduleNextBatch(gen) {
    if (batchScheduled) return;
    batchScheduled = true;

    const runner = () => {
      batchScheduled = false;
      if (gen !== renderGeneration) return;
      runTimeSlicedBatch(gen);
    };

    if ("requestIdleCallback" in window) {
      window.requestIdleCallback(runner, { timeout: 120 });
    } else {
      window.requestAnimationFrame(runner);
    }
  }

  function runTimeSlicedBatch(gen) {
    if (gen !== renderGeneration || !currentSettings.enabled || isCurrentSitePaused()) {
      nodeQueue = [];
      return;
    }

    const startTime = performance.now();
    const MAX_SLICE_MS = 6.5; // Keep main thread silky smooth (60fps+)

    isApplyingDomChanges = true;
    try {
      while (nodeQueue.length > 0) {
        const textNode = nodeQueue.shift();
        if (!textNode || !textNode.isConnected || !textNode.parentNode) continue;

        const originalText = textNode.nodeValue;
        const isCloudApi = aiActive && aiProvider === "gemini-api";
        const plan = planTextReplacements(
          originalText,
          {
            ...currentSettings,
            blockNameSuspects: !aiActive,
            allowSentenceImmersion: isCloudApi,
            compensateAiRejections: isCloudApi,
            allowPhraseExpansion: isCloudApi
          },
          wordCache,
          pageWordCounts,
          pageBudget
        );

        if (plan.replacedCount > 0) {
          const chunk = buildChunkElement(originalText, plan);
          textNode.parentNode.replaceChild(chunk, textNode);
          if (aiActive) {
            chunkReviewData.set(chunk, { nameHints: plan.nameHints || [] });
            scheduleChunkReview(chunk);
          }
          pendingExposureDelta += plan.replacedCount;
          for (let i = 0; i < plan.segments.length; i++) {
            const seg = plan.segments[i];
            if (seg.type === "word") {
              pendingExposedWordIds.push(seg.id);
              if (wordCache[seg.id]) {
                pendingExposedCacheIds.add(seg.id);
              }
            }
          }
        }

        if (performance.now() - startTime >= MAX_SLICE_MS) {
          break;
        }
      }
    } finally {
      isApplyingDomChanges = false;
    }

    if (pendingExposureDelta > 0) {
      scheduleStatsFlush();
    }

    if (nodeQueue.length > 0 && gen === renderGeneration) {
      scheduleNextBatch(gen);
    }
  }

  function scheduleStatsFlush() {
    if (statsFlushTimer) return;
    statsFlushTimer = setTimeout(() => {
      statsFlushTimer = null;
      if (pendingExposureDelta === 0) return;

      const delta = pendingExposureDelta;
      stats.exposuresToday = (stats.exposuresToday || 0) + delta;
      autoState.windowExposures = (autoState.windowExposures || 0) + delta;
      pendingExposureDelta = 0;

      if (!autoState.wordExposures) autoState.wordExposures = {};
      const threshold = PASSIVE_MASTERY_EXPOSURES || 8;
      for (let i = 0; i < pendingExposedWordIds.length; i++) {
        const id = pendingExposedWordIds[i];
        if (!id) continue;
        const prev = autoState.wordExposures[id] || 0;
        const nextCount = prev + 1;
        autoState.wordExposures[id] = nextCount;
        if (prev < threshold && nextCount >= threshold) {
          autoState.passivelyMastered = (autoState.passivelyMastered || 0) + 1;
        }
      }
      pendingExposedWordIds = [];
      const expKeys = Object.keys(autoState.wordExposures);
      if (expKeys.length > 1500) {
        for (let k = 0; k < 300; k++) delete autoState.wordExposures[expKeys[k]];
      }

      let cacheTouched = false;
      for (const id of pendingExposedCacheIds) {
        if (wordCache[id]) {
          wordCache[id].exposures = (wordCache[id].exposures || 0) + 1;
          cacheTouched = true;
        }
      }
      pendingExposedCacheIds.clear();

      const payload = { stats, autoState };
      if (cacheTouched) payload.wordCache = wordCache;
      Storage.set(payload);
    }, 2200);
  }

  function buildChunkElement(originalText, plan) {
    const wrapper = document.createElement("span");
    wrapper.className = "langweave-chunk";
    wrapper.setAttribute("data-lw-original", originalText);

    for (let i = 0; i < plan.segments.length; i++) {
      const seg = plan.segments[i];
      const next = plan.segments[i + 1];
      if (seg.type === "text") {
        // The "ה-" prefix segment is rendered inside the word slot (so a rejected word restores cleanly)
        if (next && next.type === "word" && next.prefix && seg.value === `${next.prefix}-`) continue;
        wrapper.appendChild(document.createTextNode(seg.value));
      } else if (seg.type === "word") {
        const slot = document.createElement("span");
        slot.className = "langweave-slot";
        slot.dataset.he = seg.originalHebrew;
        slot.dataset.prefix = seg.prefix || "";
        slot.dataset.stem = seg.prefix
          ? seg.originalHebrew.slice(seg.prefix.length)
          : seg.originalHebrew;
        slot.dataset.en = seg.english;
        slot.dataset.nameSuspect = seg.nameSuspect ? "true" : "false";
        if (aiActive) {
          if (aiProvider === "gemini-api" || seg.nameSuspect) {
            // Cloud API (~0.5s batch) or suspected names: keep Hebrew until verified
            slot.classList.add("lw-pending", "lw-show-he");
          } else {
            // Local Gemini Nano: show regular words immediately (0ms, like original v2) while Nano checks
            slot.classList.add("lw-pending");
          }
        }

        if (seg.prefix) {
          const pre = document.createElement("span");
          pre.className = "lw-en-part";
          pre.textContent = `${seg.prefix}-`;
          slot.appendChild(pre);
        }

        const chip = document.createElement("bdi");
        chip.className = "langweave-word lw-en-part";
        chip.setAttribute("dir", "ltr");
        chip.textContent = seg.english;
        chip.dataset.wordId = seg.id;
        chip.dataset.english = seg.english;
        chip.dataset.originalHebrew = seg.originalHebrew;
        chip.dataset.baseHebrew = seg.baseHebrew;
        chip.dataset.level = seg.level;
        chip.dataset.pos = seg.pos;
        chip.dataset.example = seg.example || "";
        chip.dataset.contextScore = String(seg.contextScore);
        chip.dataset.contextReason = seg.contextReason || "";
        chip.dataset.cached = seg.isCachedForPractice ? "true" : "false";
        chip.dataset.nameReason = seg.nameReason || "";
        chip.title = `לחץ לתרגום (${seg.level})`;
        slot.appendChild(chip);

        const he = document.createElement("span");
        he.className = "lw-he-part";
        he.textContent = seg.originalHebrew;
        slot.appendChild(he);

        wrapper.appendChild(slot);
      } else if (seg.type === "sentence") {
        const slot = document.createElement("span");
        slot.className = "langweave-slot lw-sentence-slot lw-pending lw-show-he";
        slot.dataset.slotKind = "sentence";
        slot.dataset.he = seg.originalHebrew;
        slot.dataset.level = seg.level;
        slot.dataset.en = "";

        const chip = document.createElement("bdi");
        chip.className = "langweave-word langweave-sentence lw-en-part";
        chip.setAttribute("dir", "ltr");
        chip.dataset.wordId = seg.id;
        chip.dataset.english = "";
        chip.dataset.originalHebrew = seg.originalHebrew;
        chip.dataset.baseHebrew = seg.originalHebrew;
        chip.dataset.level = seg.level;
        chip.dataset.pos = seg.pos || "משפט מלא";
        chip.dataset.example = "";
        chip.dataset.contextScore = String(seg.contextScore || 95);
        chip.dataset.contextReason = seg.contextReason || "";
        chip.dataset.cached = "false";
        chip.dataset.slotKind = "sentence";
        chip.title = `לחץ למקור בעברית (${seg.level})`;
        slot.appendChild(chip);

        const he = document.createElement("span");
        he.className = "lw-he-part";
        he.textContent = seg.originalHebrew;
        slot.appendChild(he);

        wrapper.appendChild(slot);
      }
    }
    return wrapper;
  }

  function restoreOriginalChunks(rootEl = document.body) {
    if (!rootEl) return;
    isApplyingDomChanges = true;
    try {
      const ltrBlocks = rootEl.querySelectorAll(".lw-block-ltr");
      for (let b = 0; b < ltrBlocks.length; b++) {
        ltrBlocks[b].classList.remove("lw-block-ltr");
      }
      const chunks = rootEl.querySelectorAll("span.langweave-chunk");
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i];
        const original = chunk.getAttribute("data-lw-original");
        if (original !== null && chunk.parentNode) {
          chunk.parentNode.replaceChild(document.createTextNode(original), chunk);
        }
      }
    } finally {
      isApplyingDomChanges = false;
    }
  }

  function rerenderFullPage() {
    renderGeneration++;
    nodeQueue = [];
    reviewQueue = [];
    activeReviews = 0;
    if (batchPumpTimer) {
      clearTimeout(batchPumpTimer);
      batchPumpTimer = null;
    }
    if (reviewObserver) reviewObserver.disconnect();
    pendingMutationRoots.clear();
    processedTextNodes = new WeakSet();
    blockContextCache = new WeakMap();
    pageWordCounts = new Map();
    pageBudget = { wordCarry: 0, sentenceCarry: 0 };
    closeTooltip();
    restoreOriginalChunks(document.body);
    if (currentSettings.enabled && !isCurrentSitePaused()) {
      collectTextNodes(document.body);
    }
  }

  function speakEnglish(word) {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(word);
    utter.lang = "en-US";
    utter.rate = 0.92;
    window.speechSynthesis.speak(utter);
  }

  function recordWordInteraction(chipData, action) {
    const id = chipData.wordId;
    const existing = wordCache[id] || {
      id,
      english: chipData.english,
      hebrew: chipData.baseHebrew || chipData.originalHebrew,
      level: chipData.level,
      clicks: 0,
      exposures: 1,
      pinned: false,
      mastered: false
    };

    if (action === "click") {
      existing.clicks = (existing.clicks || 0) + 1;
      existing.mastered = false;
      existing.lastClickedAt = Date.now();
      stats.clicksToday = (stats.clicksToday || 0) + 1;
      autoState.windowClicks = (autoState.windowClicks || 0) + 1;
      if (autoState.wordExposures) autoState.wordExposures[id] = 0;
    } else if (action === "pin") {
      existing.pinned = true;
      existing.mastered = false;
      existing.clicks = Math.max(1, existing.clicks || 0);
      existing.lastClickedAt = Date.now();
    } else if (action === "master") {
      existing.mastered = true;
      existing.pinned = false;
    }

    wordCache[id] = existing;
    Storage.set({ wordCache, stats, autoState });
    return existing;
  }

  function closeTooltip() {
    if (activeTooltip && activeTooltip.parentNode) {
      activeTooltip.parentNode.removeChild(activeTooltip);
    }
    activeTooltip = null;
  }

  function openTooltipForChip(chip) {
    closeTooltip();

    const data = chip.dataset;
    const isSentence = data.slotKind === "sentence";
    if (isSentence) {
      stats.clicksToday = (stats.clicksToday || 0) + 1;
      autoState.windowClicks = (autoState.windowClicks || 0) + 1;
      Storage.set({ stats, autoState });
    } else {
      const record = recordWordInteraction(data, "click");
      chip.dataset.cached = record.mastered ? "false" : "true";
    }

    const tip = document.createElement("div");
    tip.id = "langweave-tooltip";
    tip.innerHTML = `
      <div class="lw-header">
        <span class="lw-badge">CEFR ${data.level} • ${data.pos}</span>
        <div class="lw-en-group">
          <span class="lw-en-word"></span>
          <button type="button" class="lw-speak-btn" title="השמע הגייה באנגלית">🔊</button>
        </div>
      </div>
      <div class="lw-he-meaning"></div>
      <div class="lw-meta"></div>
      <div class="lw-ai-note"></div>
      <div class="lw-example"></div>
      <div class="lw-actions">
        <button type="button" class="lw-btn lw-btn-cache">📌 חזק לי ב-Cache</button>
        <button type="button" class="lw-btn lw-btn-master">✓ הבנתי / שולט</button>
      </div>
      <div class="lw-status-note">נשמרה ב-Cache האישי (תופיע בתדירות גבוהה יותר בהמשך)</div>
    `;

    tip.querySelector(".lw-en-word").textContent = isSentence ? "משפט מתורגם" : data.english;
    tip.querySelector(".lw-he-meaning").textContent = isSentence
      ? data.originalHebrew
      : `פירוש במקור: "${data.originalHebrew}"`;
    tip.querySelector(".lw-meta").textContent = `${data.contextReason} (בהירות הקשר: ${data.contextScore}%)`;

    const aiEl = tip.querySelector(".lw-ai-note");
    const providerLabel = data.aiProvider === "gemini-api" ? "Gemini Flash-Lite" : "Gemini Nano";
    if (data.aiVerdict === "sentence") {
      const targetLvl = currentSettings.targetLevel || "B2";
      const actualLvl = data.level || targetLvl;
      aiEl.textContent =
        actualLvl !== targetLvl
          ? `✓ הותאם ליעד ${targetLvl} (רמת המשפט בפועל: ${actualLvl}) • ${providerLabel}`
          : `✓ תורגם והותאם לרמת ${actualLvl} • ${providerLabel}`;
    } else if (data.aiVerdict === "keep") {
      aiEl.textContent = `✓ אומת בהקשר המשפט ע״י ${providerLabel}`;
    } else if (data.aiVerdict === "fix") {
      aiEl.textContent = `✎ התרגום תוקן לפי הקשר המשפט ע״י ${providerLabel}`;
    } else {
      aiEl.style.display = "none";
    }

    if (isSentence) {
      tip.querySelector(".lw-actions").style.display = "none";
      tip.querySelector(".lw-status-note").textContent = "לחץ על 🔊 להאזנה למשפט המלא באנגלית";
    }

    const exEl = tip.querySelector(".lw-example");
    if (data.example) {
      exEl.textContent = `"${data.example}"`;
    } else {
      exEl.style.display = "none";
    }

    const statusNote = tip.querySelector(".lw-status-note");

    tip.querySelector(".lw-speak-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      speakEnglish(data.english);
    });

    tip.querySelector(".lw-btn-cache").addEventListener("click", (e) => {
      e.stopPropagation();
      recordWordInteraction(data, "pin");
      chip.dataset.cached = "true";
      statusNote.textContent = "📌 סומנה לחיזוק מוגבר — תשובץ יותר במשפטים הבאים!";
    });

    tip.querySelector(".lw-btn-master").addEventListener("click", (e) => {
      e.stopPropagation();
      recordWordInteraction(data, "master");
      chip.dataset.cached = "false";
      statusNote.style.color = "#6ee7b7";
      statusNote.textContent = "✓ מעולה! סומנה כנשלטת והתדירות שלה תרד.";
      setTimeout(closeTooltip, 850);
    });

    document.body.appendChild(tip);
    activeTooltip = tip;

    const rect = chip.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    let top = rect.bottom + 8;
    if (top + tipRect.height > window.innerHeight - 12) {
      top = Math.max(12, rect.top - tipRect.height - 8);
    }
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(12, Math.min(window.innerWidth - tipRect.width - 12, left));

    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;
  }

  document.addEventListener(
    "click",
    (e) => {
      const chip = e.target.closest && e.target.closest("bdi.langweave-word");
      if (chip) {
        e.preventDefault();
        e.stopPropagation();
        openTooltipForChip(chip);
        return;
      }
      if (activeTooltip && !activeTooltip.contains(e.target)) {
        closeTooltip();
      }
    },
    true
  );

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeTooltip();
  });

  // Incremental MutationObserver: ONLY scans newly added nodes (never re-walks document.body!)
  const observer = new MutationObserver((mutations) => {
    if (isApplyingDomChanges || !currentSettings.enabled || isCurrentSitePaused()) return;

    for (let i = 0; i < mutations.length; i++) {
      const addedNodes = mutations[i].addedNodes;
      for (let j = 0; j < addedNodes.length; j++) {
        const node = addedNodes[j];
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (
            !FORBIDDEN_TAGS.has(node.tagName) &&
            node.id !== "langweave-tooltip" &&
            !node.classList.contains("langweave-chunk")
          ) {
            pendingMutationRoots.add(node);
          }
        } else if (node.nodeType === Node.TEXT_NODE && node.parentElement) {
          if (!node.parentElement.classList.contains("langweave-chunk")) {
            pendingMutationRoots.add(node.parentElement);
          }
        }
      }
    }

    if (pendingMutationRoots.size === 0 || mutationTimer) return;

    mutationTimer = setTimeout(() => {
      mutationTimer = null;
      const roots = Array.from(pendingMutationRoots);
      pendingMutationRoots.clear();
      for (let r = 0; r < roots.length; r++) {
        if (roots[r].isConnected) {
          collectTextNodes(roots[r]);
        }
      }
    }, 400);
  });

  function init() {
    Storage.get(
      {
        settings: DEFAULT_SETTINGS,
        wordCache: {},
        stats: { exposuresToday: 0, clicksToday: 0 },
        autoState: DEFAULT_AUTO_STATE || {}
      },
      (data) => {
        currentSettings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
        wordCache = data.wordCache || {};
        stats = data.stats || { exposuresToday: 0, clicksToday: 0 };
        autoState = { ...(DEFAULT_AUTO_STATE || {}), ...(data.autoState || {}) };

        if (currentSettings.autoMode && typeof evaluateAutoProgression === "function") {
          const step = evaluateAutoProgression(currentSettings, autoState);
          currentSettings = step.settings;
          autoState = step.autoState;
          if (step.changed || (data.autoState && data.autoState.windowExposures >= 28)) {
            Storage.set({ settings: currentSettings, autoState });
          }
        }

        refreshAiState().then(() => {
          if (document.body) {
            collectTextNodes(document.body);
            observer.observe(document.body, { childList: true, subtree: true });
          }
        });
      }
    );
  }

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      let shouldRerender = false;
      if (changes.settings) {
        currentSettings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
        if (currentSettings.aiReview) {
          consecutiveAiFailures = 0;
        }
        shouldRerender = true;
      }
      if (changes.wordCache) {
        wordCache = changes.wordCache.newValue || {};
      }
      if (changes.stats) {
        stats = changes.stats.newValue || stats;
      }
      if (changes.autoState) {
        autoState = { ...(DEFAULT_AUTO_STATE || {}), ...(changes.autoState.newValue || {}) };
      }
      if (shouldRerender) {
        refreshAiState().then(rerenderFullPage);
      }
    });
  }

  window.LangWeaveController = {
    refreshFromStorage() {
      Storage.get(
        { settings: DEFAULT_SETTINGS, wordCache: {}, stats },
        (data) => {
          currentSettings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
          wordCache = data.wordCache || {};
          stats = data.stats || stats;
          refreshAiState().then(rerenderFullPage);
        }
      );
    }
  };

  init();
})();
