/**
 * ============================================================================
 * संस्कृत-नेट साधना — Cloudflare Worker AI Proxy (worker.js)
 * ============================================================================
 * কাজ:
 * ১. আপনার Gemini API Key গুলো নিরাপদে Cloudflare-এর সার্ভারে লুকিয়ে রাখে।
 * ২. ব্রাউজার থেকে আসা রিকোয়েস্টের CORS নিরাপদভাবে হ্যান্ডল করে।
 * ৩. একাধিক API Key অটো-রোটেট করে এবং 429 (Quota Exhausted) বা 404 এরর হলে
 *    স্বয়ংক্রিয়ভাবে পরবর্তী ফ্রি মডেলে সুইচ করে।
 * ৪. JSON আউটপুট পরিষ্কার করে ও যাচাই করে ফ্রন্টএন্ডে পাঠায়।
 *
 * Cloudflare Dashboard-এ সেটআপ নির্দেশিকা:
 * 1) Workers & Pages -> Create Worker -> এই কোডটি পেস্ট করে Deploy করুন।
 * 2) Worker Settings -> Variables and Secrets -> Add Secret:
 *    - GEMINI_API_KEYS : আপনার এক বা একাধিক Gemini API Key (কমা দিয়ে আলাদা করা)
 *      (অথবা একটি Key হলে GEMINI_API_KEY নামেও দিতে পারেন)
 *    - ALLOWED_ORIGINS : (ঐচ্ছিক) যেমন: https://yourname.github.io,http://localhost:5500
 *      (ফাঁকা রাখলে সব অরিজিন থেকে কাজ করবে)
 *    - APP_ACCESS_TOKEN : (ঐচ্ছিক) অতিরিক্ত নিরাপত্তার জন্য গোপন পাসওয়ার্ড/টোকেন
 * ============================================================================
 */

const FALLBACK_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite'
];

const MAX_PROMPT_CHARS = 35000;
const REQUEST_TIMEOUT_MS = 45000;

/**
 * পরিবেশ ভ্যারিয়েবল (env) থেকে সব Gemini API Key সংগ্রহ ও ডুপ্লিকেটমুক্ত করে
 */
function getServerApiKeys(env) {
  const rawSources = [
    env.GEMINI_API_KEYS,
    env.GEMINI_API_KEY,
    env.GEMINI_API_KEY_1,
    env.GEMINI_API_KEY_2,
    env.GEMINI_API_KEY_3,
    env.GEMINI_API_KEY_4,
    env.GEMINI_API_KEY_5
  ].filter(Boolean);

  const keySet = new Set();
  for (const src of rawSources) {
    String(src)
      .split(/[\n,]+/)
      .map((k) => k.trim())
      .filter((k) => k.length > 10)
      .forEach((k) => keySet.add(k));
  }
  return Array.from(keySet);
}

/**
 * অনুরোধ করা অরিজিন অনুমোদিত কিনা তা যাচাই করে CORS হেডার তৈরি করে
 */
function buildCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowedRaw = String(env.ALLOWED_ORIGINS || '').trim();

  let allowOrigin = '*';
  let isAllowed = true;

  if (allowedRaw && allowedRaw !== '*') {
    const allowedList = allowedRaw
      .split(/[\n,]+/)
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean);

    const normalizedOrigin = origin.replace(/\/+$/, '');
    if (normalizedOrigin && allowedList.includes(normalizedOrigin)) {
      allowOrigin = origin;
    } else if (!origin) {
      // ব্রাউজার নয় এমন সরাসরি হেলথ-চেক রিকোয়েস্টের জন্য প্রথম অনুমোদিত অরিজিন
      allowOrigin = allowedList[0] || '*';
    } else {
      isAllowed = false;
      allowOrigin = allowedList[0] || 'null';
    }
  }

  return {
    isAllowed,
    headers: {
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-App-Token',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    }
  };
}

/**
 * JSON রেসপন্স পাঠানোর হেল্পার
 */
function jsonResponse(payload, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders
    }
  });
}

/**
 * গুগলের 429 এরর মেসেজ থেকে পুনরায় চেষ্টার সময় (সেকেন্ডে) বের করে
 */
function parseRetrySeconds(errorMessage = '') {
  const match = String(errorMessage).match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
  if (match && (match[1] || match[2] || match[3])) {
    const hours = parseInt(match[1] || '0', 10);
    const mins = parseInt(match[2] || '0', 10);
    const secs = Math.ceil(parseFloat(match[3] || '0'));
    return Math.max(10, (hours * 3600) + (mins * 60) + secs);
  }
  return 3600;
}

