(() => {
  'use strict';

  const STORAGE_KEY = 'sanskrit_net_sadhana_v1';
  const QUOTA_STORAGE_KEY = 'sanskrit_net_quota_shield_v1';

  // অগ্রাধিকার অনুযায়ী ফলব্যাক মডেলের তালিকা (একটির ফ্রি কোটা শেষ হলে পরেরটি স্বয়ংক্রিয়ভাবে চলবে)
  const FALLBACK_MODELS = [
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite'
  ];

  // প্রতিটি (Key + Model) কম্বিনেশনের ব্লকড সময় এবং কুলডাউন ট্র্যাক করার স্টেট
  let quotaShield = {
    blockedMap: {},       // { "keyIdx::modelName": unblockTimestampMs }
    lastCallAt: 0,        // দ্রুত ডাবল-ক্লিক ঠেকানোর টাইমস্ট্যাম্প
    cooldownMs: 2500,     // ২.৫ সেকেন্ড ন্যূনতম কুলডাউন
    isBusy: false,        // একসাথে একাধিক রিকোয়েস্ট গিয়ে কোটা নষ্ট হওয়া আটকায়
    lastUsedModel: ''     // সর্বশেষ সফল মডেল ট্র্যাক করে
  };

  // Interface Localization (Bengali / Sanskrit)
  const I18N = {
    bn: {
      settings: 'API সেটিংস',
      syllabus_tree: 'সম্পূর্ণ সিলেবাস (১০ ইউনিট)',
      deep_study_title: 'गहन अध्ययन / গভীর পাঠ ও তুলনামূলক ছক',
      tabs: { study: 'গভীর পাঠ', mcq: 'অফুরন্ত MCQ', cbt: 'NTA মক টেস্ট', analytics: 'অ্যানালিটিক্স' },
      langBtn: 'संस्कृतम्'
    },
    sa: {
      settings: 'API व्यवस्था',
      syllabus_tree: 'सम्पूर्णः पाठ्यक्रमः (१० भागाः)',
      deep_study_title: 'गहनम् अध्ययनं तुलनात्मककोष्ठकं च',
      tabs: { study: 'गहनपाठः', mcq: 'अनन्त-प्रश्नाः', cbt: 'NTA परीक्षा', analytics: 'विश्लेषणम्' },
      langBtn: 'বাংলা'
    }
  };

  // Persistent Application State
  let state = {
    apiKey: '',
    model: 'gemini-2.5-flash', // স্থিতিশীল ও উচ্চতর ফ্রি কোটার ডিফল্ট মডেল
    lang: 'bn',
    theme: 'light',
    activeTab: 'study',
    activeUnitId: 'u2',
    activeSubunitId: 'u2_2',
    notesCache: {},          // { subunitId: noteObj }
    generatedMcqs: [],       // All loaded/generated MCQs
    bookmarks: [],           // Array of question IDs
    recentConcepts: [],      // Memory buffer (last 20 tested concepts to prevent repetition)
    stats: {
      totalAttempted: 0,
      totalCorrect: 0,
      subunitStats: {}       // { subunitId: { attempted: 0, correct: 0 } }
    }
  };

  let syllabusData = null;

  // CBT Exam Runtime State
  let cbt = {
    active: false,
    questions: [],
    currentIndex: 0,
    answers: {},             // { index: 'A'|'B'|'C'|'D' }
    status: {},              // { index: 'not_visited'|'not_answered'|'answered'|'marked'|'answered_marked' }
    negativeMarking: false,
    secondsLeft: 0,
    timerId: null
  };

  // DOM Helper
  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function showToast(msg, duration = 3800) {
    const box = $('toastBox');
    if (!box) return;
    box.textContent = msg;
    box.classList.remove('hidden');
    clearTimeout(box._timer);
    box._timer = setTimeout(() => box.classList.add('hidden'), duration);
  }

  // confirm() ছাড়াই নিরাপদ দুই-ক্লিক নিশ্চিতকরণ হেল্পার
  function isDoubleClickConfirmed(buttonEl, warningMsg) {
    if (!buttonEl) return true;
    const now = Date.now();
    const armedUntil = Number(buttonEl.dataset.confirmUntil || 0);
    if (armedUntil > now) {
      delete buttonEl.dataset.confirmUntil;
      return true;
    }
    buttonEl.dataset.confirmUntil = String(now + 4500);
    showToast(warningMsg, 4000);
    return false;
  }

  // ==================== কোটা সুরক্ষা হেল্পার ফাংশনসমূহ ====================

  /**
   * LocalStorage থেকে কোন কোন মডেলের কোটা সাময়িকভাবে ব্লক আছে তা লোড করে
   */
  function loadQuotaShield() {
    try {
      const saved = JSON.parse(localStorage.getItem(QUOTA_STORAGE_KEY));
      if (saved && saved.blockedMap) {
        const now = Date.now();
        const activeBlocks = {};
        // যেসব মডেলের বিরতির সময় শেষ হয়ে গেছে সেগুলো বাদ দেওয়া হচ্ছে
        Object.entries(saved.blockedMap).forEach(([k, unblockAt]) => {
          if (unblockAt > now) activeBlocks[k] = unblockAt;
        });
        quotaShield.blockedMap = activeBlocks;
      }
    } catch (e) {
      quotaShield.blockedMap = {};
    }
  }

  function saveQuotaShield() {
    try {
      localStorage.setItem(QUOTA_STORAGE_KEY, JSON.stringify({
        blockedMap: quotaShield.blockedMap
      }));
    } catch (e) {
      console.warn('Quota state save skipped:', e);
    }
  }

  function resetQuotaShield() {
    quotaShield.blockedMap = {};
    try {
      localStorage.removeItem(QUOTA_STORAGE_KEY);
    } catch (e) {}
  }

  /**
   * গুগলের 429 এরর মেসেজ (যেমন: "Please retry in 17h55m22.44s.") থেকে সেকেন্ড বের করে
   */
  function parseRetrySeconds(errorMessage = '') {
    const match = String(errorMessage).match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
    if (match && (match[1] || match[2] || match[3])) {
      const hours = parseInt(match[1] || '0', 10);
      const mins = parseInt(match[2] || '0', 10);
      const secs = Math.ceil(parseFloat(match[3] || '0'));
      return Math.max(10, (hours * 3600) + (mins * 60) + secs);
    }
    return 3600; // সময় উল্লেখ না থাকলে ডিফল্ট ১ ঘণ্টা
  }

  /**
   * সেকেন্ডকে সহজ বাংলা সময়ে রূপান্তর করে (উদাহরণ: ১৭ ঘণ্টা ৫৫ মিনিট)
   */
  function formatBengaliDuration(totalSeconds) {
    const sec = Math.max(1, Math.ceil(totalSeconds));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const parts = [];
    if (h > 0) parts.push(`${h} ঘণ্টা`);
    if (m > 0) parts.push(`${m} মিনিট`);
    if (h === 0 && s > 0) parts.push(`${s} সেকেন্ড`);
    return parts.join(' ') || 'কয়েক সেকেন্ড';
  }

  /**
   * ব্যবহারকারীর দেওয়া API Key স্ট্রিং থেকে একাধিক Key আলাদা করে (কমা দিয়ে দেওয়া থাকলে)
   */
  function getApiKeysList() {
    return String(state.apiKey || '')
      .split(/[\n,]+/)
      .map((k) => k.trim())
      .filter((k) => k.length > 10);
  }

  /**
   * বর্তমান সিলেক্ট করা মডেল প্রথমে রেখে ডুপ্লিকেটমুক্ত ফলব্যাক চেইন তৈরি করে
   */
  function getOrderedModelList() {
    const list = [];
    if (state.model && state.model.trim()) {
      list.push(state.model.trim());
    }
    FALLBACK_MODELS.forEach((m) => {
      if (!list.includes(m)) list.push(m);
    });
    return list;
  }

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (saved) state = { ...state, ...saved, stats: { ...state.stats, ...(saved.stats || {}) } };
      // পুরনো বা অচল মডেল (যেমন gemini-3.8-flash) সেভ থাকলে স্বয়ংক্রিয়ভাবে gemini-2.5-flash-এ আপগ্রেড করা
      if (!state.model || state.model === 'gemini-3.8-flash') {
        state.model = 'gemini-2.5-flash';
      }
    } catch (e) {
      console.warn('State restore skipped:', e);
    }
    loadQuotaShield();
  }

  function saveState() {
    try {
      // Keep generated MCQ cache lightweight (max 100 latest + bookmarked)
      const bookmarkedSet = new Set(state.bookmarks);
      const trimmed = state.generatedMcqs.filter((q, idx) => idx < 100 || bookmarkedSet.has(q.id));
      const toSave = { ...state, generatedMcqs: trimmed };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(toSave));
    } catch (e) {
      console.warn('Storage quota warning:', e);
    }
    updateHeaderBadges();
  }

  function applyTheme() {
    document.documentElement.classList.toggle('dark', state.theme === 'dark');
    $('themeIcon').textContent = state.theme === 'dark' ? '☀️' : '🌙';
  }

  function applyLanguage() {
    const dict = I18N[state.lang] || I18N.bn;
    $('btnLangToggle').textContent = dict.langBtn;
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (dict[key]) el.textContent = dict[key];
    });
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      const tab = btn.getAttribute('data-tab');
      if (dict.tabs[tab]) btn.textContent = dict.tabs[tab];
    });
  }

  function updateHeaderBadges() {
    const dot = $('apiStatusDot');
    if (getApiKeysList().length > 0) {
      dot.className = 'w-2 h-2 rounded-full bg-emerald-500';
    } else {
      dot.className = 'w-2 h-2 rounded-full bg-rose-500';
    }
    $('sidebarSolvedBadge').textContent = `${state.stats.totalAttempted} প্রশ্ন`;
    $('memoryBufferBadge').textContent = `মেমোরি বাফার: ${state.recentConcepts.length}টি টপিক সংরক্ষিত`;
  }

  function getActiveUnitAndSubunit() {
    if (!syllabusData) return { unit: null, subunit: null };
    const unit = syllabusData.units.find((u) => u.id === state.activeUnitId) || syllabusData.units[0];
    const subunit = unit.subunits.find((s) => s.id === state.activeSubunitId) || unit.subunits[0];
    return { unit, subunit };
  }

  // ==================== SYLLABUS TREE ====================
  function renderSyllabusTree(filterText = '') {
    const container = $('syllabusTree');
    if (!syllabusData) return;
    const q = filterText.trim().toLowerCase();
    container.innerHTML = '';

    syllabusData.units.forEach((unit) => {
      const matchingSubs = unit.subunits.filter((s) =>
        !q ||
        s.title_sa.toLowerCase().includes(q) ||
        s.title_bn.toLowerCase().includes(q) ||
        unit.title_sa.toLowerCase().includes(q) ||
        unit.title_bn.toLowerCase().includes(q)
      );
      if (q && matchingSubs.length === 0) return;

      const isUnitOpen = q.length > 0 || unit.id === state.activeUnitId;
      const details = document.createElement('details');
      details.open = isUnitOpen;
      details.className = 'group rounded-xl border border-slate-200/80 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40 overflow-hidden';

      const summary = document.createElement('summary');
      summary.className = 'cursor-pointer list-none px-3 py-2.5 flex items-start justify-between gap-2 hover:bg-slate-100 dark:hover:bg-slate-800/70 transition';
      summary.innerHTML = `
        <div class="min-w-0">
          <div class="text-[10px] font-bold uppercase text-saffron-600 dark:text-amber-400">Unit ${unit.number}</div>
          <div class="text-xs font-semibold sanskrit-text leading-snug text-slate-800 dark:text-slate-100">${escapeHtml(unit.title_sa)}</div>
          <div class="text-[11px] text-slate-500 dark:text-slate-400 truncate">${escapeHtml(unit.title_bn)}</div>
        </div>
        <span class="text-slate-400 text-xs mt-1 transition-transform group-open:rotate-90">▸</span>
      `;
      details.appendChild(summary);

      const subWrap = document.createElement('div');
      subWrap.className = 'px-2 pb-2 space-y-1';

      matchingSubs.forEach((sub) => {
        const isActive = sub.id === state.activeSubunitId;
        const st = state.stats.subunitStats[sub.id];
        let dotColor = 'bg-slate-300 dark:bg-slate-700';
        if (st && st.attempted > 0) {
          const pct = (st.correct / st.attempted) * 100;
          dotColor = pct >= 70 ? 'bg-emerald-500' : pct >= 50 ? 'bg-amber-500' : 'bg-rose-500';
        }

        const btn = document.createElement('button');
        btn.className = `w-full text-left px-2.5 py-2 rounded-lg text-xs flex items-start gap-2 transition ${
          isActive
            ? 'bg-saffron-500 text-white font-semibold shadow-sm'
            : 'hover:bg-slate-200/60 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-300'
        }`;
        btn.innerHTML = `
          <span class="w-2 h-2 rounded-full mt-1.5 shrink-0 ${isActive ? 'bg-white' : dotColor}"></span>
          <span class="leading-snug">${escapeHtml(sub.title_bn)}</span>
        `;
        btn.addEventListener('click', () => {
          state.activeUnitId = unit.id;
          state.activeSubunitId = sub.id;
          saveState();
          updateTopicHeader();
          renderSyllabusTree($('syllabusSearch').value);
          renderStudyNotes();
          renderMcqFeed();
          closeMobileSidebar();
        });
        subWrap.appendChild(btn);
      });

      details.appendChild(subWrap);
      container.appendChild(details);
    });
  }

  function updateTopicHeader() {
    const { unit, subunit } = getActiveUnitAndSubunit();
    if (!unit || !subunit) return;
    $('activeUnitBadge').textContent = `Unit ${unit.number} • ${unit.title_bn}`;
    $('activeSubunitTitle').textContent = subunit.title_sa;
    $('activeSubunitBn').textContent = subunit.title_bn;
  }

  // ==================== GEMINI AI CONNECTOR (429 কোটা সুরক্ষাসহ) ====================
  async function callGeminiAPI(promptText, expectJson = true) {
    const apiKeys = getApiKeysList();
    if (apiKeys.length === 0) {
      openSettingsModal();
      throw new Error('অটোমেশনের জন্য অনুগ্রহ করে সেটিংসে আপনার ফ্রি Gemini API Key বসান।');
    }

    // ০. আগের কোনো AI রিকোয়েস্ট চালু থাকলে নতুন কল আটকে কোটা বাঁচানো
    if (quotaShield.isBusy) {
      throw new Error('আগের AI রিকোয়েস্টটি এখনো চলছে। অনুগ্রহ করে কয়েক সেকেন্ড অপেক্ষা করুন।');
    }

    // ১. কুলডাউন চেক (ভুল করে পরপর একাধিক ক্লিক করে কোটা নষ্ট হওয়া আটকায়)
    const elapsed = Date.now() - quotaShield.lastCallAt;
    if (elapsed < quotaShield.cooldownMs) {
      const waitSec = Math.ceil((quotaShield.cooldownMs - elapsed) / 1000);
      throw new Error(`কোটা সুরক্ষার জন্য ${waitSec} সেকেন্ড অপেক্ষা করে আবার ক্লিক করুন।`);
    }
    quotaShield.lastCallAt = Date.now();
    quotaShield.isBusy = true;

    const candidateModels = getOrderedModelList();
    const now = Date.now();
    let shortestWaitSec = Infinity;
    let sawQuotaError = false;
    let lastNonQuotaError = null;

    const body = {
      contents: [{ role: 'user', parts: [{ text: promptText }] }],
      generationConfig: {
        temperature: 0.75,
        ...(expectJson ? { responseMimeType: 'application/json' } : {})
      }
    };

    try {
      // ২. প্রতিটি মডেল ও প্রতিটি API Key পর্যায়ক্রমে চেষ্টা করা (অটোমেটিক ফলব্যাক)
      for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
        const modelName = candidateModels[mIdx];

        for (let kIdx = 0; kIdx < apiKeys.length; kIdx++) {
          const key = apiKeys[kIdx];
          const blockKey = `${kIdx}::${modelName}`;

          // এই (Key + Model) আগে থেকেই 429 ব্লকে থাকলে অযথা রিকোয়েস্ট না পাঠিয়ে স্কিপ করবে
          const blockedUntil = quotaShield.blockedMap[blockKey] || 0;
          if (blockedUntil > now) {
            sawQuotaError = true;
            const remSec = Math.ceil((blockedUntil - now) / 1000);
            if (remSec < shortestWaitSec) shortestWaitSec = remSec;
            continue;
          }

          const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(key)}`;

          try {
            const res = await fetch(endpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body)
            });

            const data = await res.json().catch(() => ({}));

            if (!res.ok) {
              const rawMsg = data?.error?.message || `HTTP ${res.status}`;
              const lowerMsg = rawMsg.toLowerCase();

              // 429 বা Quota Exceeded ত্রুটি শনাক্তকরণ
              const isQuotaError =
                res.status === 429 ||
                lowerMsg.includes('quota') ||
                lowerMsg.includes('rate-limit') ||
                lowerMsg.includes('rate limit') ||
                lowerMsg.includes('resource_exhausted');

              if (isQuotaError) {
                sawQuotaError = true;
                const retrySec = parseRetrySeconds(rawMsg);
                if (retrySec < shortestWaitSec) shortestWaitSec = retrySec;

                // এই মডেলটিকে নির্দিষ্ট সময়ের জন্য ব্লক লিস্টে সংরক্ষণ করা
                quotaShield.blockedMap[blockKey] = Date.now() + (retrySec * 1000);
                saveQuotaShield();

                console.warn(`[QuotaShield] ${modelName} (Key #${kIdx + 1}) এর কোটা শেষ। পরের অপশনে সুইচ হচ্ছে...`);
                continue; // পরবর্তী Key বা ফলব্যাক মডেলে যাবে
              }

              // মডেলটি খুঁজে না পাওয়া গেলে বা বন্ধ হয়ে গেলে (404 / 400 model not found) পরের মডেলে সুইচ করবে
              if (res.status === 404 || lowerMsg.includes('not found') || lowerMsg.includes('not supported')) {
                console.warn(`[QuotaShield] ${modelName} পাওয়া যায়নি, পরের মডেলে সুইচ হচ্ছে...`);
                break; // এই মডেলের বাকি Key বাদ দিয়ে পরের মডেলে যাবে
              }

              // API Key ভুল হলে (400/403 API key invalid)
              if (res.status === 403 || lowerMsg.includes('api key not valid')) {
                lastNonQuotaError = 'আপনার দেওয়া API Key-টি সঠিক নয়। অনুগ্রহ করে সেটিংস যাচাই করুন।';
                continue;
              }

              lastNonQuotaError = `Gemini API ত্রুটি: ${rawMsg}`;
              continue;
            }

            // সফল উত্তর প্রক্রিয়াকরণ
            const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (!rawText) {
              lastNonQuotaError = 'AI থেকে কোনো উত্তর পাওয়া যায়নি। আবার চেষ্টা করুন।';
              continue;
            }

            quotaShield.lastUsedModel = modelName;

            if (!expectJson) return rawText;

            // JSON মার্কডাউন ফেন্স নিরাপদভাবে পরিষ্কার করে পার্স করা
            const cleaned = rawText
              .replace(/^```json\s*/i, '')
              .replace(/^```\s*/i, '')
              .replace(/```\s*$/i, '')
              .trim();
            return JSON.parse(cleaned);

          } catch (networkOrParseErr) {
            // JSON পার্সিং বা নেটওয়ার্ক এরর হলে পরের মডেলে চেষ্টা করার সুযোগ দেওয়া
            console.warn(`[QuotaShield] ${modelName} ব্যর্থ:`, networkOrParseErr);
            lastNonQuotaError = networkOrParseErr.message || 'নেটওয়ার্ক সংযোগে সমস্যা হয়েছে।';
          }
        }
      }

      // ৩. সব ফলব্যাক মডেল ও API Key-এর কোটা পূর্ণ হয়ে গেলে পরিষ্কার বাংলা বার্তা দেখানো
      if (sawQuotaError) {
        const waitText = Number.isFinite(shortestWaitSec)
          ? formatBengaliDuration(shortestWaitSec)
          : 'কিছু সময়';
        throw new Error(
          `⏳ আজকের ফ্রি API কোটা পূর্ণ হয়েছে (সব ফলব্যাক মডেল চেষ্টা করা হয়েছে)। অনুগ্রহ করে ${waitText} পর আবার চেষ্টা করুন, অথবা API সেটিংসে নতুন (বা কমা দিয়ে একাধিক) API Key যোগ করুন।`
        );
      }

      throw new Error(lastNonQuotaError || 'Gemini API থেকে উত্তর আনতে সমস্যা হয়েছে। ইন্টারনেট ও API Key যাচাই করুন।');
    } finally {
      quotaShield.isBusy = false;
    }
  }

  // ==================== DEEP STUDY MODULE ====================
  function renderStudySkeleton() {
    $('studyNotesContainer').innerHTML = `
      <div class="p-6 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-4">
        <div class="h-6 w-2/3 rounded skeleton"></div>
        <div class="h-4 w-full rounded skeleton"></div>
        <div class="h-4 w-5/6 rounded skeleton"></div>
        <div class="h-28 w-full rounded-xl skeleton"></div>
        <div class="h-36 w-full rounded-xl skeleton"></div>
      </div>
    `;
  }

  function renderStudyNotes() {
    const { subunit } = getActiveUnitAndSubunit();
    if (!subunit) return;
    const note = state.notesCache[subunit.id] || syllabusData?.starter_notes?.[subunit.id];
    const container = $('studyNotesContainer');

    if (!note) {
      container.innerHTML = `
        <div class="p-8 rounded-2xl bg-white dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-700 text-center space-y-3">
          <div class="text-3xl">📜</div>
          <h4 class="font-bold text-base">এই উপবিভাগের গভীর নোটস এখনো তৈরি হয়নি</h4>
          <p class="text-xs text-slate-500 max-w-md mx-auto">নিচের বাটনে ক্লিক করলেই NTA UGC NET-JRF মানদণ্ড অনুযায়ী মূল শ্লোক/সূত্র, তুলনামূলক ছক ও পরীক্ষার সম্ভাব্য ফাঁদসহ গভীর পাঠ তৈরি হয়ে যাবে।</p>
          <button id="btnInlineGenNote" class="px-5 py-2.5 rounded-xl text-xs font-bold bg-saffron-500 hover:bg-saffron-600 text-white shadow">✨ AI দিয়ে গভীর নোটস তৈরি করুন</button>
        </div>
      `;
      $('btnInlineGenNote')?.addEventListener('click', () => generateDeepNotes(false));
      return;
    }

    const quotesHtml = (note.key_quotes || []).map((q) => `
      <div class="p-3.5 rounded-xl bg-amber-50/70 dark:bg-amber-950/30 border-l-4 border-saffron-500 space-y-1">
        <p class="sanskrit-text font-semibold text-sm text-slate-900 dark:text-amber-100">${escapeHtml(q.quote)}</p>
        <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span class="text-slate-600 dark:text-slate-300">${escapeHtml(q.meaning)}</span>
          <span class="px-2 py-0.5 rounded bg-white dark:bg-slate-800 text-[11px] font-semibold text-saffron-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800">${escapeHtml(q.source)}</span>
        </div>
      </div>
    `).join('');

    let tableHtml = '';
    if (note.comparative_table && Array.isArray(note.comparative_table.headers)) {
      const ths = note.comparative_table.headers.map((h) => `<th class="px-3 py-2 text-left text-xs font-bold bg-slate-100 dark:bg-slate-800 border-b border-slate-200 dark:border-slate-700">${escapeHtml(h)}</th>`).join('');
      const trs = (note.comparative_table.rows || []).map((row) =>
        `<tr class="border-b border-slate-100 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40">${
          row.map((cell) => `<td class="px-3 py-2 text-xs sanskrit-text">${escapeHtml(cell)}</td>`).join('')
        }</tr>`
      ).join('');
      tableHtml = `
        <div class="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-3">
          <h4 class="font-bold text-sm flex items-center gap-2">📊 তুলনামূলক ছক (Comparative Matrix)</h4>
          <div class="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table class="w-full border-collapse">${`<thead><tr>${ths}</tr></thead><tbody>${trs}</tbody>`}</table>
          </div>
        </div>
      `;
    }

    const trapsHtml = (note.exam_traps || []).map((t) => `
      <li class="flex items-start gap-2 text-xs leading-relaxed">
        <span class="text-rose-500 font-bold mt-0.5">⚠</span>
        <span>${escapeHtml(t)}</span>
      </li>
    `).join('');

    container.innerHTML = `
      <div class="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-3">
        <h3 class="text-lg font-bold sanskrit-text text-saffron-700 dark:text-amber-400">${escapeHtml(note.title)}</h3>
        <p class="text-sm leading-relaxed text-slate-700 dark:text-slate-200">${escapeHtml(note.context)}</p>
      </div>

      <div class="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-3">
        <h4 class="font-bold text-sm">📌 গুরুত্বপূর্ণ মূল সূত্র / শ্লোক / মন্ত্র ও উৎস</h4>
        <div class="space-y-2.5">${quotesHtml}</div>
      </div>

      ${tableHtml}

      <div class="p-5 rounded-2xl bg-rose-50/60 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-900/60 space-y-2.5">
        <h4 class="font-bold text-sm text-rose-700 dark:text-rose-300">🎯 NTA NET-JRF High-Yield Exam Traps (বিশেষ সতর্কতা)</h4>
        <ul class="space-y-2">${trapsHtml}</ul>
      </div>
    `;
  }

  async function generateDeepNotes(forceRefresh = false) {
    const { unit, subunit } = getActiveUnitAndSubunit();
    if (!unit || !subunit) return;
    // আগে থেকে ক্যাশ অথবা syllabus.json-এর starter_notes থাকলে অযথা API কোটা খরচ না করা
    if (!forceRefresh && (state.notesCache[subunit.id] || syllabusData?.starter_notes?.[subunit.id])) {
      renderStudyNotes();
      showToast('এই উপবিভাগের নোটস আগে থেকেই সংরক্ষিত আছে (API কোটা বাঁচানো হয়েছে)।', 3200);
      return;
    }

    renderStudySkeleton();
    const prompt = `
You are an acclaimed Professor of Sanskrit and Chief Examiner for NTA UGC NET-JRF & WB SET (Code 25).
Create deeply researched, exam-oriented study notes for:
Unit ${unit.number}: ${unit.title_sa}
Sub-unit: ${subunit.title_sa} (${subunit.title_bn})

Return ONLY a valid JSON object with these exact keys:
{
  "title": "Concise Sanskrit + Bengali title",
  "context": "Rich, high-density academic summary in Bengali with exact Sanskrit technical terms (120-180 words).",
  "key_quotes": [
    { "quote": "Exact authentic Sanskrit mantra/sutra/shloka/karika in Devanagari", "source": "Exact text, chapter/mandala & verse number", "meaning": "Crisp Bengali exam-focused explanation" }
  ],
  "comparative_table": {
    "headers": ["Column 1", "Column 2", "Column 3", "Column 4"],
    "rows": [["...", "...", "...", "..."]]
  },
  "exam_traps": [
    "3 to 5 specific high-yield NET-JRF traps, exceptions, or confusing distinctions in Bengali"
  ]
}
Include 4-5 key_quotes and 4-6 comparative_table rows. Never fabricate textual citations.
    `;

    try {
      const result = await callGeminiAPI(prompt, true);
      state.notesCache[subunit.id] = result;
      saveState();
      renderStudyNotes();
      const viaFallback = quotaShield.lastUsedModel && quotaShield.lastUsedModel !== state.model;
      showToast(
        viaFallback
          ? `⚡ ফলব্যাক মডেল (${quotaShield.lastUsedModel}) দিয়ে গভীর পাঠ তৈরি ও সংরক্ষিত হয়েছে!`
          : 'গভীর পাঠ সফলভাবে তৈরি ও সংরক্ষিত হয়েছে!',
        4200
      );
    } catch (err) {
      showToast(err.message, 6000);
      renderStudyNotes();
    }
  }

  // ==================== INFINITE TOUGH MCQ ENGINE ====================
  async function fetchFreshMcqs({ unit, subunit, count = 5, difficulty = 'JRF', pattern = 'MIXED', customFocus = '' }) {
    const avoidList = state.recentConcepts.slice(-20).join(', ') || 'None';
    const patternInstruction = pattern === 'MIXED'
      ? 'Strictly mix Assertion-Reason (अभिकथन-तर्क), Match List-I with List-II (सुमेलनम्), Statement-I & Statement-II, Chronological/Textual Sequence (कालक्रमः), and Multi-Statement Combination (e.g., केवलम् A तथा C). Avoid simple one-line recall questions.'
      : `Focus strictly on the NTA pattern: ${pattern}.`;

    const scopeText = customFocus
      ? customFocus
      : `Unit ${unit.number}: ${unit.title_sa} | Sub-unit: ${subunit.title_sa}`;

    const prompt = `
You are an NTA UGC NET-JRF Sanskrit (Code 25) Chief Paper Setter.
Generate ${count} brand-new, ultra-challenging, non-repeating MCQs strictly from:
${scopeText}
Difficulty Level: ${difficulty}
${patternInstruction}
Avoid repeating these recently tested concept tags: [${avoidList}]

Rules:
1. Question stem, list/statements, and all 4 options MUST be in pure academic Sanskrit (Devanagari).
2. Explanations MUST be in clear Bengali with exact original Sanskrit textual proofs (प्रमाणाणि).
3. Distractors must be subtle scholarly traps from the same Shastra.
4. Output strictly a valid JSON array of ${count} objects, each with exact keys:
[
  {
    "type": "अभिकथन-तर्क / सुमेलनम् / कथनम्-I एवं II / कालक्रमः / बहुविकल्पीय संयोजनम्",
    "difficulty": "${difficulty}",
    "question_sanskrit": "Main Sanskrit instruction/question",
    "list_or_statements": ["Line 1", "Line 2", "Line 3", "Line 4"],
    "options": { "A": "...", "B": "...", "C": "...", "D": "..." },
    "correct_option": "A",
    "source_reference": "Exact Grantha, Adhyaya/Mandala, Sutra/Verse",
    "explanation_bengali": "Detailed Bengali explanation with Sanskrit proof explaining why right is right and traps are wrong",
    "concept_tag": "unique_short_english_snake_case_tag"
  }
]
    `;

    const arr = await callGeminiAPI(prompt, true);
    if (!Array.isArray(arr)) throw new Error('অপ্রত্যাশিত JSON ফরম্যাট। অনুগ্রহ করে আবার চেষ্টা করুন।');

    const timestamp = Date.now();
    return arr.map((item, idx) => {
      const normalizedOptions = Array.isArray(item.options)
        ? { A: item.options[0], B: item.options[1], C: item.options[2], D: item.options[3] }
        : (item.options || { A: '', B: '', C: '', D: '' });

      const tag = item.concept_tag || `concept_${timestamp}_${idx}`;
      if (!state.recentConcepts.includes(tag)) {
        state.recentConcepts.push(tag);
        if (state.recentConcepts.length > 40) state.recentConcepts.shift();
      }

      return {
        id: `ai_${timestamp}_${idx}`,
        unit_id: unit ? unit.id : 'mixed',
        subunit_id: subunit ? subunit.id : 'mixed',
        type: item.type || 'NTA JRF MCQ',
        difficulty: item.difficulty || difficulty,
        question_sanskrit: item.question_sanskrit || '',
        list_or_statements: Array.isArray(item.list_or_statements)
          ? item.list_or_statements
          : (item.list_or_statements ? [String(item.list_or_statements)] : []),
        options: normalizedOptions,
        correct_option: String(item.correct_option || 'A').trim().toUpperCase().charAt(0),
        source_reference: item.source_reference || 'प्रामाणिक संस्कृत ग्रन्थ',
        explanation_bengali: item.explanation_bengali || '',
        concept_tag: tag,
        userSelected: null
      };
    });
  }

  function renderMcqSkeleton() {
    $('mcqFeedContainer').innerHTML = [1, 2].map(() => `
      <div class="p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-3">
        <div class="h-4 w-1/3 rounded skeleton"></div>
        <div class="h-5 w-full rounded skeleton"></div>
        <div class="h-20 w-full rounded-xl skeleton"></div>
        <div class="grid sm:grid-cols-2 gap-2">
          <div class="h-10 rounded-xl skeleton"></div>
          <div class="h-10 rounded-xl skeleton"></div>
        </div>
      </div>
    `).join('');
  }

  function recordAnswerStat(q, isCorrect) {
    state.stats.totalAttempted += 1;
    if (isCorrect) state.stats.totalCorrect += 1;
    const subId = q.subunit_id;
    if (subId && subId !== 'mixed') {
      if (!state.stats.subunitStats[subId]) {
        state.stats.subunitStats[subId] = { attempted: 0, correct: 0 };
      }
      state.stats.subunitStats[subId].attempted += 1;
      if (isCorrect) state.stats.subunitStats[subId].correct += 1;
    }
    saveState();
    renderSyllabusTree($('syllabusSearch').value);
  }

  function renderMcqFeed() {
    const container = $('mcqFeedContainer');
    const bookmarkedOnly = $('chkBookmarkedOnly').checked;
    const { subunit } = getActiveUnitAndSubunit();

    let list = state.generatedMcqs;
    if (bookmarkedOnly) {
      const bmSet = new Set(state.bookmarks);
      list = list.filter((q) => bmSet.has(q.id));
    } else if (subunit) {
      const subSpecific = list.filter((q) => q.subunit_id === subunit.id);
      if (subSpecific.length > 0) list = subSpecific;
    }

    if (list.length === 0) {
      container.innerHTML = `
        <div class="p-8 rounded-2xl bg-white dark:bg-slate-900 border border-dashed border-slate-300 dark:border-slate-700 text-center space-y-2">
          <p class="font-bold text-sm">কোনো প্রশ্ন পাওয়া যায়নি</p>
          <p class="text-xs text-slate-500">উপরের "অফুরন্ত প্রশ্ন তৈরি করুন" বাটনে ক্লিক করে নতুন কঠিনতম প্রশ্ন তৈরি করুন।</p>
        </div>
      `;
      return;
    }

    container.innerHTML = '';
    list.forEach((q, idx) => {
      const isBookmarked = state.bookmarks.includes(q.id);
      const answered = q.userSelected !== null && q.userSelected !== undefined;
      const card = document.createElement('article');
      card.className = 'p-5 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm space-y-3.5';

      const statementsHtml = (q.list_or_statements && q.list_or_statements.length)
        ? `<div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950/70 border border-slate-200/80 dark:border-slate-800 space-y-1.5 sanskrit-text text-sm">
            ${q.list_or_statements.map((line) => `<p>${escapeHtml(line)}</p>`).join('')}
           </div>`
        : '';

      const diffBadgeColor = q.difficulty === 'Extreme'
        ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
        : 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300';

      card.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-xs font-bold text-slate-400">#${idx + 1}</span>
            <span class="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 sanskrit-text">${escapeHtml(q.type)}</span>
            <span class="px-2 py-0.5 rounded-full text-[11px] font-bold ${diffBadgeColor}">${escapeHtml(q.difficulty)}</span>
          </div>
          <button class="btn-bookmark text-xs px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800">
            ${isBookmarked ? '★ বুকমার্কড' : '☆ বুকমার্ক'}
          </button>
        </div>

        <h4 class="sanskrit-text font-semibold text-[15px] text-slate-900 dark:text-white">${escapeHtml(q.question_sanskrit)}</h4>
        ${statementsHtml}

        <div class="grid sm:grid-cols-2 gap-2.5 options-grid"></div>

        <div class="explanation-box ${answered ? '' : 'hidden'} p-4 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900/60 space-y-1.5 text-xs">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-bold text-emerald-800 dark:text-emerald-300">সঠিক উত্তর: (${escapeHtml(q.correct_option)})</span>
            <span class="px-2 py-0.5 rounded bg-white dark:bg-slate-900 font-semibold text-saffron-700 dark:text-amber-300 border border-emerald-200 dark:border-emerald-800 sanskrit-text">📚 ${escapeHtml(q.source_reference)}</span>
          </div>
          <p class="leading-relaxed text-slate-700 dark:text-slate-200">${escapeHtml(q.explanation_bengali)}</p>
        </div>
      `;

      const optionsGrid = card.querySelector('.options-grid');
      ['A', 'B', 'C', 'D'].forEach((key) => {
        const optBtn = document.createElement('button');
        let style = 'border-slate-200 dark:border-slate-700 hover:border-saffron-500 bg-white dark:bg-slate-900';
        if (answered) {
          if (key === q.correct_option) {
            style = 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-900 dark:text-emerald-200 font-semibold';
          } else if (key === q.userSelected && key !== q.correct_option) {
            style = 'border-rose-500 bg-rose-50 dark:bg-rose-950/50 text-rose-900 dark:text-rose-200';
          } else {
            style = 'border-slate-200 dark:border-slate-800 opacity-60';
          }
        }
        optBtn.className = `text-left p-3 rounded-xl border text-xs sm:text-sm sanskrit-text flex items-start gap-2 transition ${style}`;
        optBtn.disabled = answered;
        optBtn.innerHTML = `<span class="font-bold shrink-0">(${key})</span><span>${escapeHtml(q.options[key] || '')}</span>`;
        optBtn.addEventListener('click', () => {
          q.userSelected = key;
          recordAnswerStat(q, key === q.correct_option);
          renderMcqFeed();
        });
        optionsGrid.appendChild(optBtn);
      });

      card.querySelector('.btn-bookmark').addEventListener('click', () => {
        const pos = state.bookmarks.indexOf(q.id);
        if (pos === -1) state.bookmarks.push(q.id);
        else state.bookmarks.splice(pos, 1);
        saveState();
        renderMcqFeed();
      });

      container.appendChild(card);
    });
  }

  async function handleGenerateMcqs() {
    const { unit, subunit } = getActiveUnitAndSubunit();
    const count = parseInt($('mcqCount').value, 10) || 5;
    const difficulty = $('mcqDifficulty').value;
    const pattern = $('mcqPattern').value;

    renderMcqSkeleton();
    try {
      const fresh = await fetchFreshMcqs({ unit, subunit, count, difficulty, pattern });
      state.generatedMcqs = [...fresh, ...state.generatedMcqs];
      saveState();
      $('chkBookmarkedOnly').checked = false;
      renderMcqFeed();
      const viaFallback = quotaShield.lastUsedModel && quotaShield.lastUsedModel !== state.model;
      showToast(
        viaFallback
          ? `⚡ ফলব্যাক মডেল (${quotaShield.lastUsedModel}) দিয়ে ${fresh.length}টি নতুন প্রশ্ন তৈরি হয়েছে!`
          : `${fresh.length}টি নতুন কঠিনতম প্রশ্ন তৈরি হয়েছে!`,
        4200
      );
    } catch (err) {
      showToast(err.message, 6000);
      renderMcqFeed();
    }
  }

  async function runWeakAreaDrill() {
    if (!syllabusData) return;
    const weakSubunits = [];
    syllabusData.units.forEach((u) => {
      u.subunits.forEach((s) => {
        const st = state.stats.subunitStats[s.id];
        if (st && st.attempted > 0 && (st.correct / st.attempted) * 100 < 60) {
          weakSubunits.push({ unit: u, subunit: s, pct: Math.round((st.correct / st.attempted) * 100) });
        }
      });
    });

    switchTab('mcq');
    if (weakSubunits.length === 0) {
      showToast('আপনার কোনো উপবিভাগ ৬০%-এর নিচে নেই! বর্তমান টপিক থেকে Extreme ড্রিল চলছে।');
      $('mcqDifficulty').value = 'Extreme';
      await handleGenerateMcqs();
      return;
    }

    const weakest = weakSubunits.sort((a, b) => a.pct - b.pct)[0];
    state.activeUnitId = weakest.unit.id;
    state.activeSubunitId = weakest.subunit.id;
    updateTopicHeader();
    renderSyllabusTree($('syllabusSearch').value);
    showToast(`দুর্বলতম বিষয় (${weakest.subunit.title_bn} - ${weakest.pct}%) থেকে ড্রিল তৈরি হচ্ছে...`);
    $('mcqDifficulty').value = 'Extreme';
    await handleGenerateMcqs();
  }

  // ==================== NTA CBT SIMULATOR ====================
  function buildOfflineCbtPool(scope, unit, count) {
    const seen = new Set();
    const combined = [...state.generatedMcqs, ...(syllabusData?.starter_mcqs || [])].filter((q) => {
      if (!q || !q.id || seen.has(q.id)) return false;
      seen.add(q.id);
      return true;
    });
    const scoped = (scope === 'current_unit' && unit)
      ? combined.filter((q) => q.unit_id === unit.id)
      : combined;
    const pool = scoped.length > 0 ? scoped : combined;
    return pool.slice(0, count).map((q) => ({ ...q, userSelected: null }));
  }

  async function startCbtExam() {
    const scope = $('cbtScope').value;
    const count = parseInt($('cbtLength').value, 10) || 10;
    const negative = $('cbtNegativeMarking').checked;
    const { unit } = getActiveUnitAndSubunit();

    const btn = $('btnStartCbt');
    btn.disabled = true;
    btn.textContent = '⏳ প্রশ্নপত্র তৈরি হচ্ছে (AI)...';

    let examQuestions = [];
    try {
      if (getApiKeysList().length > 0) {
        const customFocus = scope === 'full_syllabus'
          ? 'Full NTA UGC NET Sanskrit Code 25 Syllabus spanning across Units 1 to 10 (Veda, Darshana, Vyakarana, Sahitya, Kavyashastra, Epigraphy, Dharmashastra).'
          : `Unit ${unit.number}: ${unit.title_sa} (covering multiple sub-units deeply)`;
        examQuestions = await fetchFreshMcqs({
          unit: scope === 'full_syllabus' ? null : unit,
          subunit: null,
          count,
          difficulty: 'JRF',
          pattern: 'MIXED',
          customFocus
        });
      } else {
        // Offline fallback using saved + starter questions
        examQuestions = buildOfflineCbtPool(scope, unit, count);
        showToast('API Key না থাকায় সংরক্ষিত অফলাইন প্রশ্নপত্র দিয়ে মক টেস্ট চালু হয়েছে।', 4000);
      }
    } catch (err) {
      // কোটা শেষ হলে সংরক্ষিত + স্টার্টার প্রশ্ন দিয়ে অফলাইন পরীক্ষা চালানোর সুযোগ
      const offlinePool = buildOfflineCbtPool(scope, unit, count);
      if (offlinePool.length > 0) {
        examQuestions = offlinePool;
        showToast(`${err.message} — তাই সংরক্ষিত ${offlinePool.length}টি অফলাইন প্রশ্ন দিয়ে মক টেস্ট চালু করা হয়েছে।`, 6500);
      } else {
        showToast(err.message, 6000);
        btn.disabled = false;
        btn.textContent = '🚀 NTA মক টেস্ট শুরু করুন';
        return;
      }
    }

    btn.disabled = false;
    btn.textContent = '🚀 NTA মক টেস্ট শুরু করুন';

    cbt = {
      active: true,
      questions: examQuestions,
      currentIndex: 0,
      answers: {},
      status: {},
      negativeMarking: negative,
      secondsLeft: Math.max(examQuestions.length * 120, 300),
      timerId: null
    };
    examQuestions.forEach((_, i) => { cbt.status[i] = i === 0 ? 'not_answered' : 'not_visited'; });

    $('cbtSetupPanel').classList.add('hidden');
    $('cbtResultPanel').classList.add('hidden');
    $('cbtActivePanel').classList.remove('hidden');

    renderCbtQuestion();
    renderCbtPalette();
    startCbtTimer();
  }

  function startCbtTimer() {
    clearInterval(cbt.timerId);
    const updateClock = () => {
      const m = String(Math.floor(cbt.secondsLeft / 60)).padStart(2, '0');
      const s = String(cbt.secondsLeft % 60).padStart(2, '0');
      $('cbtTimerDisplay').textContent = `${m}:${s}`;
    };
    updateClock();
    cbt.timerId = setInterval(() => {
      cbt.secondsLeft -= 1;
      updateClock();
      if (cbt.secondsLeft <= 0) {
        clearInterval(cbt.timerId);
        submitCbtExam();
      }
    }, 1000);
  }

  function renderCbtQuestion() {
    const i = cbt.currentIndex;
    const q = cbt.questions[i];
    if (!q) return;

    if (cbt.status[i] === 'not_visited') cbt.status[i] = 'not_answered';
    $('cbtProgressText').textContent = `Q ${i + 1} / ${cbt.questions.length}`;

    const stHtml = (q.list_or_statements && q.list_or_statements.length)
      ? `<div class="p-3.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 space-y-1.5 sanskrit-text text-sm">
          ${q.list_or_statements.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}
         </div>`
      : '';

    const selected = cbt.answers[i];
    const optsHtml = ['A', 'B', 'C', 'D'].map((key) => `
      <label class="flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition sanskrit-text text-sm ${
        selected === key
          ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40 font-semibold'
          : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
      }">
        <input type="radio" name="cbt_opt" value="${key}" ${selected === key ? 'checked' : ''} class="mt-1 accent-indigo-600" />
        <span><strong>(${key})</strong> ${escapeHtml(q.options[key] || '')}</span>
      </label>
    `).join('');

    $('cbtQuestionBody').innerHTML = `
      <div class="flex items-center justify-between text-xs">
        <span class="px-2.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 font-semibold sanskrit-text">${escapeHtml(q.type)}</span>
        <span class="text-slate-400 font-semibold">Marks: +2 ${cbt.negativeMarking ? '| -0.50' : '| No Negative'}</span>
      </div>
      <h4 class="sanskrit-text font-semibold text-base">${escapeHtml(q.question_sanskrit)}</h4>
      ${stHtml}
      <div class="space-y-2.5">${optsHtml}</div>
    `;

    $('cbtQuestionBody').querySelectorAll('input[name="cbt_opt"]').forEach((radio) => {
      radio.addEventListener('change', (e) => {
        cbt.answers[i] = e.target.value;
        renderCbtQuestion();
      });
    });
  }

  function renderCbtPalette() {
    const grid = $('cbtPaletteGrid');
    grid.innerHTML = '';
    cbt.questions.forEach((_, idx) => {
      const st = cbt.status[idx];
      let cls = 'bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-100';
      if (st === 'answered') cls = 'bg-emerald-500 text-white';
      else if (st === 'not_answered') cls = 'bg-rose-500 text-white';
      else if (st === 'marked' || st === 'answered_marked') cls = 'bg-purple-600 text-white ring-2 ring-emerald-300';

      const b = document.createElement('button');
      b.className = `h-9 rounded-lg text-xs font-bold transition ${cls} ${idx === cbt.currentIndex ? 'ring-2 ring-offset-2 ring-indigo-500 dark:ring-offset-slate-900' : ''}`;
      b.textContent = idx + 1;
      b.addEventListener('click', () => {
        cbt.currentIndex = idx;
        renderCbtQuestion();
        renderCbtPalette();
      });
      grid.appendChild(b);
    });
  }

  function submitCbtExam() {
    clearInterval(cbt.timerId);
    cbt.active = false;
    $('cbtActivePanel').classList.add('hidden');
    const panel = $('cbtResultPanel');
    panel.classList.remove('hidden');

    let correct = 0, wrong = 0;
    cbt.questions.forEach((q, idx) => {
      const ans = cbt.answers[idx];
      if (!ans) {
        return;
      } else if (ans === q.correct_option) {
        correct += 1;
        recordAnswerStat(q, true);
      } else {
        wrong += 1;
        recordAnswerStat(q, false);
      }
    });

    const maxScore = cbt.questions.length * 2;
    const score = (correct * 2) - (cbt.negativeMarking ? wrong * 0.5 : 0);
    const accuracy = (correct + wrong) > 0 ? Math.round((correct / (correct + wrong)) * 100) : 0;

    const reviewHtml = cbt.questions.map((q, idx) => {
      const ans = cbt.answers[idx];
      const isRight = ans === q.correct_option;
      const badge = !ans
        ? '<span class="text-slate-500 font-bold">উত্তর দেওয়া হয়নি</span>'
        : isRight
          ? '<span class="text-emerald-600 font-bold">সঠিক (+2)</span>'
          : `<span class="text-rose-600 font-bold">ভুল (আপনার উত্তর: ${ans})</span>`;

      return `
        <div class="p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 space-y-2 text-xs">
          <div class="flex justify-between items-center">
            <span class="font-bold">Q${idx + 1} • ${escapeHtml(q.type)}</span>
            ${badge}
          </div>
          <p class="sanskrit-text font-semibold text-sm">${escapeHtml(q.question_sanskrit)}</p>
          <p class="text-emerald-700 dark:text-emerald-300 font-semibold">সঠিক উত্তর: (${q.correct_option}) ${escapeHtml(q.options[q.correct_option])}</p>
          <p class="text-slate-600 dark:text-slate-300 leading-relaxed">${escapeHtml(q.explanation_bengali)} <strong class="sanskrit-text">[${escapeHtml(q.source_reference)}]</strong></p>
        </div>
      `;
    }).join('');

    panel.innerHTML = `
      <div class="p-6 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-sm text-center space-y-4">
        <h3 class="text-xl font-bold">📊 মক টেস্ট ফলাফল (Scorecard)</h3>
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div class="p-3 rounded-xl bg-indigo-50 dark:bg-indigo-950/40"><div class="text-2xl font-bold text-indigo-600 dark:text-indigo-300">${score} / ${maxScore}</div><div class="text-xs text-slate-500">মোট স্কোর</div></div>
          <div class="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40"><div class="text-2xl font-bold text-emerald-600">${correct}</div><div class="text-xs text-slate-500">সঠিক উত্তর</div></div>
          <div class="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40"><div class="text-2xl font-bold text-rose-600">${wrong}</div><div class="text-xs text-slate-500">ভুল উত্তর</div></div>
          <div class="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40"><div class="text-2xl font-bold text-amber-600">${accuracy}%</div><div class="text-xs text-slate-500">নির্ভুলতা (Accuracy)</div></div>
        </div>
        <button id="btnNewCbt" class="px-5 py-2.5 rounded-xl text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white">নতুন মক টেস্ট দিন</button>
      </div>
      <div class="space-y-3">${reviewHtml}</div>
    `;

    $('btnNewCbt').addEventListener('click', () => {
      panel.classList.add('hidden');
      $('cbtSetupPanel').classList.remove('hidden');
    });
  }

  // ==================== ANALYTICS ====================
  function renderAnalytics() {
    const acc = state.stats.totalAttempted > 0
      ? Math.round((state.stats.totalCorrect / state.stats.totalAttempted) * 100)
      : 0;

    $('analyticsSummaryCards').innerHTML = `
      <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div class="text-2xl font-bold text-saffron-600">${state.stats.totalAttempted}</div><div class="text-xs text-slate-500">মোট অভ্যাসকৃত প্রশ্ন</div></div>
      <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div class="text-2xl font-bold text-emerald-600">${acc}%</div><div class="text-xs text-slate-500">সামগ্রিক নির্ভুলতা</div></div>
      <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div class="text-2xl font-bold text-indigo-600">${Object.keys(state.notesCache).length}</div><div class="text-xs text-slate-500">সংরক্ষিত গভীর নোটস</div></div>
      <div class="p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800"><div class="text-2xl font-bold text-amber-500">${state.bookmarks.length}</div><div class="text-xs text-slate-500">বুকমার্ককৃত প্রশ্ন</div></div>
    `;

    const bars = $('unitMasteryBars');
    bars.innerHTML = '';
    if (!syllabusData) return;

    syllabusData.units.forEach((unit) => {
      let att = 0, cor = 0;
      unit.subunits.forEach((s) => {
        const st = state.stats.subunitStats[s.id];
        if (st) { att += st.attempted; cor += st.correct; }
      });
      const pct = att > 0 ? Math.round((cor / att) * 100) : 0;
      const barColor = att === 0 ? 'bg-slate-300 dark:bg-slate-700' : pct >= 70 ? 'bg-emerald-500' : pct >= 50 ? 'bg-amber-500' : 'bg-rose-500';

      bars.innerHTML += `
        <div class="space-y-1">
          <div class="flex justify-between text-xs">
            <span class="font-semibold">Unit ${unit.number}: ${escapeHtml(unit.title_bn)}</span>
            <span class="text-slate-500">${att > 0 ? `${pct}% (${cor}/${att})` : 'অভ্যাস হয়নি'}</span>
          </div>
          <div class="w-full h-2.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
            <div class="h-full rounded-full ${barColor} transition-all duration-300" style="width: ${att > 0 ? Math.max(pct, 6) : 0}%"></div>
          </div>
        </div>
      `;
    });
  }

  // ==================== PDF / PRINT ENGINE ====================
  function triggerCleanPrint(documentTitle, innerHtml) {
    const printArea = $('printArea');
    if (!printArea) return;

    const originalTitle = document.title;
    document.title = documentTitle;
    printArea.innerHTML = innerHtml;

    const cleanup = () => {
      document.title = originalTitle;
      printArea.innerHTML = '';
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);

    // Small delay ensures Devanagari/Bengali layout finishes before print dialog opens
    setTimeout(() => window.print(), 120);
  }

  function printDeepStudyNotes() {
    const { unit, subunit } = getActiveUnitAndSubunit();
    if (!subunit) return;

    const note = state.notesCache[subunit.id] || syllabusData?.starter_notes?.[subunit.id];
    if (!note) {
      showToast('প্রিন্ট করার আগে অনুগ্রহ করে এই উপবিভাগের গভীর নোটস তৈরি করুন।', 3800);
      return;
    }

    const today = new Date().toLocaleDateString('bn-IN', { year: 'numeric', month: 'long', day: 'numeric' });

    const quotesHtml = (note.key_quotes || []).map((q, idx) => `
      <div class="print-avoid-break" style="border-left: 3px solid #c7540f; background: #fff8ed; padding: 8px 12px; margin-bottom: 8px; border-radius: 4px;">
        <div class="sanskrit-text" style="font-size: 13px; font-weight: 600; color: #1e293b;">${idx + 1}. ${escapeHtml(q.quote)}</div>
        <div style="font-size: 11px; color: #334155; margin-top: 3px;">
          <span>${escapeHtml(q.meaning)}</span>
          <strong style="color: #9a3412; margin-left: 6px;">[${escapeHtml(q.source)}]</strong>
        </div>
      </div>
    `).join('');

    let tableHtml = '';
    if (note.comparative_table && Array.isArray(note.comparative_table.headers)) {
      const ths = note.comparative_table.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
      const trs = (note.comparative_table.rows || []).map((row) =>
        `<tr>${row.map((c) => `<td class="sanskrit-text">${escapeHtml(c)}</td>`).join('')}</tr>`
      ).join('');
      tableHtml = `
        <div class="print-avoid-break" style="margin-top: 14px;">
          <h3 style="font-size: 13px; font-weight: 700; color: #0f172a; margin-bottom: 4px; border-bottom: 1px solid #e2e8f0; padding-bottom: 3px;">তুলনামূলক ছক (Comparative Matrix)</h3>
          <table class="print-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>
        </div>
      `;
    }

    const trapsHtml = (note.exam_traps || []).map((t) =>
      `<li style="margin-bottom: 4px; font-size: 11.5px; line-height: 1.55;">${escapeHtml(t)}</li>`
    ).join('');

    const html = `
      <div style="border-bottom: 2px solid #c7540f; padding-bottom: 8px; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: flex-end;">
        <div>
          <div style="font-size: 10px; font-weight: 700; color: #c7540f; text-transform: uppercase;">UGC NET-JRF & WB SET Sanskrit (Code 25) • Unit ${unit.number}</div>
          <h1 class="sanskrit-text" style="font-size: 18px; font-weight: 700; margin: 2px 0; color: #0f172a;">${escapeHtml(note.title)}</h1>
          <div style="font-size: 11px; color: #475569;">${escapeHtml(subunit.title_bn)}</div>
        </div>
        <div style="text-align: right; font-size: 10px; color: #64748b;">
          <div>संस्कृत-नेट साधना</div>
          <div>তারিখ: ${escapeHtml(today)}</div>
        </div>
      </div>

      <div class="print-avoid-break" style="margin-bottom: 14px;">
        <h3 style="font-size: 13px; font-weight: 700; color: #0f172a; margin-bottom: 4px; border-bottom: 1px solid #e2e8f0; padding-bottom: 3px;">মূল পাঠ ও পটভূমি (Core Context)</h3>
        <p style="font-size: 12px; line-height: 1.65; color: #1e293b; text-align: justify;">${escapeHtml(note.context)}</p>
      </div>

      <div style="margin-bottom: 14px;">
        <h3 style="font-size: 13px; font-weight: 700; color: #0f172a; margin-bottom: 6px; border-bottom: 1px solid #e2e8f0; padding-bottom: 3px;">গুরুত্বপূর্ণ সূত্র / শ্লোক / মন্ত্র ও উৎস</h3>
        ${quotesHtml}
      </div>

      ${tableHtml}

      <div class="print-avoid-break" style="margin-top: 14px; background: #fff1f2; border: 1px solid #fecdd3; border-radius: 6px; padding: 10px 14px;">
        <h3 style="font-size: 12.5px; font-weight: 700; color: #9f1239; margin-bottom: 6px;">NTA NET-JRF High-Yield Exam Traps (বিশেষ সতর্কতা)</h3>
        <ul style="padding-left: 16px; margin: 0; color: #334155;">${trapsHtml}</ul>
      </div>
    `;

    const safeFileName = `Sanskrit_NET_Unit${unit.number}_Notes`;
    triggerCleanPrint(safeFileName, html);
  }

  function printBookmarkedMcqs() {
    const bmSet = new Set(state.bookmarks);
    const list = state.generatedMcqs.filter((q) => bmSet.has(q.id));

    if (list.length === 0) {
      showToast('কোনো প্রশ্ন বুকমার্ক করা নেই! প্রশ্নের ওপরে ☆ বুকমার্ক ক্লিক করে সংরক্ষণ করুন।', 4000);
      return;
    }

    const today = new Date().toLocaleDateString('bn-IN', { year: 'numeric', month: 'long', day: 'numeric' });

    const cardsHtml = list.map((q, idx) => {
      const statementsHtml = (q.list_or_statements && q.list_or_statements.length)
        ? `<div class="sanskrit-text" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 4px; padding: 7px 10px; margin: 6px 0; font-size: 12px; line-height: 1.6;">
            ${q.list_or_statements.map((line) => `<div>${escapeHtml(line)}</div>`).join('')}
           </div>`
        : '';

      const optionsHtml = ['A', 'B', 'C', 'D'].map((key) => `
        <div class="sanskrit-text" style="font-size: 11.5px; padding: 3px 0; ${key === q.correct_option ? 'font-weight: 700; color: #065f46;' : 'color: #1e293b;'}">
          <strong>(${key})</strong> ${escapeHtml(q.options[key] || '')}
        </div>
      `).join('');

      return `
        <div class="print-avoid-break" style="border: 1px solid #cbd5e1; border-radius: 6px; padding: 10px 12px; margin-bottom: 12px; background: #ffffff;">
          <div style="display: flex; justify-content: space-between; font-size: 10px; color: #475569; margin-bottom: 4px;">
            <span><strong>Q${idx + 1}.</strong> ${escapeHtml(q.type)}</span>
            <span style="font-weight: 700; color: #9a3412;">Level: ${escapeHtml(q.difficulty)}</span>
          </div>
          <div class="sanskrit-text" style="font-size: 12.5px; font-weight: 600; color: #0f172a; margin-bottom: 4px;">
            ${escapeHtml(q.question_sanskrit)}
          </div>
          ${statementsHtml}
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 4px 14px; margin: 6px 0 8px 0;">
            ${optionsHtml}
          </div>
          <div style="background: #ecfdf5; border-left: 3px solid #059669; padding: 6px 10px; border-radius: 3px; font-size: 11px; line-height: 1.55;">
            <div>
              <strong style="color: #065f46;">সঠিক উত্তর: (${escapeHtml(q.correct_option)})</strong>
              <span class="sanskrit-text" style="margin-left: 8px; color: #9a3412; font-weight: 600;">[উৎস: ${escapeHtml(q.source_reference)}]</span>
            </div>
            <div style="color: #1e293b; margin-top: 2px;">${escapeHtml(q.explanation_bengali)}</div>
          </div>
        </div>
      `;
    }).join('');

    const html = `
      <div style="border-bottom: 2px solid #0f172a; padding-bottom: 8px; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: flex-end;">
        <div>
          <div style="font-size: 10px; font-weight: 700; color: #c7540f;">संस्कृत-नेट साधना • High-Yield Revision Sheet</div>
          <h1 style="font-size: 17px; font-weight: 700; margin: 2px 0; color: #0f172a;">বুকমার্ককৃত কঠিনতম MCQ সংকলন (${list.length}টি প্রশ্ন)</h1>
        </div>
        <div style="font-size: 10px; color: #64748b;">তারিখ: ${escapeHtml(today)}</div>
      </div>
      ${cardsHtml}
    `;

    triggerCleanPrint(`Sanskrit_NET_Bookmarked_MCQs_${list.length}`, html);
  }

  // ==================== NAVIGATION & UI HELPERS ====================
  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach((sec) => sec.classList.add('hidden'));
    $(`tab-${tabName}`)?.classList.remove('hidden');

    document.querySelectorAll('.nav-tab').forEach((btn) => {
      const active = btn.getAttribute('data-tab') === tabName;
      btn.classList.toggle('bg-white', active);
      btn.classList.toggle('dark:bg-slate-900', active);
      btn.classList.toggle('text-saffron-600', active);
      btn.classList.toggle('dark:text-amber-400', active);
      btn.classList.toggle('shadow-sm', active);
      btn.classList.toggle('text-slate-600', !active);
      btn.classList.toggle('dark:text-slate-400', !active);
    });

    if (tabName === 'analytics') renderAnalytics();
    if (tabName === 'mcq') renderMcqFeed();
    if (tabName === 'study') renderStudyNotes();
  }

  function openSettingsModal() {
    $('inputApiKey').value = state.apiKey;
    const modelSelect = $('selectAiModel');
    const hasOption = Array.from(modelSelect.options).some((opt) => opt.value === state.model);
    modelSelect.value = hasOption ? state.model : 'gemini-2.5-flash';
    $('settingsModal').classList.remove('hidden');
    $('settingsModal').classList.add('flex');
  }

  function closeSettingsModal() {
    $('settingsModal').classList.add('hidden');
    $('settingsModal').classList.remove('flex');
  }

  function closeMobileSidebar() {
    $('sidebar').classList.add('-translate-x-full');
    $('sidebarOverlay').classList.add('hidden');
  }

  // ==================== INITIALIZATION ====================
  async function init() {
    loadState();
    applyTheme();
    applyLanguage();
    updateHeaderBadges();

    // Load Syllabus JSON
    try {
      const res = await fetch('syllabus.json');
      if (!res.ok) throw new Error('Failed to fetch syllabus.json');
      syllabusData = await res.json();

      // Seed starter offline MCQs if none exist yet
      if (state.generatedMcqs.length === 0 && Array.isArray(syllabusData.starter_mcqs)) {
        state.generatedMcqs = syllabusData.starter_mcqs.map((q) => ({ ...q, userSelected: null }));
      }
      renderSyllabusTree();
      updateTopicHeader();
      switchTab(state.activeTab || 'study');
    } catch (err) {
      console.error(err);
      $('corsWarning').classList.remove('hidden');
    }

    // Bind Events
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
    });

    $('btnPrintNotes')?.addEventListener('click', printDeepStudyNotes);
    $('btnPrintBookmarks')?.addEventListener('click', printBookmarkedMcqs);

    $('syllabusSearch').addEventListener('input', (e) => renderSyllabusTree(e.target.value));

    $('btnToggleSidebar').addEventListener('click', () => {
      $('sidebar').classList.toggle('-translate-x-full');
      $('sidebarOverlay').classList.toggle('hidden');
    });
    $('sidebarOverlay').addEventListener('click', closeMobileSidebar);

    $('btnThemeToggle').addEventListener('click', () => {
      state.theme = state.theme === 'dark' ? 'light' : 'dark';
      applyTheme();
      saveState();
    });

    $('btnLangToggle').addEventListener('click', () => {
      state.lang = state.lang === 'bn' ? 'sa' : 'bn';
      applyLanguage();
      saveState();
    });

    $('btnOpenSettings').addEventListener('click', openSettingsModal);
    $('btnCloseSettings').addEventListener('click', closeSettingsModal);
    $('btnResetQuotaLock')?.addEventListener('click', () => {
      resetQuotaShield();
      showToast('সব মডেলের কোটা বিরতি লক রিসেট করা হয়েছে!', 3200);
    });
    $('btnSaveSettings').addEventListener('click', () => {
      const newKey = $('inputApiKey').value.trim();
      const keyChanged = newKey !== state.apiKey;

      state.apiKey = newKey;
      state.model = $('selectAiModel').value;

      // নতুন API Key বসালে পুরনো কোটা ব্লক লিস্ট রিসেট করে দেওয়া হচ্ছে
      if (keyChanged) {
        resetQuotaShield();
      }

      saveState();
      closeSettingsModal();
      const keyCount = getApiKeysList().length;
      showToast(
        keyCount > 1
          ? `API সেটিংস সংরক্ষিত! (${keyCount}টি Key অটো-রোটেশনে সক্রিয়)`
          : 'API সেটিংস সংরক্ষিত হয়েছে!'
      );
    });

    $('btnResetProgress').addEventListener('click', (e) => {
      if (!isDoubleClickConfirmed(e.currentTarget, '⚠ সমস্ত স্কোর, বুকমার্ক ও নোটস মুছতে ৪ সেকেন্ডের মধ্যে আবার ক্লিক করুন।')) {
        return;
      }
      const keepKey = state.apiKey;
      localStorage.removeItem(STORAGE_KEY);
      resetQuotaShield();
      if (keepKey) localStorage.setItem(STORAGE_KEY, JSON.stringify({ apiKey: keepKey }));
      location.reload();
    });

    $('btnQuickNotes').addEventListener('click', () => { switchTab('study'); generateDeepNotes(false); });
    $('btnRegenerateNotes').addEventListener('click', () => generateDeepNotes(true));
    $('btnQuickMcq').addEventListener('click', () => { switchTab('mcq'); handleGenerateMcqs(); });
    $('btnGenerateMcq').addEventListener('click', handleGenerateMcqs);
    $('chkBookmarkedOnly').addEventListener('change', renderMcqFeed);
    $('btnWeakAreaDrill').addEventListener('click', runWeakAreaDrill);
    $('btnWeakDrillFromMcq').addEventListener('click', runWeakAreaDrill);

    // CBT Controls
    $('btnStartCbt').addEventListener('click', startCbtExam);
    $('btnSubmitCbt').addEventListener('click', (e) => {
      if (!isDoubleClickConfirmed(e.currentTarget, 'পরীক্ষা জমা দিতে নিশ্চিত হলে আবার ক্লিক করুন।')) {
        return;
      }
      submitCbtExam();
    });
    $('btnCbtClear').addEventListener('click', () => {
      delete cbt.answers[cbt.currentIndex];
      cbt.status[cbt.currentIndex] = 'not_answered';
      renderCbtQuestion();
      renderCbtPalette();
    });
    $('btnCbtPrev').addEventListener('click', () => {
      if (cbt.currentIndex > 0) {
        cbt.currentIndex -= 1;
        renderCbtQuestion();
        renderCbtPalette();
      }
    });
    $('btnCbtSaveNext').addEventListener('click', () => {
      cbt.status[cbt.currentIndex] = cbt.answers[cbt.currentIndex] ? 'answered' : 'not_answered';
      if (cbt.currentIndex < cbt.questions.length - 1) cbt.currentIndex += 1;
      renderCbtQuestion();
      renderCbtPalette();
    });
    $('btnCbtMarkReview').addEventListener('click', () => {
      cbt.status[cbt.currentIndex] = cbt.answers[cbt.currentIndex] ? 'answered_marked' : 'marked';
      if (cbt.currentIndex < cbt.questions.length - 1) cbt.currentIndex += 1;
      renderCbtQuestion();
      renderCbtPalette();
    });
  }

  document.addEventListener('DOMContentLoaded', init);
})();
