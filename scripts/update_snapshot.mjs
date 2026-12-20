import { webcrypto } from 'node:crypto';
import fs from 'node:fs';

const keyBytes = Buffer.from(process.env.SNAPSHOT_KEY || '', 'base64');
const universe = JSON.parse(process.env.STOCK_UNIVERSE || '{}');
const watchlistPath = process.env.WATCHLIST_SNAPSHOT || 'watchlist-snapshot.json';
if (fs.existsSync(watchlistPath)) {
  const envelope = JSON.parse(fs.readFileSync(watchlistPath, 'utf8'));
  const watchlistKey = await webcrypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
  const decrypted = await webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(envelope.iv, 'base64') },
    watchlistKey,
    Buffer.from(envelope.data, 'base64'),
  );
  const watchlist = JSON.parse(new TextDecoder().decode(decrypted));
  if (!Array.isArray(watchlist.poolCodes) || !watchlist.poolCodes.length) throw new Error('Invalid encrypted pool universe');
  universe.stocks = watchlist.poolCodes;
}
const stockCodes = [...new Set(universe.stocks || [])];
const indexDefs = universe.indexes || [];
const allCodes = [...new Set([...stockCodes, ...indexDefs.map((item) => item.code)])];
if (keyBytes.length !== 32 || !stockCodes.length || allCodes.length > 600) {
  throw new Error('Invalid snapshot key or stock universe');
}

const tc = (code) => code.slice(-2).toLowerCase() + code.slice(0, 6);
const quotes = {};
for (let start = 0; start < allCodes.length; start += 60) {
  const batch = allCodes.slice(start, start + 60);
  const url = 'https://qt.gtimg.cn/q=' + batch.map(tc).join(',') + '&r=' + Date.now();
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Quote HTTP ${response.status}`);
  const text = new TextDecoder('gbk').decode(await response.arrayBuffer());
  for (const match of text.matchAll(/v_([a-z0-9]+)="([^"]*)";/g)) {
    const fields = match[2].split('~');
    if (fields.length < 31) continue;
    const price = Number(fields[3]);
    const prev = Number(fields[4]);
    if (!(price > 0 && prev > 0)) continue;
    quotes[match[1]] = {
      close: Number(price.toFixed(3)),
      changePct: Number(((price / prev - 1) * 100).toFixed(2)),
      time: fields[30],
    };
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
}

const coverage = Object.keys(quotes).length / allCodes.length;
if (coverage < 0.8) throw new Error(`Quote coverage too low: ${Object.keys(quotes).length}/${allCodes.length}; old snapshot preserved`);
const quoteTimes = Object.values(quotes).map((quote) => quote.time).filter(Boolean).sort();
const quoteAsOf = quoteTimes.at(-1) || '';
if (!/^20\d{12}$/.test(quoteAsOf)) throw new Error(`Invalid quote timestamp: ${quoteAsOf}`);
const tradeDate = `${quoteAsOf.slice(0, 4)}-${quoteAsOf.slice(4, 6)}-${quoteAsOf.slice(6, 8)}`;
const parts = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
}).formatToParts(new Date());
const part = (type) => parts.find((item) => item.type === type)?.value || '';
const fetchedAt = `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
const stockQuotes = stockCodes.map((code) => quotes[tc(code)]).filter(Boolean);
const stats = {
  up: stockQuotes.filter((quote) => quote.changePct > 0).length,
  down: stockQuotes.filter((quote) => quote.changePct < 0).length,
  flat: stockQuotes.filter((quote) => quote.changePct === 0).length,
  limitUp: stockQuotes.filter((quote) => quote.changePct >= 9.5).length,
  limitDown: stockQuotes.filter((quote) => quote.changePct <= -9.5).length,
};
const payload = {
  tradeDate,
  fetchedAt,
  quoteAsOf,
  indexes: indexDefs.map((item) => ({
    code: item.code,
    name: item.name,
    close: quotes[tc(item.code)]?.close ?? 0,
    changePct: quotes[tc(item.code)]?.changePct ?? 0,
  })),
  stats,
};
const iv = webcrypto.getRandomValues(new Uint8Array(12));
const aesKey = await webcrypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt']);
const plaintext = new TextEncoder().encode(JSON.stringify(payload));
const encrypted = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plaintext);
fs.writeFileSync('snapshot.json', JSON.stringify({
  v: 1,
  iv: Buffer.from(iv).toString('base64'),
  data: Buffer.from(encrypted).toString('base64'),
}));
console.log(JSON.stringify({ tradeDate, fetchedAt, quoteAsOf, quotes: Object.keys(quotes).length, coverage, stats }));
