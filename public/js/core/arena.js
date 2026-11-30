// 對戰 AI：使用者和幾位「規則型 AI 交易員」在同一段歷史行情、同一筆資金下比賽誰賺得多。
// 公平性：每位 AI 都有自己的 ReplaySession（和使用者用同一套成交、手續費、滑價、強平規則），
// 只在每根 K 線收盤後、用「到這根為止」的資料做決定，單子在下一根開盤成交——和使用者完全一樣，沒有偷看未來。
import { ReplaySession, replayStart, HISTORY_BARS } from './replay.js';
import * as I from './indicators.js';
import { makeRng } from './util.js';

export const ARENA_LENGTHS = [
  { key: '50', label: '50 根（快速一局）', bars: 50 },
  { key: '100', label: '100 根', bars: 100 },
  { key: '200', label: '200 根', bars: 200 },
  { key: 'all', label: '播到資料最後一根', bars: Infinity },
];

const r1 = (x) => Math.round(x * 10) / 10;
const clampPct = (x, lo, hi) => r1(Math.min(hi, Math.max(lo, x)));
const crossUp = (a, b, i) => a[i - 1] <= b[i - 1] && a[i] > b[i];
const crossDn = (a, b, i) => a[i - 1] >= b[i - 1] && a[i] < b[i];
const ok = (...xs) => xs.every(Number.isFinite);

/**
 * 每位 AI：decide(ctx) 回傳 null、{act:'open', dir, sl, tp, lev, frac, note} 或 {act:'close', note}
 * ctx = {i（目前已收盤的最後一根，對應指標陣列的位置）, v（指標）, c（收盤價陣列）, pos（目前持倉方向 1/-1/0）, perp, rng, first（是否第一次決策）}
 */
export const BOTS = [
  {
    key: 'trend', name: '趨勢阿哲', avatar: '📈',
    style: '順勢：均線交叉＋ADX 確認有趨勢才進場',
    desc: 'EMA20 上穿 EMA50 且 ADX ≥ 20 做多（下穿做空）；停損 2×ATR、停利 4×ATR，均線反向交叉就平倉。',
    decide({ i, v, pos, perp }) {
      const { ema20, ema50, adx, atr } = v;
      if (!ok(ema20[i], ema50[i], ema20[i - 1], ema50[i - 1])) return null;
      if (pos > 0 && crossDn(ema20, ema50, i)) return { act: 'close', note: 'EMA20 跌破 EMA50，趨勢轉弱，平倉' };
      if (pos < 0 && crossUp(ema20, ema50, i)) return { act: 'close', note: 'EMA20 站上 EMA50，空頭轉弱，平倉' };
      if (pos || !ok(adx[i], atr[i])) return null;
      const order = { sl: clampPct(2 * atr[i], 0.3, 30), tp: clampPct(4 * atr[i], 0.6, 200), lev: perp ? 3 : 1, frac: 0.5 };
      if (crossUp(ema20, ema50, i) && adx[i] >= 20) return { act: 'open', dir: 'long', ...order, note: `EMA20 上穿 EMA50，ADX ${adx[i].toFixed(0)} 顯示有趨勢 → 做多` };
      if (perp && crossDn(ema20, ema50, i) && adx[i] >= 20) return { act: 'open', dir: 'short', ...order, note: `EMA20 下穿 EMA50，ADX ${adx[i].toFixed(0)} 顯示有趨勢 → 做空` };
      return null;
    },
  },
  {
    key: 'revert', name: '反轉小雅', avatar: '🔄',
    style: '逆勢：震盪行情裡跌深買、漲多空',
    desc: '行情效率 ER < 0.35（偏震盪）時，RSI < 30 且跌破布林下軌做多（RSI > 70 且突破上軌做空）；停損 1.5×ATR、停利 2×ATR，RSI 回到 50 就平倉。',
    decide({ i, v, c, pos, perp }) {
      const { rsi, er, bb, atr } = v;
      if (!ok(rsi[i])) return null;
      if (pos > 0 && rsi[i] >= 50) return { act: 'close', note: `RSI 回到 ${rsi[i].toFixed(0)}，反彈到位，平倉` };
      if (pos < 0 && rsi[i] <= 50) return { act: 'close', note: `RSI 回到 ${rsi[i].toFixed(0)}，回落到位，平倉` };
      if (pos || !ok(er[i], bb.lower[i], bb.upper[i], atr[i]) || er[i] >= 0.35) return null;
      const order = { sl: clampPct(1.5 * atr[i], 0.3, 30), tp: clampPct(2 * atr[i], 0.4, 100), lev: perp ? 2 : 1, frac: 0.5 };
      if (rsi[i] < 30 && c[i] < bb.lower[i]) return { act: 'open', dir: 'long', ...order, note: `震盪行情（ER ${er[i].toFixed(2)}），RSI ${rsi[i].toFixed(0)} 超賣且跌破布林下軌 → 抄底做多` };
      if (perp && rsi[i] > 70 && c[i] > bb.upper[i]) return { act: 'open', dir: 'short', ...order, note: `震盪行情（ER ${er[i].toFixed(2)}），RSI ${rsi[i].toFixed(0)} 超買且突破布林上軌 → 摸頂做空` };
      return null;
    },
  },
  {
    key: 'breakout', name: '突破阿強', avatar: '🚀',
    style: '突破：創 20 根新高就追、新低就空',
    desc: '收盤突破前 20 根最高價做多（跌破最低價做空）；停損 2×ATR、不設停利，收盤回到通道中線就出場（讓獲利奔跑）。',
    decide({ i, v, c, pos, perp }) {
      const { don, atr } = v;
      if (!ok(don.upper[i - 1], don.lower[i - 1], don.mid[i])) return null;
      if (pos > 0 && c[i] < don.mid[i]) return { act: 'close', note: '收盤跌回唐奇安通道中線，突破失敗或走完，出場' };
      if (pos < 0 && c[i] > don.mid[i]) return { act: 'close', note: '收盤漲回唐奇安通道中線，出場' };
      if (pos || !ok(atr[i])) return null;
      const order = { sl: clampPct(2 * atr[i], 0.3, 30), tp: 0, lev: perp ? 2 : 1, frac: 0.5 };
      if (c[i] > don.upper[i - 1]) return { act: 'open', dir: 'long', ...order, note: '收盤突破前 20 根最高價 → 追多' };
      if (perp && c[i] < don.lower[i - 1]) return { act: 'open', dir: 'short', ...order, note: '收盤跌破前 20 根最低價 → 追空' };
      return null;
    },
  },
  {
    key: 'hold', name: '抱緊阿婆', avatar: '👵',
    style: '買進持有：一開始全買、什麼都不做',
    desc: '第一根就把資金全部買進（1 倍、不設停損停利），一路抱到比賽結束。用來當「什麼都不做」的比較基準。',
    decide({ pos, first }) {
      if (first && !pos) return { act: 'open', dir: 'long', sl: 0, tp: 0, lev: 1, frac: 0.98, note: '一開始就全部買進，抱到最後' };
      return null;
    },
  },
  {
    key: 'monkey', name: '亂槍猴子', avatar: '🐒',
    style: '隨機：丟銅板決定多空（用來看「運氣」有多大）',
    desc: '空手時每根 K 線約 1/8 機率隨機做多或做空；停損停利都是 2×ATR。如果你輸給猴子，代表這段時間運氣的影響很大。',
    decide({ i, v, pos, perp, rng }) {
      if (pos || !ok(v.atr[i])) return null;
      if (rng() >= 0.125) return null;
      const dir = perp && rng() < 0.5 ? 'short' : 'long';
      const x = clampPct(2 * v.atr[i], 0.3, 30);
      return { act: 'open', dir, sl: x, tp: x, lev: 1, frac: 0.5, note: `丟銅板 → ${dir === 'long' ? '做多' : '做空'}` };
    },
  },
];
export const BOT_MAP = Object.fromEntries(BOTS.map((b) => [b.key, b]));

