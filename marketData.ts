// Independent market-data cross-check for REGULAR (non-OTC) forex pairs.
// The AI reads the screenshot; this module fetches real candles from Twelve Data (free Basic plan,
// 8 requests/min and 800/day, evaluation use only) and computes simple indicators. It is OPTIONAL:
// without TWELVE_DATA_API_KEY nothing here runs and no data is invented.

export type Candle = { t: number; o: number; h: number; l: number; c: number };
export type Bias = 'UP' | 'DOWN' | 'NEUTRAL';
export type DataCheck = { bias: Bias; lines: string[]; usable: boolean };

const INTERVALS: Record<string, { api: string; minutes: number }> = {
  '1': { api: '1min', minutes: 1 },
  '5': { api: '5min', minutes: 5 },
  '15': { api: '15min', minutes: 15 },
  '30': { api: '30min', minutes: 30 },
  '60': { api: '1h', minutes: 60 },
};

/** "M1", "1m", "5 min", "H1" ... -> Twelve Data interval, or null when not recognised. */
export function mapInterval(tf: string): { api: string; minutes: number } | null {
  const s = String(tf || '').trim().toLowerCase().replace(/\s+/g, '');
  let m = s.match(/^m(\d+)$/) || s.match(/^(\d+)(?:m|min|mins|minute|minutes)$/);
  if (m) return INTERVALS[m[1]] || null;
  m = s.match(/^h(\d+)$/) || s.match(/^(\d+)(?:h|hr|hour|hours)$/);
  if (m) return INTERVALS[String(Number(m[1]) * 60)] || null;
  return null;
}

/** "USD/BDT" -> "USD/BDT"; OTC, unknown or odd labels -> null. */
export function parseForexPair(label: string): string | null {
  const s = String(label || '').toUpperCase();
  if (s.includes('OTC')) return null;
  const m = s.match(/\b([A-Z]{3})\s*[\/\-_ ]\s*([A-Z]{3})\b/) || s.match(/\b([A-Z]{3})([A-Z]{3})\b/);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  values.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1] * (1 - k)));
  return out;
}

export function rsi(closes: number[], period = 14): number | null {
  if (closes.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let avgG = gain / period;
  let avgL = loss / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + (d > 0 ? d : 0)) / period;
    avgL = (avgL * (period - 1) + (d < 0 ? -d : 0)) / period;
  }
  if (avgL === 0) return 100;
  return 100 - 100 / (1 + avgG / avgL);
}

/** candles: oldest first. */
export function analyzeCandles(candles: Candle[], minutes: number, nowMs = Date.now()): DataCheck {
  if (candles.length < 25) {
    return { bias: 'NEUTRAL', usable: false, lines: [`Market data: only ${candles.length} candles available, not enough to check`] };
  }
  const last = candles[candles.length - 1];
  const ageMin = (nowMs - last.t) / 60000;
  if (ageMin > minutes * 3 + 5) {
    return {
      bias: 'NEUTRAL',
      usable: false,
      lines: [`Market data is ${Math.round(ageMin)} min old (market closed or feed delayed), so it was not used`],
    };
  }
  const closes = candles.map((c) => c.c);
  const fast = ema(closes, 9);
  const slow = ema(closes, 21);
  const f = fast[fast.length - 1];
  const s = slow[slow.length - 1];
  const r = rsi(closes, 14);
  const close = last.c;
  let bias: Bias = 'NEUTRAL';
  if (f > s && close > s) bias = 'UP';
  else if (f < s && close < s) bias = 'DOWN';
  const lines = [
    `Real data: EMA9 ${f > s ? 'above' : 'below'} EMA21, last close ${close > s ? 'above' : 'below'} EMA21 (${bias === 'NEUTRAL' ? 'mixed trend' : bias === 'UP' ? 'uptrend' : 'downtrend'})`,
  ];
  if (r !== null) {
    lines.push(`Real data: RSI(14) = ${r.toFixed(0)}${r >= 70 ? ' (overbought zone)' : r <= 30 ? ' (oversold zone)' : ''}`);
  }
  return { bias, lines, usable: true };
}

export async function fetchCandles(
  symbol: string,
  interval: string,
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Candle[]> {
  const url =
    `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}` +
    `&interval=${interval}&outputsize=60&timezone=UTC&order=ASC&apikey=${encodeURIComponent(apiKey)}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const res = await fetchImpl(url, { signal: ctl.signal });
    const body: any = await res.json();
    if (!res.ok || body?.status === 'error' || !Array.isArray(body?.values)) {
      throw new Error(body?.message || `HTTP ${res.status}`);
    }
    return body.values
      .map((v: any) => ({
        t: Date.parse(String(v.datetime).replace(' ', 'T') + 'Z'),
        o: Number(v.open),
        h: Number(v.high),
        l: Number(v.low),
        c: Number(v.close),
      }))
      .filter((c: Candle) => Number.isFinite(c.t) && Number.isFinite(c.c));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Cross-checks an AI result against real candles. Returns extra lines for the app and,
 * when real data clearly disagrees with a UP/DOWN signal, forces NO_TRADE.
 * Any failure leaves the AI result untouched and only adds an honest note.
 */
export async function applyMarketCheck(
  result: { signal: string; pair: string; timeframe: string; marketType?: string; uncertainty?: string[] },
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ dataCheck: string[]; dataVerdict: 'AGREE' | 'DISAGREE' | 'NONE' }> {
  const none = (line?: string) => ({ dataCheck: line ? [line] : [], dataVerdict: 'NONE' as const });
  if (!apiKey) return none();
  if (result.marketType === 'OTC') return none('Market data check skipped: OTC prices have no public data feed');
  const symbol = parseForexPair(result.pair);
  const interval = mapInterval(result.timeframe);
  if (!symbol || !interval) return none('Market data check skipped: pair or timeframe was not readable');
  try {
    const candles = await fetchCandles(symbol, interval.api, apiKey, fetchImpl);
    const check = analyzeCandles(candles, interval.minutes);
    if (!check.usable) return { dataCheck: check.lines, dataVerdict: 'NONE' };
    if (result.signal === 'NO_TRADE') return { dataCheck: check.lines, dataVerdict: 'NONE' };
    if (check.bias === 'NEUTRAL') {
      return { dataCheck: [...check.lines, 'Real data does not confirm a clear trend'], dataVerdict: 'NONE' };
    }
    if (check.bias === result.signal) {
      return { dataCheck: [...check.lines, 'Real data agrees with the chart signal'], dataVerdict: 'AGREE' };
    }
    return { dataCheck: [...check.lines, 'Real data CONTRADICTS the chart signal, so no trade is advised'], dataVerdict: 'DISAGREE' };
  } catch (e: any) {
    return none(`Market data check unavailable (${String(e?.message || e).slice(0, 80)})`);
  }
}