/**
 * সেকেন্ডকে সহজ বাংলা সময়ে রূপান্তর করে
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
 * নিরাপদ মডেলের নামের তালিকা তৈরি করে (অনুরোধকৃত মডেল আগে, এরপর ফলব্যাক মডেলসমূহ)
 */
function buildModelChain(requestedModel) {
  const list = [];
  const trimmed = String(requestedModel || '').trim();
  if (trimmed && /^gemini-[a-zA-Z0-9._-]{2,40}$/.test(trimmed)) {
    list.push(trimmed);
  }
  for (const m of FALLBACK_MODELS) {
    if (!list.includes(m)) list.push(m);
  }
  return list;
}

/**
 * মার্কডাউন কোড ফেন্স সরিয়ে নিরাপদভাবে JSON পার্স করে
 */
function cleanAndParseJson(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  return JSON.parse(cleaned);
}

/**
 * নির্দিষ্ট টাইমআউটসহ fetch কল করে
 */
async function fetchWithTimeout(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async fetch(request, env) {
    const { isAllowed, headers: corsHeaders } = buildCorsHeaders(request, env);

    // ১. CORS Preflight (OPTIONS) হ্যান্ডলিং
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // ২. অনুমোদিত নয় এমন ডোমেইন থেকে রিকোয়েস্ট আটকে দেওয়া
    if (!isAllowed) {
      return jsonResponse(
        { ok: false, code: 'FORBIDDEN_ORIGIN', error: 'এই ডোমেইন থেকে Worker ব্যবহারের অনুমতি নেই।' },
        403,
        corsHeaders
      );
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const serverKeys = getServerApiKeys(env);

    // ৩. হেলথ-চেক এন্ডপয়েন্ট (GET / অথবা GET /health)
    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      return jsonResponse(
        {
          ok: true,
          service: 'Sanskrit-NET Sadhana Gemini Proxy',
          configuredKeys: serverKeys.length,
          tokenRequired: Boolean(env.APP_ACCESS_TOKEN),
          fallbackModels: FALLBACK_MODELS
        },
        200,
        corsHeaders
      );
    }

    // ৪. কেবল POST / অথবা POST /api/gemini অনুমোদন
    if (request.method !== 'POST' || (path !== '/' && path !== '/api/gemini')) {
      return jsonResponse(
        { ok: false, code: 'NOT_FOUND', error: 'সঠিক এন্ডপয়েন্ট ব্যবহার করুন (POST /api/gemini)।' },
        404,
        corsHeaders
      );
    }

    // ৫. ঐচ্ছিক অ্যাপ টোকেন যাচাই (যদি Cloudflare Secrets-এ APP_ACCESS_TOKEN সেট করা থাকে)
    if (env.APP_ACCESS_TOKEN) {
      const providedToken = request.headers.get('X-App-Token') || '';
      if (providedToken !== String(env.APP_ACCESS_TOKEN)) {
        return jsonResponse(
          { ok: false, code: 'UNAUTHORIZED', error: 'অবৈধ অ্যাক্সেস টোকেন। অনুগ্রহ করে সেটিংসে সঠিক টোকেন বসান।' },
          401,
          corsHeaders
        );
      }
    }

    // ৬. সার্ভারে API Key কনফিগার করা আছে কিনা যাচাই
    if (serverKeys.length === 0) {
      return jsonResponse(
        {
          ok: false,
          code: 'SERVER_NO_KEY',
          error: 'Cloudflare Worker-এ এখনো কোনো GEMINI_API_KEYS সেট করা হয়নি। Worker Settings -> Secrets-এ API Key যোগ করুন।'
        },
        500,
        corsHeaders
      );
    }

    // ৭. রিকোয়েস্ট বডি পার্স ও ভ্যালিডেশন
    let payload;
    try {
      payload = await request.json();
    } catch (e) {
      return jsonResponse(
        { ok: false, code: 'BAD_JSON', error: 'রিকোয়েস্ট বডি সঠিক JSON নয়।' },
        400,
        corsHeaders
      );
    }

    const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
    const expectJson = payload?.expectJson !== false;
    const temperature = typeof payload?.temperature === 'number'
      ? Math.min(1.5, Math.max(0, payload.temperature))
      : 0.75;

    if (!prompt) {
      return jsonResponse(
        { ok: false, code: 'EMPTY_PROMPT', error: 'প্রম্পট ফাঁকা হতে পারে না।' },
        400,
        corsHeaders
      );
    }

    if (prompt.length > MAX_PROMPT_CHARS) {
      return jsonResponse(
        { ok: false, code: 'PROMPT_TOO_LARGE', error: 'প্রম্পটের আকার সীমা অতিক্রম করেছে।' },
        413,
        corsHeaders
      );
    }

    // ৮. মডেল চেইন ও API Key লোড-ব্যালেন্সিং (প্রতিবার র‍্যান্ডম স্টার্ট ইনডেক্স যাতে সব Key সমানভাবে ব্যবহৃত হয়)
    const candidateModels = buildModelChain(payload?.model);
    const startKeyOffset = Math.floor(Math.random() * serverKeys.length);

    const geminiBody = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature,
        ...(expectJson ? { responseMimeType: 'application/json' } : {})
      }
    });

    let sawQuotaError = false;
    let shortestWaitSec = Infinity;
    let lastNonQuotaError = '';

    for (const modelName of candidateModels) {
      for (let i = 0; i < serverKeys.length; i++) {
        const keyIdx = (startKeyOffset + i) % serverKeys.length;
        const apiKey = serverKeys[keyIdx];
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;

        try {
          const res = await fetchWithTimeout(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: geminiBody
          });

          const data = await res.json().catch(() => ({}));

          if (!res.ok) {
            const rawMsg = data?.error?.message || `HTTP ${res.status}`;
            const lowerMsg = rawMsg.toLowerCase();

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
              continue; // পরবর্তী Key বা মডেলে চেষ্টা করবে
            }

            if (res.status === 404 || lowerMsg.includes('not found') || lowerMsg.includes('not supported')) {
              break; // এই মডেলটি নেই, তাই পরের মডেলে যাবে
            }

            if (res.status === 403 || lowerMsg.includes('api key not valid')) {
              lastNonQuotaError = 'সার্ভারে সংরক্ষিত একটি API Key সঠিক নয়।';
              continue;
            }

            lastNonQuotaError = `Gemini API ত্রুটি: ${rawMsg}`;
            continue;
          }

          const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!rawText) {
            lastNonQuotaError = 'AI থেকে কোনো উত্তর পাওয়া যায়নি।';
            continue;
          }

          if (!expectJson) {
            return jsonResponse(
              { ok: true, modelUsed: modelName, data: rawText },
              200,
              corsHeaders
            );
          }

          // JSON পার্সিং যাচাই (ত্রুটিপূর্ণ JSON হলে পরের মডেলে চেষ্টা করবে)
          const parsedData = cleanAndParseJson(rawText);
          return jsonResponse(
            { ok: true, modelUsed: modelName, data: parsedData },
            200,
            corsHeaders
          );
        } catch (err) {
          lastNonQuotaError = err?.name === 'AbortError'
            ? 'AI সার্ভার থেকে উত্তর আসতে বেশি সময় লেগেছে (Timeout)।'
            : (err?.message || 'নেটওয়ার্ক বা JSON পার্সিং ত্রুটি।');
        }
      }
    }

    // ৯. সব Key ও মডেলের কোটা শেষ হয়ে গেলে পরিষ্কার বাংলা বার্তা ফেরত পাঠানো
    if (sawQuotaError) {
      const waitSec = Number.isFinite(shortestWaitSec) ? shortestWaitSec : 3600;
      const waitText = formatBengaliDuration(waitSec);
      return jsonResponse(
        {
          ok: false,
          code: 'QUOTA_EXHAUSTED',
          retryAfterSeconds: waitSec,
          error: `⏳ সার্ভারের আজকের ফ্রি API কোটা পূর্ণ হয়েছে (সব ফলব্যাক মডেল চেষ্টা করা হয়েছে)। অনুগ্রহ করে ${waitText} পর আবার চেষ্টা করুন, অথবা সেটিংসে নিজস্ব API Key ব্যবহার করুন।`
        },
        429,
        corsHeaders
      );
    }

    return jsonResponse(
      {
        ok: false,
        code: 'UPSTREAM_ERROR',
        error: lastNonQuotaError || 'Gemini API থেকে উত্তর আনতে সমস্যা হয়েছে। কিছুক্ষণ পর আবার চেষ্টা করুন।'
      },
      502,
      corsHeaders
    );
  }
};
