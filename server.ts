import express, { Request, Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import { applyMarketCheck } from './marketData';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const isProduction = process.env.NODE_ENV === 'production';
// Behind a proxy such as Render, so req.ip is the real client address
app.set('trust proxy', 1);

// Enable CORS for Android app, local emulator, and web clients
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept, Authorization, User-Agent, X-App-Token'
  );
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

// Parse JSON payloads up to 25MB for high-resolution chart screenshots
app.use(express.json({ limit: '25mb' }));

// --- Abuse protection for /api/analyze (protects your Gemini quota) ---
// Optional shared secret: set APP_TOKEN on the server and the same value as the APP_TOKEN
// build setting of the Android app. If APP_TOKEN is not set, the endpoint stays open.
const APP_TOKEN = process.env.APP_TOKEN || '';
// Simple in-memory limiter per client IP (defaults: 12 scans per minute).
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_PER_MIN || '12', 10);
const RATE_WINDOW_MS = 60_000;
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function protectAnalyze(req: Request, res: Response, next: () => void) {
  if (APP_TOKEN && req.header('X-App-Token') !== APP_TOKEN) {
    res.status(401).json({ error: 'Unauthorized client.' });
    return;
  }
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const bucket = rateBuckets.get(ip);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
  } else {
    bucket.count += 1;
    if (bucket.count > RATE_LIMIT_MAX) {
      res.setHeader('Retry-After', String(Math.ceil((bucket.resetAt - now) / 1000)));
      res.status(429).json({ error: 'Too many scans. Please wait a minute and try again.' });
      return;
    }
  }
  if (rateBuckets.size > 5000) {
    for (const [key, b] of rateBuckets) if (b.resetAt <= now) rateBuckets.delete(key);
  }
  next();
}


// Accept the usual name and the "Default_Gemini_Key" name that Google AI Studio / Render setups often use.
function getGeminiKey(): string {
  return (process.env.GEMINI_API_KEY || process.env.Default_Gemini_Key || '').trim();
}

// --- Backup AI providers (used only when every Gemini model failed) ---
// Enabled by server environment variables; nothing is called if the keys are not set:
//   ANTHROPIC_API_KEY (+ optional ANTHROPIC_MODEL, default claude-haiku-5-5)
//   OPENROUTER_API_KEY (FREE: default model openrouter/free; optional OPENROUTER_MODEL)
//   OPENAI_API_KEY + OPENAI_MODEL (+ optional OPENAI_BASE_URL for other OpenAI-style APIs)
const JSON_REPLY_INSTRUCTION = `
Reply with ONLY one JSON object (no markdown) with exactly these keys:
signal ("UP" | "DOWN" | "NO_TRADE"), confidence (integer 50-78), pair (string), timeframe (string),
evidence (string[]), reasoning (string), uncertainty (string[]), summary (string[]), risks (string[]),
keyReason (string), disclaimer (string),
riskLevel ("LOW" | "MEDIUM" | "HIGH"), candleNotes (string[]), expiry (string), marketType ("OTC" | "REGULAR" | "UNKNOWN").`;

function extractJson(text: string): any {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('No JSON object in model reply');
  return JSON.parse(text.slice(start, end + 1));
}

const UNKNOWN_LABEL = 'Unknown';

function normalizeResult(raw: any, pair: string, timeframe: string, expiry = '') {
  let signal = ['UP', 'DOWN', 'NO_TRADE'].includes(raw?.signal) ? raw.signal : 'NO_TRADE';
  const riskLevel = ['LOW', 'MEDIUM', 'HIGH'].includes(raw?.riskLevel) ? raw.riskLevel : 'HIGH';
  // Safety rule enforced here, not only in the prompt: high risk (or missing risk info) never yields a directional signal.
  if (riskLevel === 'HIGH') signal = 'NO_TRADE';
  const conf = Math.round(Number(raw?.confidence));
  const asArr = (v: any) => (Array.isArray(v) ? v.map(String) : []);
  return {
    signal,
    confidence: Number.isFinite(conf) ? Math.min(78, Math.max(50, conf)) : 50,
    pair: String(raw?.pair || '').trim() || pair,
    timeframe: String(raw?.timeframe || '').trim() || timeframe,
    evidence: asArr(raw?.evidence),
    reasoning: String(raw?.reasoning || ''),
    uncertainty: asArr(raw?.uncertainty),
    summary: asArr(raw?.summary),
    risks: asArr(raw?.risks),
    keyReason: String(raw?.keyReason || ''),
    disclaimer: String(raw?.disclaimer || 'Observational visual interpretation only. Not financial advice.'),
    riskLevel,
    marketType: ['OTC', 'REGULAR', 'UNKNOWN'].includes(raw?.marketType) ? raw.marketType : (/otc/i.test(String(raw?.pair || '')) ? 'OTC' : 'UNKNOWN'),
    candleNotes: asArr(raw?.candleNotes).slice(0, 10),
    expiry: String(raw?.expiry || expiry),
  };
}

