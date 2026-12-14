(function () {
  const {
    DEFAULT_SETTINGS,
    DEFAULT_AUTO_STATE,
    applyPaceCalibration,
    getDiglotStage
  } = window.LangWeaveEngine;

  const LEVEL_DESCRIPTIONS = {
    A1: "A1 • מתחילים (מילים יומיומיות בסיסיות)",
    A2: "A2 • בסיסי מתקדם (שיחה, לימודים ושגרה)",
    B1: "B1 • בינוני (חדשות, עבודה והקשר יומיומי)",
    B2: "B2 • בינוני-גבוה (כלכלה, טכנולוגיה ואקדמיה)",
    C1: "C1 • מתקדם (עומק, מדיניות וניואנסים)",
    C2: "C2 • שליטה מלאה (ביטויים עשירים ומדויקים)"
  };

  const hasChromeStorage =
    typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;

  let settings = { ...DEFAULT_SETTINGS };
  let wordCache = {};
  let stats = { exposuresToday: 0, clicksToday: 0 };
  let autoState = { ...(DEFAULT_AUTO_STATE || {}) };
  let activeHostname = "";

  // DOM references
  const enabledToggle = document.getElementById("enabledToggle");
  const paceSlowerBtn = document.getElementById("paceSlowerBtn");
  const paceGoodBtn = document.getElementById("paceGoodBtn");
  const paceFasterBtn = document.getElementById("paceFasterBtn");
  const calibrationToast = document.getElementById("calibrationToast");
  const levelDesc = document.getElementById("levelDesc");
  const levelPills = document.getElementById("levelPills");
  const densityRange = document.getElementById("densityRange");
  const densityVal = document.getElementById("densityVal");
  const diglotStageBadge = document.getElementById("diglotStageBadge");
  const autoModeToggle = document.getElementById("autoModeToggle");
  const autoModePanel = document.getElementById("autoModePanel");
  const autoProgressNote = document.getElementById("autoProgressNote");
  const autoTelemetryBadge = document.getElementById("autoTelemetryBadge");
  const setAutoStartBtn = document.getElementById("setAutoStartBtn");
  const contextWeightRange = document.getElementById("contextWeightRange");
  const contextWeightVal = document.getElementById("contextWeightVal");
  const skipMasteredToggle = document.getElementById("skipMasteredToggle");
  const pauseSiteBtn = document.getElementById("pauseSiteBtn");
  const clearCacheBtn = document.getElementById("clearCacheBtn");
  const cacheList = document.getElementById("cacheList");
  const statExposures = document.getElementById("statExposures");
  const statClicks = document.getElementById("statClicks");
  const statCached = document.getElementById("statCached");
  const aiReviewToggle = document.getElementById("aiReviewToggle");
  const aiStatus = document.getElementById("aiStatus");
  const aiDownloadBtn = document.getElementById("aiDownloadBtn");
  const geminiApiKeyInput = document.getElementById("geminiApiKeyInput");
  const saveApiKeyBtn = document.getElementById("saveApiKeyBtn");
  const clearApiKeyBtn = document.getElementById("clearApiKeyBtn");
  let geminiApiKey = "";

  // v2: Gemini API (with user key) or Chrome built-in Prompt API (Gemini Nano)
  const AI_MODEL_OPTIONS = {
    expectedInputs: [{ type: "text", languages: ["en"] }],
    expectedOutputs: [{ type: "text", languages: ["en"] }]
  };

  const AI_STATUS_TEXT = {
    available: "✓ Gemini Nano פעיל (מקומי)",
    downloadable: "Gemini Nano עוד לא הורד",
    downloading: "מוריד את Gemini Nano...",
    unavailable: "Gemini Nano לא זמין (הזן מפתח API או מילון בלבד)",
    unsupported: "דורש Chrome 138+ או מפתח Gemini API"
  };

  async function getAiAvailability() {
    if (typeof LanguageModel === "undefined") return "unsupported";
    try {
      return await LanguageModel.availability(AI_MODEL_OPTIONS);
    } catch (_) {
      return "unavailable";
    }
  }

  function sendBgMessage(msg) {
    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
        return resolve(null);
      }
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          void chrome.runtime.lastError;
          resolve(res || null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function renderAiStatus() {
    clearApiKeyBtn.style.display = geminiApiKey ? "" : "none";
    aiStatus.style.color = "";
    if (!settings.aiReview) {
      aiStatus.textContent = "כבוי (מילון בלבד, שמות חשודים נשארים בעברית)";
      aiDownloadBtn.style.display = "none";
      return;
    }

    const bgStatus = await sendBgMessage({ type: "lw-ai-status" });
    const lastErr = (bgStatus && bgStatus.lastError) || "";
    const count = (bgStatus && bgStatus.reviewedWordsCount) || 0;
    const countSuffix = count > 0 ? ` • אומתו ${count} מילים` : "";

    if (geminiApiKey) {
      aiDownloadBtn.style.display = "none";
      const modelLabel =
        bgStatus && bgStatus.model && bgStatus.model !== "auto"
          ? bgStatus.model
          : "Gemini Flash";
      if (lastErr) {
        const isTransient = /\b(503|429|500|502|504)\b/.test(lastErr);
        aiStatus.style.color = isTransient ? "#fcd34d" : "#fca5a5";
        aiStatus.textContent = isTransient
          ? `⚡ עומס רגעי במודל — עובר אוטומטית לגיבוי (${modelLabel})${countSuffix}`
          : `⚠ שגיאת API: ${lastErr.slice(0, 75)}`;
      } else {
        aiStatus.textContent = `✓ Gemini API פעיל (${modelLabel})${countSuffix}`;
      }
      return;
    }

    const availability = (bgStatus && bgStatus.availability) || (await getAiAvailability());
    if (lastErr && availability === "available") {
      aiStatus.style.color = "#fcd34d";
      aiStatus.textContent = `⚠ Nano נכשל בעברית (${lastErr.slice(0, 38)}) — מומלץ מפתח API`;
    } else {
      aiStatus.textContent = (AI_STATUS_TEXT[availability] || availability) + countSuffix;
    }
    const showDownload = availability === "downloadable" || availability === "downloading";
    aiDownloadBtn.style.display = showDownload ? "" : "none";
  }

  function showToast(msg) {
    calibrationToast.textContent = msg;
    setTimeout(() => {
      if (calibrationToast.textContent === msg) {
        calibrationToast.textContent = "";
      }
    }, 2400);
  }

  function saveState(partial) {
    if (hasChromeStorage) {
      chrome.storage.local.set(partial);
    } else {
      for (const [k, v] of Object.entries(partial)) {
        localStorage.setItem(`langweave_${k}`, JSON.stringify(v));
      }
    }
  }

  function speakWord(word) {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(word);
    u.lang = "en-US";
    u.rate = 0.92;
    window.speechSynthesis.speak(u);
  }

  function renderUI() {
    enabledToggle.checked = Boolean(settings.enabled);
    levelDesc.textContent = LEVEL_DESCRIPTIONS[settings.targetLevel] || settings.targetLevel;

    for (const btn of levelPills.querySelectorAll("button")) {
      btn.classList.toggle("active", btn.dataset.level === settings.targetLevel);
    }

    const densityPct = Math.round((settings.density || 0.16) * 100);
    densityRange.value = String(densityPct);
    densityVal.textContent = `${densityPct}%`;
    if (diglotStageBadge && typeof getDiglotStage === "function") {
      diglotStageBadge.textContent = getDiglotStage(settings.density || 0.16).shortLabel;
    }

    const autoOn = Boolean(settings.autoMode);
    autoModeToggle.checked = autoOn;
    autoModePanel.style.display = autoOn ? "" : "none";
    if (autoOn) {
      const startPct = Math.round((settings.autoStartDensity || 0.12) * 100);
      const startLvl = settings.autoStartLevel || "B1";
      const winExp = autoState.windowExposures || 0;
      const winClk = autoState.windowClicks || 0;
      const passiveCount = autoState.passivelyMastered || 0;
      autoProgressNote.textContent =
        autoState.lastReason ||
        `נקודת התחלה: ${startLvl} • ${startPct}%. מתקדם אוטומטית בין כתבות.`;
      autoTelemetryBadge.textContent = `ניטור: ${winExp}/28 חשיפות • ${winClk} לחיצות • ${passiveCount} נקלטו פסיבית`;
      setAutoStartBtn.textContent = `↺ חזרה להתחלה (${startLvl} • ${startPct}%)`;
    }

    const ctxPct = Math.round((settings.contextWeight ?? 0.68) * 100);
    contextWeightRange.value = String(ctxPct);
    contextWeightVal.textContent = `${ctxPct}% הקשר`;

    skipMasteredToggle.checked = Boolean(settings.skipMastered);
    aiReviewToggle.checked = settings.aiReview !== false;
    renderAiStatus();

    if (activeHostname) {
      const paused = (settings.pausedDomains || []).includes(activeHostname);
      pauseSiteBtn.textContent = paused ? `חדש פעילות ב-${activeHostname}` : "השהה באתר זה";
    } else {
      pauseSiteBtn.style.display = "none";
    }

    renderCacheList();

    const activeCacheCount = Object.values(wordCache).filter((w) => !w.mastered).length;
    statExposures.textContent = String(stats.exposuresToday || 0);
    statClicks.textContent = String(stats.clicksToday || 0);
    statCached.textContent = String(activeCacheCount);
  }

  function renderCacheList() {
    cacheList.innerHTML = "";
    const entries = Object.values(wordCache).sort((a, b) => {
      if (Boolean(a.mastered) !== Boolean(b.mastered)) {
        return a.mastered ? 1 : -1;
      }
      return (b.lastClickedAt || 0) - (a.lastClickedAt || 0);
    });

    if (entries.length === 0) {
      const li = document.createElement("li");
      li.className = "empty-cache";
      li.textContent = "עדיין אין מילים ב-Cache. לחץ על מילה מוחלפת בטקסט כדי לתרגם ולחזק אותה!";
      cacheList.appendChild(li);
      return;
    }

    for (const item of entries) {
      const li = document.createElement("li");
      li.className = `cache-item${item.mastered ? " mastered" : ""}`;

      const pair = document.createElement("div");
      pair.className = "cache-word-pair";

      const enSpan = document.createElement("span");
      enSpan.className = "cache-en";
      enSpan.textContent = item.english;

      const heSpan = document.createElement("span");
      heSpan.className = "cache-he";
      heSpan.textContent = `(${item.hebrew})`;

      const metaSpan = document.createElement("span");
      metaSpan.className = "cache-meta";
      metaSpan.textContent = item.mastered
        ? "✓ שולט"
        : `${item.level} • נלחצה ×${item.clicks || 1}`;

      pair.append(enSpan, heSpan, metaSpan);

      const actions = document.createElement("div");
      actions.className = "cache-actions";

      const speakBtn = document.createElement("button");
      speakBtn.type = "button";
      speakBtn.className = "mini-btn";
      speakBtn.textContent = "🔊";
      speakBtn.title = "השמע הגייה";
      speakBtn.addEventListener("click", () => speakWord(item.english));

      const toggleMasterBtn = document.createElement("button");
      toggleMasterBtn.type = "button";
      toggleMasterBtn.className = "mini-btn";
      toggleMasterBtn.textContent = item.mastered ? "↺" : "✓";
      toggleMasterBtn.title = item.mastered ? "החזר לתרגול" : "סמן כשולט";
      toggleMasterBtn.addEventListener("click", () => {
        item.mastered = !item.mastered;
        if (item.mastered) item.pinned = false;
        wordCache[item.id] = item;
        saveState({ wordCache });
        renderUI();
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "mini-btn";
      delBtn.textContent = "✕";
      delBtn.title = "הסר מה-Cache";
      delBtn.addEventListener("click", () => {
        delete wordCache[item.id];
        saveState({ wordCache });
        renderUI();
      });

      actions.append(speakBtn, toggleMasterBtn, delBtn);
      li.append(pair, actions);
      cacheList.appendChild(li);
    }
  }

  // Event handlers
  enabledToggle.addEventListener("change", () => {
    settings.enabled = enabledToggle.checked;
    saveState({ settings });
    showToast(settings.enabled ? "התוסף פעיל ✓" : "התוסף מושהה");
  });

  paceSlowerBtn.addEventListener("click", () => {
    settings = applyPaceCalibration(settings, "slower");
    saveState({ settings });
    renderUI();
    showToast(`הואט ל-${settings.targetLevel} (${Math.round(settings.density * 100)}%)`);
  });

  paceGoodBtn.addEventListener("click", () => {
    showToast("מעולה! שומרים על הקצב הנוכחי 👌");
  });

  paceFasterBtn.addEventListener("click", () => {
    settings = applyPaceCalibration(settings, "faster");
    saveState({ settings });
    renderUI();
    showToast(`הואץ ל-${settings.targetLevel} (${Math.round(settings.density * 100)}%)`);
  });

  levelPills.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-level]");
    if (!btn) return;
    settings.targetLevel = btn.dataset.level;
    saveState({ settings });
    renderUI();
  });

  let sliderSaveTimer = null;
  function saveSettingsDebounced() {
    clearTimeout(sliderSaveTimer);
    sliderSaveTimer = setTimeout(() => {
      saveState({ settings });
    }, 150);
  }

  densityRange.addEventListener("input", () => {
    const pct = Number(densityRange.value);
    densityVal.textContent = `${pct}%`;
    settings.density = +(pct / 100).toFixed(2);
    if (diglotStageBadge && typeof getDiglotStage === "function") {
      diglotStageBadge.textContent = getDiglotStage(settings.density).shortLabel;
    }
    saveSettingsDebounced();
  });

  autoModeToggle.addEventListener("change", () => {
    settings.autoMode = autoModeToggle.checked;
    if (settings.autoMode) {
      // Lock the currently chosen level & density as the user's starting point!
      settings.autoStartLevel = settings.targetLevel;
      settings.autoStartDensity = settings.density;
      autoState.windowExposures = 0;
      autoState.windowClicks = 0;
      autoState.lastReason = `נקבעה נקודת התחלה: ${settings.targetLevel} • ${Math.round(settings.density * 100)}%. המערכת תעלה בהדרגה בין כתבות.`;
      saveState({ settings, autoState });
      showToast("מצב אוטומטי הופעל ✓");
    } else {
      saveState({ settings });
      showToast("עברת למצב ידני");
    }
    renderUI();
  });

  setAutoStartBtn.addEventListener("click", () => {
    settings.targetLevel = settings.autoStartLevel || "B1";
    settings.density = settings.autoStartDensity || 0.12;
    autoState.windowExposures = 0;
    autoState.windowClicks = 0;
    autoState.lastReason = `אופס חזרה לנקודת ההתחלה (${settings.targetLevel} • ${Math.round(settings.density * 100)}%).`;
    saveState({ settings, autoState });
    renderUI();
    showToast("חזר לנקודת ההתחלה ↺");
  });

  contextWeightRange.addEventListener("input", () => {
    const pct = Number(contextWeightRange.value);
    contextWeightVal.textContent = `${pct}% הקשר`;
    settings.contextWeight = +(pct / 100).toFixed(2);
    saveSettingsDebounced();
  });

  skipMasteredToggle.addEventListener("change", () => {
    settings.skipMastered = skipMasteredToggle.checked;
    saveState({ settings });
  });

  aiReviewToggle.addEventListener("change", () => {
    settings.aiReview = aiReviewToggle.checked;
    saveState({ settings });
    renderAiStatus();
    showToast(settings.aiReview ? "בדיקת הקשר הופעלה ✓" : "בדיקת הקשר כובתה");
  });

  saveApiKeyBtn.addEventListener("click", async () => {
    const val = (geminiApiKeyInput.value || "").trim();
    geminiApiKey = val;
    if (!val) {
      settings.aiModelReadyAt = Date.now();
      saveState({ geminiApiKey: "", settings });
      renderAiStatus();
      showToast("מפתח הוסר — חוזר ל-Gemini Nano");
      return;
    }

    saveApiKeyBtn.disabled = true;
    aiStatus.style.color = "";
    aiStatus.textContent = "בודק את המפתח מול Gemini API...";
    const check = await sendBgMessage({ type: "lw-test-api-key", apiKey: val });
    saveApiKeyBtn.disabled = false;

    settings.aiModelReadyAt = Date.now();
    saveState({ geminiApiKey: val, settings });

    if (check && check.ok) {
      aiStatus.style.color = "#6ee7b7";
      aiStatus.textContent = `✓ המפתח תקין ועובד! (${check.model || "Gemini Flash"})`;
      showToast("המפתח אומת ונשמר ✓");
    } else {
      const errMsg = (check && check.error) || "חיבור נכשל";
      aiStatus.style.color = "#fca5a5";
      aiStatus.textContent = `⚠ המפתח נכשל: ${errMsg.slice(0, 75)}`;
      showToast("שגיאה בבדיקת המפתח");
    }
  });

  clearApiKeyBtn.addEventListener("click", () => {
    geminiApiKey = "";
    geminiApiKeyInput.value = "";
    settings.aiModelReadyAt = Date.now();
    saveState({ geminiApiKey: "", settings });
    renderAiStatus();
    showToast("המפתח נמחק");
  });

  // Model download must start from a user gesture (this click), not from the service worker
  aiDownloadBtn.addEventListener("click", async () => {
    if (typeof LanguageModel === "undefined") return;
    aiDownloadBtn.disabled = true;
    aiStatus.textContent = "מוריד את המודל... 0%";
    try {
      const session = await LanguageModel.create({
        ...AI_MODEL_OPTIONS,
        monitor(m) {
          m.addEventListener("downloadprogress", (e) => {
            aiStatus.textContent = `מוריד את המודל... ${Math.round(e.loaded * 100)}%`;
          });
        }
      });
      session.destroy();
      showToast("Gemini Nano מוכן ✓");
      // Re-render open pages so they start using the model (a changed value fires storage.onChanged)
      settings.aiModelReadyAt = Date.now();
      saveState({ settings });
    } catch (err) {
      aiStatus.textContent = `ההורדה נכשלה: ${(err && err.message) || err}`;
    } finally {
      aiDownloadBtn.disabled = false;
      renderAiStatus();
    }
  });

  pauseSiteBtn.addEventListener("click", () => {
    if (!activeHostname) return;
    const set = new Set(settings.pausedDomains || []);
    if (set.has(activeHostname)) {
      set.delete(activeHostname);
      showToast("הופעל מחדש באתר זה ✓");
    } else {
      set.add(activeHostname);
      showToast("מושהה באתר זה");
    }
    settings.pausedDomains = Array.from(set);
    saveState({ settings });
    renderUI();
  });

  clearCacheBtn.addEventListener("click", () => {
    wordCache = {};
    saveState({ wordCache });
    renderUI();
    showToast("ה-Cache אופס");
  });

  // Load active tab hostname + persisted state
  function loadInitial() {
    if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.query) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (tabs && tabs[0] && tabs[0].url) {
          try {
            activeHostname = new URL(tabs[0].url).hostname.toLowerCase();
          } catch (_) {
            activeHostname = "";
          }
        }
        fetchStorage();
      });
    } else {
      fetchStorage();
    }
  }

  function fetchStorage() {
    if (hasChromeStorage) {
      chrome.storage.local.get(
        {
          settings: DEFAULT_SETTINGS,
          wordCache: {},
          stats: { exposuresToday: 0, clicksToday: 0 },
          autoState: DEFAULT_AUTO_STATE || {},
          geminiApiKey: ""
        },
        (data) => {
          settings = { ...DEFAULT_SETTINGS, ...(data.settings || {}) };
          wordCache = data.wordCache || {};
          stats = data.stats || stats;
          autoState = { ...(DEFAULT_AUTO_STATE || {}), ...(data.autoState || {}) };
          geminiApiKey = (data.geminiApiKey || "").trim();
          geminiApiKeyInput.value = geminiApiKey;
          renderUI();
        }
      );
    } else {
      renderUI();
    }
  }

  loadInitial();
})();
