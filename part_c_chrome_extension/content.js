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

  const { DEFAULT_SETTINGS, planTextReplacements } = window.LangWeaveEngine;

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
    "HEAD",
    "META",
    "LINK"
  ]);

  const Storage = {
    hasChromeStorage:
      typeof chrome !== "undefined" && chrome.storage && chrome.storage.local,

    get(defaults, callback) {
      if (this.hasChromeStorage) {
        chrome.storage.local.get(defaults, callback);
      } else {
        const out = { ...defaults };
        for (const key of Object.keys(defaults)) {
          try {
            const raw = localStorage.getItem(`langweave_${key}`);
            if (raw !== null) out[key] = JSON.parse(raw);
          } catch (_) {}
        }
        callback(out);
      }
    },

    set(obj, callback) {
      if (this.hasChromeStorage) {
        chrome.storage.local.set(obj, callback || (() => {}));
      } else {
        for (const [key, val] of Object.entries(obj)) {
          try {
            localStorage.setItem(`langweave_${key}`, JSON.stringify(val));
          } catch (_) {}
        }
        if (callback) callback();
      }
    }
  };

  let currentSettings = { ...DEFAULT_SETTINGS };
  let wordCache = {};
  let stats = { exposuresToday: 0, clicksToday: 0 };
  let pageWordCounts = new Map(); // Anti-repetition memory across the current page!

  let processedTextNodes = new WeakSet();
  let nodeQueue = [];
  let batchScheduled = false;
  let pendingMutationRoots = new Set();
  let mutationTimer = null;
  let statsFlushTimer = null;
  let pendingExposureDelta = 0;
  let pendingExposedCacheIds = new Set();

  let activeTooltip = null;
  let isApplyingDomChanges = false;
  let renderGeneration = 0;

  function isCurrentSitePaused() {
    const host = (location.hostname || "").toLowerCase();
    if (!host) return false;
    return (currentSettings.pausedDomains || []).includes(host);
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
      el = el.parentElement;
    }
    return false;
  }

  function collectTextNodes(rootEl) {
    if (!rootEl || !currentSettings.enabled || isCurrentSitePaused()) return;
    if (rootEl.nodeType === Node.ELEMENT_NODE && isEditableOrForbidden(rootEl)) return;

    const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (processedTextNodes.has(node)) return NodeFilter.FILTER_REJECT;
        const val = node.nodeValue;
        if (!val || val.length < 7 || !/[\u0590-\u05FF]/.test(val)) {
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
        const plan = planTextReplacements(
          originalText,
          currentSettings,
          wordCache,
          pageWordCounts
        );

        if (plan.replacedCount > 0) {
          const chunk = buildChunkElement(originalText, plan);
          textNode.parentNode.replaceChild(chunk, textNode);
          pendingExposureDelta += plan.replacedCount;
          for (let i = 0; i < plan.segments.length; i++) {
            const seg = plan.segments[i];
            if (seg.type === "word" && wordCache[seg.id]) {
              pendingExposedCacheIds.add(seg.id);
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

      stats.exposuresToday = (stats.exposuresToday || 0) + pendingExposureDelta;
      pendingExposureDelta = 0;

      let cacheTouched = false;
      for (const id of pendingExposedCacheIds) {
        if (wordCache[id]) {
          wordCache[id].exposures = (wordCache[id].exposures || 0) + 1;
          cacheTouched = true;
        }
      }
      pendingExposedCacheIds.clear();

      const payload = { stats };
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
      if (seg.type === "text") {
        wrapper.appendChild(document.createTextNode(seg.value));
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
        chip.dataset.pos = seg.pos;
        chip.dataset.example = seg.example || "";
        chip.dataset.contextScore = String(seg.contextScore);
        chip.dataset.contextReason = seg.contextReason || "";
        chip.dataset.cached = seg.isCachedForPractice ? "true" : "false";
        chip.title = `לחץ לתרגום (${seg.level})`;
        wrapper.appendChild(chip);
      }
    }
    return wrapper;
  }

  function restoreOriginalChunks(rootEl = document.body) {
    if (!rootEl) return;
    isApplyingDomChanges = true;
    try {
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
    pendingMutationRoots.clear();
    processedTextNodes = new WeakSet();
    pageWordCounts = new Map();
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
    Storage.set({ wordCache, stats });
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
    const record = recordWordInteraction(data, "click");
    chip.dataset.cached = record.mastered ? "false" : "true";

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
      <div class="lw-example"></div>
      <div class="lw-actions">
        <button type="button" class="lw-btn lw-btn-cache">📌 חזק לי ב-Cache</button>
        <button type="button" class="lw-btn lw-btn-master">✓ הבנתי / שולט</button>
      </div>
      <div class="lw-status-note">נשמרה ב-Cache האישי (תופיע בתדירות גבוהה יותר בהמשך)</div>
    `;

    tip.querySelector(".lw-en-word").textContent = data.english;
    tip.querySelector(".lw-he-meaning").textContent = `פירוש במקור: "${data.originalHebrew}"`;
    tip.querySelector(".lw-meta").textContent = `${data.contextReason} (בהירות הקשר: ${data.contextScore}%)`;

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
        stats: { exposuresToday: 0, clicksToday: 0 }
      },
      (data) => {
        currentSettings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
        wordCache = data.wordCache || {};
        stats = data.stats || { exposuresToday: 0, clicksToday: 0 };

        if (document.body) {
          collectTextNodes(document.body);
          observer.observe(document.body, { childList: true, subtree: true });
        }
      }
    );
  }

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      let shouldRerender = false;
      if (changes.settings) {
        currentSettings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
        shouldRerender = true;
      }
      if (changes.wordCache) {
        wordCache = changes.wordCache.newValue || {};
      }
      if (changes.stats) {
        stats = changes.stats.newValue || stats;
      }
      if (shouldRerender) {
        rerenderFullPage();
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
          rerenderFullPage();
        }
      );
    }
  };

  init();
})();