type BackupProvider = { name: string; run: (base64: string, prompt: string) => Promise<any> };

function getBackupProviders(): BackupProvider[] {
  const providers: BackupProvider[] = [];

  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (anthropicKey) {
    const model = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
    providers.push({
      name: `anthropic:${model}`,
      run: async (base64, prompt) => {
        const r = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          signal: AbortSignal.timeout(25000),
          headers: {
            'content-type': 'application/json',
            'x-api-key': anthropicKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: 1500,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: base64 } },
                  { type: 'text', text: prompt + JSON_REPLY_INSTRUCTION },
                ],
              },
            ],
          }),
        });
        if (!r.ok) throw new Error(`Anthropic HTTP ${r.status}`);
        const data: any = await r.json();
        return extractJson(String(data?.content?.[0]?.text || ''));
      },
    });
  }

  // Any OpenAI-style chat-completions API. jsonMode is only sent to OpenAI itself,
  // because many free OpenRouter models reject response_format (we parse the JSON from the text anyway).
  const addOpenAICompatible = (name: string, baseUrl: string, key: string, model: string, jsonMode: boolean) => {
    providers.push({
      name: `${name}:${model}`,
      run: async (base64, prompt) => {
        const r = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          signal: AbortSignal.timeout(30000),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({
            model,
            max_tokens: 1500,
            ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt + JSON_REPLY_INSTRUCTION },
                  { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64}` } },
                ],
              },
            ],
          }),
        });
        if (!r.ok) throw new Error(`${name} HTTP ${r.status}`);
        const data: any = await r.json();
        return extractJson(String(data?.choices?.[0]?.message?.content || ''));
      },
    });
  };

  const openrouterKey = process.env.OPENROUTER_API_KEY;
  if (openrouterKey) {
    // "openrouter/free" is a free router that picks a free model able to read images.
    addOpenAICompatible('openrouter', 'https://openrouter.ai/api/v1', openrouterKey, process.env.OPENROUTER_MODEL || 'openrouter/free', false);
  }

  const openaiKey = process.env.OPENAI_API_KEY;
  const openaiModel = process.env.OPENAI_MODEL;
  if (openaiKey && openaiModel) {
    const base = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
    addOpenAICompatible('openai', base, openaiKey, openaiModel, base.includes('api.openai.com'));
  }
  // Free providers first, paid ones last
  const rank = (n: string) => (n.startsWith('openrouter') ? 0 : n.startsWith('anthropic') ? 1 : 2);
  return providers.sort((a, b) => rank(a.name) - rank(b.name));
}

// 1. Health check endpoint: GET /api/health
app.get('/api/health', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json');
  res.json({
    status: 'online',
    connected: true,
    hasApiKey: !!getGeminiKey(),
    backupProviders: getBackupProviders().map(p => p.name),
    model: 'gemini-3.5-flash-lite (resilient fallback: gemini-3.1-flash-lite, gemini-3.8-flash)',
    timestamp: Date.now(),
  });
});

// 2. Multimodal chart vision analysis: POST /api/analyze
app.post('/api/analyze', protectAnalyze, async (req: Request, res: Response) => {
  const reqLanguage = req.body?.language || 'en';
  const isBn = reqLanguage === 'bn';

  try {
    const { imageBase64, requestedPair, requestedTimeframe, requestedExpiry } = req.body || {};
    const expiry = typeof requestedExpiry === 'string' && /^\d{1,3}[smh]$/.test(requestedExpiry) ? requestedExpiry : '';

    // Validate request payload
    if (!imageBase64 || typeof imageBase64 !== 'string' || imageBase64.trim().length < 50) {
      res.status(400).json({
        error: isBn
          ? 'কোনো চার্ট স্ক্রিনশট পাওয়া যায়নি। অনুগ্রহ করে ক্যান্ডেলস্টিক চার্ট ক্যাপচার বা আপলোড করুন।'
          : 'No chart screenshot provided. Capture or upload a visible candlestick chart.',
      });
      return;
    }

    const apiKey = getGeminiKey();

    // If GEMINI_API_KEY is not configured on the server, return honest NO_TRADE without fabricating random signals
    if (!apiKey && getBackupProviders().length === 0) {
      res.setHeader('Content-Type', 'application/json');
      res.json({
        id: String(Date.now()),
        signal: 'NO_TRADE',
        confidence: 50,
        pair: requestedPair || UNKNOWN_LABEL,
        timeframe: requestedTimeframe || UNKNOWN_LABEL,
        summary: isBn
          ? [
              'সার্ভারে জেমিনি এআই কি (API Key) কনফিগার করা নেই',
              'সরাসরি এআই ভিশন বিশ্লেষণ ছাড়া সিগন্যাল তৈরি কঠোরভাবে নিষিদ্ধ',
              'আসল চার্ট মূল্যায়নের জন্য ব্যাকএন্ডে API কি যোগ করুন',
            ]
          : [
              'Gemini AI API key is not configured on the backend server',
              'Fabricating simulated trading signals without live vision evaluation is prohibited',
              'Add GEMINI_API_KEY in the server secrets to enable live vision chart scanning',
            ],
        risks: isBn
          ? [
              'লাইভ এআই মডেল অ্যাক্সেস ছাড়া কোনো দিকনির্দেশনা নির্ধারণ সম্ভব নয়',
              'কাল্পনিক সিগন্যালের ভিত্তিতে ট্রেডিং অত্যন্ত ঝুঁকিপূর্ণ',
            ]
          : [
              'Chart direction cannot be determined without live model access',
              'Trading on unverified assumptions carries high risk of financial loss',
            ],
        keyReason: isBn
          ? 'সার্ভারে এআই কি অনুপস্থিত — কোনো সিগন্যাল অনুমান করা হয়নি'
          : 'Backend AI credentials unconfigured — strictly refusing fabricated signals',
        timestamp: Date.now(),
        disclaimer: isBn
          ? 'এটি শুধুমাত্র ভিজ্যুয়াল পর্যবেক্ষণ। কোনো আর্থিক পরামর্শ বা জয়ের নিশ্চয়তা নয়।'
          : 'Observational visual interpretation only. Not financial advice. No profit guarantee.',
      });
      return;
    }

    // Multimodal Vision Analysis with multi-model fallback pipeline
    const ai = apiKey ? new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    }) : null;

    const cleanBase64 = imageBase64.replace(/^data:image\/[a-z]+;base64,/, '');

    const prompt = `You are a professional, objective technical chart analyst examining a user-authorized trading screenshot.
CRITICAL INTEGRITY INSTRUCTIONS:
1. DETECT CHART: First determine if a valid candlestick chart (or bar chart) is visible in the image. If the image is blank, blurry, cropped, dark, decorative simulator candles, or missing price/candlestick context, you MUST return signal "NO_TRADE" and state that no readable chart was detected.
2. OBSERVABLE EVIDENCE: State concrete visual observations visible in the image (e.g. "Series of consecutive green bullish candles testing 1.0855 level", "Long upper shadow rejection candle formed at resistance", "Moving averages flat and tangled in narrow range").
3. DIRECTIONAL BIAS:
   - Only return "UP" if there is unambiguous bullish momentum bouncing from verified support with bullish price action.
   - Only return "DOWN" if there is unambiguous bearish rejection at verified resistance with bearish confirmation.
   - If market is in a tight range, consolidating, choppy, alternating candle colors, or evidence is insufficient, YOU MUST return "NO_TRADE".
4. OTC MARKETS: If the market is OTC (e.g., includes "(OTC)" or marked as OTC), explicitly state in uncertainties and risks that future price movement cannot be reliably determined from a screenshot alone.
5. CALIBRATED CONFIDENCE: Set confidence score between 50% and 78%. This reflects visual assessment clarity, NEVER a probability of winning or financial guarantee. Never output 100%, 90%, or promise profit.
6. UNCERTAINTIES & RISKS: Explicitly list missing or conflicting evidence in the uncertainty field, and 2 market risks in the risks field.
7. Language: Output text strictly in ${isBn ? 'Bangla (বাংলা)' : 'English'}.
8. PAIR, TIMEFRAME AND MARKET TYPE: Read them ONLY from text visible on the screen (the asset name near the top of the chart, e.g. "USD/BDT", "EUR/USD (OTC)", and the chart timeframe or candle size, e.g. "M1", "1m", "5m"). Copy the pair exactly as written. If the pair or timeframe is not readable, output "${UNKNOWN_LABEL}" for it and say so in the uncertainty list; NEVER guess or default to a popular pair. Set marketType to "OTC" if the label says OTC, "REGULAR" if a readable pair has no OTC marking, otherwise "UNKNOWN". If the pair is "${UNKNOWN_LABEL}", the risk level must be at least "MEDIUM".
9. PATTERN CHECKLIST (classic price-action concepts; only report what is clearly visible, never guess):
   - Trend context first: is price making higher highs/lows, lower highs/lows, or ranging? A pattern against the prevailing trend needs extra confirmation.
   - Single-candle signals: hammer / pin bar (long wick, small body at one end), shooting star, doji (tiny body = indecision), marubozu (almost no wicks = strong momentum).
   - Two-candle signals: bullish or bearish engulfing (body fully covers the previous body), tweezer top/bottom, harami.
   - Three-candle signals: morning star, evening star, three white soldiers, three black crows.
   - Levels: mark the nearest support/resistance where price has reacted at least twice; a signal in the middle of nowhere is weak.
   - Wicks vs bodies: repeated long wicks at a level mean rejection; a candle body closing beyond a level means a breakout.
   - Confluence rule: return "UP" or "DOWN" only when at least TWO independent clues agree (e.g. trend + level + pattern). One clue alone, or clues that disagree, means "NO_TRADE".
   - Late entry check: if the last candle is already a very large move away from the level, say the move may be exhausted and prefer "NO_TRADE".
10. TRADE DURATION: ${expiry ? `The person plans a trade that expires in ${expiry}. Judge only whether the next ${expiry} looks reasonably clear. If the chart timeframe is much larger or smaller than that, or the structure cannot support that horizon, lower the risk level.` : 'No trade duration was chosen; assume a short one.'}
11. RISK LEVEL (riskLevel): "LOW" only if trend, level and pattern clearly agree and the market is not choppy; "MEDIUM" if some clues agree; "HIGH" for ranging or choppy charts, conflicting clues, OTC markets, unreadable charts, or an exhausted move. When HIGH the signal MUST be "NO_TRADE". Most scans should be MEDIUM or HIGH.
12. CANDLE NOTES (candleNotes): describe the last 5 to 10 visible candles from oldest to newest, ONE short line each (e.g. "1: large green body, small upper wick", "2: doji at resistance"). Describe only what you can see.
13. DISCLAIMER: Emphasize that this is an observational AI assessment based on screenshot only, not financial advice, and trading carries high financial risk.`;

    const responseSchema = {
      type: Type.OBJECT,
      properties: {
        signal: {
          type: Type.STRING,
          description: 'Strictly "UP", "DOWN", or "NO_TRADE"',
        },
        confidence: {
          type: Type.INTEGER,
          description: 'Calibrated score between 50 and 78 reflecting visual clarity',
        },
        pair: {
          type: Type.STRING,
          description: 'Asset pair exactly as shown on screen e.g. USD/BDT or EUR/USD (OTC); "Unknown" if not readable',
        },
        timeframe: {
          type: Type.STRING,
          description: 'Timeframe e.g. 5m, 1m',
        },
        evidence: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Factual visual observations supported by the screenshot',
        },
        reasoning: {
          type: Type.STRING,
          description: 'Why evidence supports or fails to support a directional assessment',
        },
        uncertainty: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Missing, unreadable, or conflicting chart evidence',
        },
        summary: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '3 to 4 bullet points of observable chart conditions',
        },
        risks: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '2 key uncertainties or market risks',
        },
        keyReason: {
          type: Type.STRING,
          description: 'Concise reason for assessment',
        },
        disclaimer: {
          type: Type.STRING,
          description: 'Standard risk disclaimer',
        },
        riskLevel: {
          type: Type.STRING,
          description: 'Strictly "LOW", "MEDIUM" or "HIGH"',
        },
        candleNotes: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'One short line per recent visible candle, oldest to newest (max 10)',
        },
        marketType: {
          type: Type.STRING,
          description: 'Strictly "OTC", "REGULAR" or "UNKNOWN", from the on-screen asset label',
        },
        expiry: {
          type: Type.STRING,
          description: 'The trade duration the assessment applies to, e.g. 2m',
        },
      },
      required: [
        'signal',
        'confidence',
        'pair',
        'timeframe',
        'evidence',
        'reasoning',
        'uncertainty',
        'summary',
        'risks',
        'keyReason',
        'disclaimer',
        'riskLevel',
        'candleNotes',
      ],
    };

    // Multi-model pipeline: gemini-3.5-flash-lite (fastest, high availability)
    // followed by gemini-3.1-flash-lite and gemini-3.8-flash (configured with ThinkingLevel.LOW to avoid latency spikes)
    const candidateModels: Array<{ name: string; timeoutMs: number; thinkingLevel?: ThinkingLevel }> = [
      { name: 'gemini-3.5-flash-lite', timeoutMs: 15000 },
      { name: 'gemini-3.1-flash-lite', timeoutMs: 15000 },
      { name: 'gemini-3.8-flash', timeoutMs: 20000, thinkingLevel: ThinkingLevel.LOW },
    ];

    let parsedResult: any = null;
    let usedModel = 'gemini-3.5-flash-lite';

    for (const candidate of ai ? candidateModels : []) {
      try {
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`Model ${candidate.name} exceeded ${candidate.timeoutMs / 1000}s timeout threshold`)),
            candidate.timeoutMs
          )
        );

        const modelConfig: any = {
          responseMimeType: 'application/json',
          responseSchema,
        };

        if (candidate.thinkingLevel) {
          modelConfig.thinkingConfig = {
            thinkingLevel: candidate.thinkingLevel,
          };
        }

        const geminiPromise = ai!.models.generateContent({
          model: candidate.name,
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: 'image/jpeg',
                  data: cleanBase64,
                },
              },
              {
                text: prompt,
              },
            ],
          },
          config: modelConfig,
        });

        const response: any = await Promise.race([geminiPromise, timeoutPromise]);
        const text = response?.text;

        if (text) {
          parsedResult = JSON.parse(text);
          usedModel = candidate.name;
          break;
        }
      } catch (err: any) {
        console.warn(`Vision model ${candidate.name} fallback trigger:`, err?.message || err);
      }
    }

    // Gemini failed completely: try the backup providers (if configured) before giving up
    if (!parsedResult) {
      for (const provider of getBackupProviders()) {
        try {
          const raw = await provider.run(cleanBase64, prompt);
          parsedResult = normalizeResult(raw, requestedPair || UNKNOWN_LABEL, requestedTimeframe || UNKNOWN_LABEL, expiry);
          usedModel = provider.name;
          break;
        } catch (err: any) {
          console.warn(`Backup provider ${provider.name} failed:`, err?.message || err);
        }
      }
    }

    if (!parsedResult) {
      console.warn('All vision models unavailable, returning honest NO_TRADE assessment without fabricating');
      parsedResult = {
        id: String(Date.now()),
        signal: 'NO_TRADE',
        confidence: 50,
        pair: requestedPair || UNKNOWN_LABEL,
        timeframe: requestedTimeframe || UNKNOWN_LABEL,
        evidence: isBn
          ? ['এআই ভিশন সার্ভিসে সাময়িক উচ্চ লোড বা প্রতিক্রিয়াহীনতা', 'চার্ট পর্যবেক্ষণ সুরক্ষিতভাবে যাচাই করা যায়নি']
          : ['AI vision model temporarily experienced high demand or timeout', 'Chart observations could not be safely verified'],
        reasoning: isBn
          ? 'আপস্ট্রিম এআই মডেল সাময়িক অনুপলব্ধ থাকায় কোনো সিগন্যাল তৈরি করা হয়নি। কাল্পনিক ট্রেড এড়াতে NO_TRADE সুপারিশ করা হলো।'
          : 'Upstream AI model was temporarily unavailable. Strictly refusing to fabricate unverified signals.',
        uncertainty: isBn
          ? ['লাইভ এআই ভিশন মডেল মূল্যায়ন অনুপলব্ধ', 'ক্যান্ডেলস্টিক প্যাটার্ন যাচাই করা যায়নি']
          : ['Live vision evaluation unavailable', 'Candlestick patterns could not be verified'],
        summary: isBn
          ? ['এআই মডেল সাময়িক অনুপলব্ধ', 'কোনো কাল্পনিক সিগন্যাল তৈরি করা হয়নি', 'কয়েক সেকেন্ড পর আবার স্ক্যান করুন']
          : ['AI model temporarily busy', 'No fabricated signal generated', 'Please retry scanning in a few seconds'],
        risks: isBn
          ? ['অযাচাইকৃত অবস্থায় ট্রেড করা অত্যন্ত ঝুঁকিপূর্ণ', 'বাজারের অস্থিরতা অব্যাহত থাকতে পারে']
          : ['Trading without verified vision assessment carries extreme risk', 'Market volatility may persist'],
        keyReason: isBn
          ? 'সার্ভিস সাময়িক ব্যস্ত — নিরাপদ NO_TRADE বজায় রাখা হয়েছে'
          : 'Vision service busy — safe NO_TRADE retained',
        disclaimer: isBn
          ? 'এটি শুধুমাত্র ভিজ্যুয়াল পর্যবেক্ষণ। কোনো আর্থিক পরামর্শ বা জয়ের নিশ্চয়তা নয়।'
          : 'Observational visual interpretation only. Not financial advice. No profit guarantee.',
      };
      usedModel = 'fallback-safety';
    }

    parsedResult.id = String(Date.now());
    parsedResult.timestamp = Date.now();
    parsedResult.modelUsed = usedModel;

    // Sync fallback fields if empty
    if (!parsedResult.summary || parsedResult.summary.length === 0) {
      parsedResult.summary = parsedResult.evidence || [];
    }
    if (!parsedResult.keyReason) {
      parsedResult.keyReason = parsedResult.reasoning || '';
    }

    // Optional independent check against real candles (regular forex pairs only; needs TWELVE_DATA_API_KEY)
    const dataKey = (process.env.TWELVE_DATA_API_KEY || '').trim();
    const check = await applyMarketCheck(parsedResult, dataKey);
    parsedResult.dataCheck = check.dataCheck;
    parsedResult.dataVerdict = check.dataVerdict;
    if (check.dataVerdict === 'DISAGREE' && parsedResult.signal !== 'NO_TRADE') {
      parsedResult.signal = 'NO_TRADE';
      parsedResult.riskLevel = 'HIGH';
      parsedResult.keyReason = 'Real market data contradicts the chart reading, so the signal was changed to NO_TRADE.';
    }

    res.setHeader('Content-Type', 'application/json');
    res.json(parsedResult);
  } catch (err: any) {
    console.error('Analysis error:', err?.message || err);
    let cleanErrorMessage = isBn
      ? 'এআই দৃষ্টি বিশ্লেষণ প্রক্রিয়ায় একটি ত্রুটি দেখা দিয়েছে। অনুগ্রহ করে পরিষ্কার চার্ট সহ আবার চেষ্টা করুন।'
      : 'AI vision analysis encountered an error. Please try again with a clear screenshot.';
    let statusCode = 500;

    if (err?.message) {
      const msg = String(err.message);
      if (msg.includes('timeout') || msg.includes('timed out') || msg.includes('exceeded')) {
        statusCode = 504;
        cleanErrorMessage = isBn
          ? 'এআই মডেলের প্রতিক্রিয়ার সময়সীমা অতিক্রান্ত হয়েছে। অনুগ্রহ করে কয়েক সেকেন্ড পর আবার স্ক্যান করুন।'
          : 'The AI vision model timed out under heavy load. Please retry your scan in a few moments.';
      } else {
        try {
          const parsedErr = JSON.parse(msg);
          if (parsedErr?.error?.message) {
            cleanErrorMessage = parsedErr.error.message;
          }
          if (parsedErr?.error?.code) {
            statusCode = Number(parsedErr.error.code) || 500;
          }
        } catch {
          cleanErrorMessage = msg;
        }
      }
    }

    res.status(statusCode >= 400 && statusCode < 600 ? statusCode : 500).json({
      error: cleanErrorMessage,
    });
  }
});

// Setup Vite middlewares in development or static serving in production
async function startServer() {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req: Request, res: Response) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Floating PRO Scanner] Backend & Frontend server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch(err => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