/** 對戰起點：隨機模式會留下足夠的回合長度 */
export function arenaStart(ds, si, offsetKey, bars, rng = Math.random) {
  if (offsetKey !== 'random' || !Number.isFinite(bars)) return replayStart(ds, si, offsetKey, rng);
  const S = ds.symbols[si];
  const minIdx = S.first + HISTORY_BARS;
  if (S.last - minIdx < 10) throw new Error('資料太少，無法比賽：請把步驟 1 的「回測資料長度」調長');
  const room = Math.max(1, S.last - minIdx - Math.min(bars, S.last - minIdx - 10));
  return minIdx + Math.floor(rng() * room);
}

/** 指標只算一次（全部是因果指標：第 i 根只用到 i 以前），回傳以 S 的絕對索引讀取的陣列 */
function indicatorsOf(S) {
  const sub = (a) => a.subarray(S.first, S.last + 1);
  const c = sub(S.c); const h = sub(S.h); const l = sub(S.l);
  return {
    off: S.first,
    ema20: I.ema(c, 20), ema50: I.ema(c, 50), adx: I.adx(h, l, c, 14).adx, atr: I.atrPercent(h, l, c, 14),
    rsi: I.rsi(c, 14), er: I.efficiencyRatio(c, 20), bb: I.bollinger(c, 20, 2), don: I.donchian(h, l, 20), c,
  };
}

const posDir = (sess) => (sess.pos ? (sess.pos.order.dir === 'long' ? 1 : -1) : sess.pending ? (sess.pending.dir === 'long' ? 1 : -1) : 0);

export class Arena {
  /** @param {{ds, si, start, capital, costs, bars?:number, bots:string[], seed?:number}} o */
  constructor({ ds, si, start, capital, costs, bars = Infinity, bots = BOTS.map((b) => b.key), seed }) {
    const end = Number.isFinite(bars) ? start + bars : undefined;
    this.user = new ReplaySession({ ds, si, start, capital, costs, end });
    this.S = this.user.S;
    this.v = indicatorsOf(this.S);
    this.rng = makeRng(seed ?? (start * 2654435761 + si) >>> 0);
    this.perp = ds.market === 'perp';
    this.bots = bots.filter((k) => BOT_MAP[k]).map((k) => ({ def: BOT_MAP[k], sess: new ReplaySession({ ds, si, start, capital, costs, end }), log: [], first: true }));
    this.feed = []; // AI 動態（新的在後面）
    for (const b of this.bots) this.decide(b);
  }

  get done() { return this.user.done; }

  /** 讓每位 AI 追上使用者目前播放到的那一根（逐根播放、逐根決策） */
  sync() {
    const target = this.user.cursor;
    for (const b of this.bots) {
      while (b.sess.cursor < target) {
        b.sess.lastEvent = null;
        b.sess.step(1, { stopOnExit: false });
        const ev = b.sess.lastEvent;
        if (ev && ev.kind === 'exit') this.log(b, `${{ tp: '停利', sl: '停損', liq: '被強制平倉', time: '平倉', end: '比賽結束結算' }[ev.trade.reason] || '出場'}：${ev.trade.pnl >= 0 ? '+' : ''}${ev.trade.pnl.toFixed(2)}`, ev.trade.pnl >= 0 ? 'good' : 'bad');
        if (ev && ev.kind === 'reject') this.log(b, ev.text, 'info');
        this.decide(b);
      }
    }
  }

  log(b, text, level = 'info') {
    const e = { bot: b.def.key, name: b.def.name, avatar: b.def.avatar, bar: b.sess.cursor - b.sess.start, text, level };
    b.log.push(e);
    this.feed.push(e);
  }

  decide(b) {
    const sess = b.sess;
    if (sess.done) return;
    const i = sess.cursor - this.v.off;
    if (i < 1) return;
    const pos = posDir(sess);
    const d = b.def.decide({ i, v: this.v, c: this.v.c, pos, perp: this.perp, rng: this.rng, first: b.first });
    b.first = false;
    if (!d) return;
    if (d.act === 'close') {
      if (sess.pos && sess.pos.closeAt === null) { sess.close(); this.log(b, d.note, 'info'); }
      return;
    }
    if (pos) return;
    const margin = Math.floor(sess.cash * d.frac * 100) / 100;
    try {
      sess.place({ dir: d.dir, margin, lev: d.lev, sl: d.sl, tp: d.tp, note: d.note });
      this.log(b, `${d.note}（${d.lev}×、投入 ${margin.toFixed(0)}${d.sl ? `、停損 ${d.sl}%` : ''}${d.tp ? `、停利 ${d.tp}%` : ''}）`, d.dir === 'long' ? 'long' : 'short');
    } catch { /* 資金不足等：這根不下單 */ }
  }

  /** 揭曉：使用者和 AI 都播放到最後 */
  reveal() {
    this.user.reveal();
    this.sync();
  }

  /** 目前排名（以淨值排序；淨值相同時交易筆數少的在前） */
  standings() {
    const row = (sess, who) => {
      const st = sess.status();
      return {
        ...who, equity: st.equity, ret: st.ret, trades: st.trades, winRate: st.winRate, mdd: sess.maxDrawdown(),
        pos: st.open ? { dir: st.open.dir, lev: st.open.lev, pnl: st.open.pnl } : null, pending: !!st.pending, eq: sess.eq,
      };
    };
    const rows = [row(this.user, { key: 'you', name: '你', avatar: '🧑', isUser: true })]
      .concat(this.bots.map((b) => row(b.sess, { key: b.def.key, name: b.def.name, avatar: b.def.avatar, style: b.def.style, desc: b.def.desc })));
    rows.sort((a, b) => b.equity - a.equity || a.trades - b.trades);
    rows.forEach((r, k) => { r.rank = k + 1; });
    return rows;
  }
}

/** 戰績（存在瀏覽器）：每場的名次 */
const REC_KEY = 'bt.arena.record';
export function loadRecord(store = globalThis.localStorage) {
  try { const r = JSON.parse(store.getItem(REC_KEY) || 'null'); if (r && Array.isArray(r.games)) return r; } catch { /* ignore */ }
  return { games: [] };
}
export function saveGame(game, store = globalThis.localStorage) {
  const r = loadRecord(store);
  r.games.push(game);
  r.games = r.games.slice(-100);
  try { store.setItem(REC_KEY, JSON.stringify(r)); } catch { /* ignore */ }
  return r;
}
export function summarizeRecord(r) {
  const n = r.games.length;
  if (!n) return null;
  const firsts = r.games.filter((g) => g.rank === 1).length;
  const avgRank = r.games.reduce((a, g) => a + g.rank, 0) / n;
  const beatHold = r.games.filter((g) => g.beatHold === true).length;
  const holdGames = r.games.filter((g) => g.beatHold !== undefined && g.beatHold !== null).length;
  return { n, firsts, avgRank, beatHold, holdGames };
}
