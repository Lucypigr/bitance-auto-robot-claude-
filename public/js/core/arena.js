// 對戰 AI：使用者和幾位 AI 交易員在同一段歷史行情、同一筆資金下比賽，期間結束時「報酬率」最高的贏。
// 公平性：每位 AI 都有自己的 ReplaySession（和使用者用同一套成交、手續費、滑價、強平規則），
// 只在每根 K 線收盤後、用「到這根為止」的資料做決定，單子在下一根開盤成交——和使用者完全一樣，沒有偷看未來。
// AI 會做和真人一樣的「臨場調整」：浮盈後把停損移到成本價、移動停損、連虧後暫停、行情劇烈時不進場。
import { ReplaySession, HISTORY_BARS } from './replay.js';
import * as I from './indicators.js';
import { makeRng, DAY } from './util.js';

/** 比賽期間（以時間計；台股以交易日計） */
export const ARENA_DURATIONS = [
  { key: '1d', label: '當沖（1 天）', ms: DAY, tw: 0 },
  { key: '3d', label: '3 天', ms: 3 * DAY, tw: 0 },
  { key: '1w', label: '1 週', ms: 7 * DAY, tw: 5 },
  { key: '2w', label: '2 週', ms: 14 * DAY, tw: 10 },
  { key: '1m', label: '1 個月', ms: 30 * DAY, tw: 21 },
  { key: '3m', label: '3 個月', ms: 90 * DAY, tw: 63 },
];
export const MAX_ARENA_BARS = 9000;

/** 期間 → K 線根數（太少或太多都給白話的錯誤訊息） */
export function arenaBars(ds, key) {
  const d = ARENA_DURATIONS.find((x) => x.key === key);
  if (!d) throw new Error('比賽期間不正確');
  if (ds.market === 'tw') {
    if (!d.tw) throw new Error('台股是日 K 線，沒辦法比當沖或 3 天：請選 1 週以上');
    return d.tw;
  }
  const bars = Math.round(d.ms / ds.baseMs);
  if (bars < 6) throw new Error(`執行週期太大：${d.label}只有 ${bars} 根 K 線，請把步驟 1 的執行週期調小（當沖建議 5 分或 15 分）`);
  if (bars > MAX_ARENA_BARS) throw new Error(`${d.label}用目前的執行週期有 ${bars} 根 K 線，太多了：請把執行週期調大（例如 1 個月用 15 分或 1 小時、3 個月用 1 小時以上）`);
  return bars;
}

/** 起點：latest＝比賽結束在最新一根；random＝隨機（隱藏日期） */
export function arenaStart(ds, si, startKey, bars, rng = Math.random) {
  const S = ds.symbols[si];
  const minIdx = S.first + HISTORY_BARS;
  const room = S.last - bars - minIdx;
  if (room < 0) {
    const need = ds.market === 'tw' ? Math.ceil(((bars + HISTORY_BARS) * 7) / 5) + 5 : Math.ceil(((bars + HISTORY_BARS) * ds.baseMs) / DAY) + 1;
    throw new Error(`載入的資料不夠比這麼長：請把步驟 1 的「回測資料長度」調到至少 ${need} 天（比賽前要先有 ${HISTORY_BARS} 根歷史 K 線可以看）`);
  }
  if (startKey === 'random') return minIdx + Math.floor(rng() * (room + 1));
  return S.last - bars;
}

const r1 = (x) => Math.round(x * 10) / 10;
const clampPct = (x, lo, hi) => r1(Math.min(hi, Math.max(lo, x)));
const crossUp = (a, b, i) => a[i - 1] <= b[i - 1] && a[i] > b[i];
const crossDn = (a, b, i) => a[i - 1] >= b[i - 1] && a[i] < b[i];
const ok = (...xs) => xs.every(Number.isFinite);
const floor2 = (x) => Math.floor(x * 100) / 100;

/** 依「停損時最多虧掉資金的 risk 比例」決定投入金額（真正的交易員怎麼下注） */
function sizeByRisk(cash, slPct, lev, risk, maxFrac) {
  const cap = cash * maxFrac;
  if (!(slPct > 0)) return floor2(cap);
  return floor2(Math.min(cap, (cash * risk) / ((slPct / 100) * lev)));
}

/**
 * 持倉管理（臨場調整）：浮盈 ≥ 1R → 停損移到成本價；≥ 2R → 以「最高收盤 − k×ATR」移動停損（只往有利方向移）
 * 回傳要做的調整或 null
 */
function manage(st, { i, v, cur, dir }, k = 2.5) {
  if (!cur || !ok(v.atr[i])) return null;
  const price = v.c[i];
  const avg = cur.avgNow || cur.entryPrice;
  const R = st.R > 0 ? st.R : (2 * v.atr[i]) / 100;
  const gain = dir * (price / avg - 1);
  st.peak = st.peak ? (dir > 0 ? Math.max(st.peak, price) : Math.min(st.peak, price)) : price;
  const slNow = cur.slNow > 0 ? cur.slNow : NaN;
  const better = (p) => Number.isNaN(slNow) || (dir > 0 ? p > slNow * 1.0005 : p < slNow * 0.9995);
  if (gain >= 2 * R) {
    const p = st.peak * (1 - (dir * k * v.atr[i]) / 100);
    if ((dir > 0 ? p < price : p > price) && better(p) && (!st.trail || Math.abs(p - slNow) / price > v.atr[i] / 400)) {
      const first = !st.trail; st.trail = true; st.be = true;
      return { act: 'sl', price: p, note: first ? `浮盈已達 ${(gain / R).toFixed(1)}R，開始移動停損（最高點回落 ${k}×ATR 就出場）` : null };
    }
  } else if (gain >= R && !st.be) {
    st.be = true;
    if (better(avg)) return { act: 'sl', price: avg, note: `浮盈達 1R（${(gain * 100).toFixed(1)}%），停損移到成本價，這筆最差打平` };
  }
  return null;
}

/** 共用的「不該進場」濾網：行情劇烈（ATR 是平常的 2.5 倍以上）、連虧後冷靜期 */
function blocked(st, { i, v }) {
  if (st.coolUntil && i < st.coolUntil) return true;
  return ok(v.atr[i], v.atrAvg[i]) && v.atr[i] > 2.5 * v.atrAvg[i];
}

const trendSignal = (v, i) => {
  if (!ok(v.ema20[i], v.ema50[i], v.ema20[i - 1], v.ema50[i - 1], v.adx[i], v.ema200[i])) return 0;
  if (crossUp(v.ema20, v.ema50, i) && v.adx[i] >= 20 && v.c[i] > v.ema200[i]) return 1;
  if (crossDn(v.ema20, v.ema50, i) && v.adx[i] >= 20 && v.c[i] < v.ema200[i]) return -1;
  // 已經有趨勢時的「回檔再上」：碰到 EMA20 後收紅
  if (v.ema20[i] > v.ema50[i] && v.ema50[i] > v.ema200[i] && v.adx[i] >= 25 && v.l[i] <= v.ema20[i] && v.c[i] > v.ema20[i] && v.c[i] > v.o[i]) return 1;
  if (v.ema20[i] < v.ema50[i] && v.ema50[i] < v.ema200[i] && v.adx[i] >= 25 && v.h[i] >= v.ema20[i] && v.c[i] < v.ema20[i] && v.c[i] < v.o[i]) return -1;
  return 0;
};
const revertSignal = (v, i) => {
  if (!ok(v.rsi[i - 1], v.er[i], v.adx[i], v.bb.lower[i], v.bb.upper[i])) return 0;
  if (v.er[i] >= 0.35 || v.adx[i] >= 30) return 0;
  const lowRsi = Math.min(v.rsi[i - 1], v.rsi[i]); const highRsi = Math.max(v.rsi[i - 1], v.rsi[i]);
  const touchLow = v.l[i] < v.bb.lower[i] || v.l[i - 1] < v.bb.lower[i - 1];
  const touchHigh = v.h[i] > v.bb.upper[i] || v.h[i - 1] > v.bb.upper[i - 1];
  if (lowRsi < 32 && touchLow && v.c[i] > v.o[i] && v.c[i] > v.c[i - 1]) return 1; // 超賣、碰下軌後收紅（確認止跌）
  if (highRsi > 68 && touchHigh && v.c[i] < v.o[i] && v.c[i] < v.c[i - 1]) return -1;
  return 0;
};
const breakoutSignal = (v, i) => {
  if (!ok(v.don.upper[i - 1], v.don.lower[i - 1], v.adx[i], v.adx[i - 3])) return 0;
  const volOk = !(v.volAvg[i] > 0) || v.vol[i] > 1.3 * v.volAvg[i]; // 有成交量資料才檢查放量
  if (v.c[i] > v.don.upper[i - 1] && volOk && v.adx[i] > v.adx[i - 3]) return 1;
  if (v.c[i] < v.don.lower[i - 1] && volOk && v.adx[i] > v.adx[i - 3]) return -1;
  return 0;
};

/**
 * 每位 AI：create() 產生一個有「記憶」的交易員；decide(ctx) 回傳動作：
 *  {act:'open', dir, sl, tp, lev, risk, maxFrac, note} | {act:'close', note} | {act:'sl', price, note} | null
 * ctx = {i, v, pos（1/-1/0）, cur（持倉狀態）, perp, rng, first, costs, sess}
 */
export const BOTS = [
  {
    key: 'trend', name: '趨勢阿哲', avatar: '📈', level: '進階',
    style: '順勢：均線交叉＋ADX，回檔再上也會加入',
    desc: 'EMA20 上穿 EMA50、ADX ≥ 20 且在 EMA200 之上做多（相反做空）；多頭排列中回檔碰 EMA20 再收紅也會進場。停損 2×ATR、每筆最多虧資金 1.5%；浮盈 1R 移到成本價、2R 後移動停損；均線反向交叉就出場；連虧 3 次休息、行情劇烈時不進場。',
    create() {
      const st = {};
      return {
        st,
        decide(ctx) {
          const { i, v, pos, perp } = ctx;
          if (pos > 0 && crossDn(v.ema20, v.ema50, i)) return { act: 'close', note: 'EMA20 跌破 EMA50，趨勢轉弱，出場' };
          if (pos < 0 && crossUp(v.ema20, v.ema50, i)) return { act: 'close', note: 'EMA20 站上 EMA50，空頭轉弱，出場' };
          if (pos) return manage(st, { ...ctx, dir: pos });
          if (blocked(st, ctx)) return null;
          const s = trendSignal(v, i);
          if (!s || (s < 0 && !perp) || !ok(v.atr[i])) return null;
          return { act: 'open', dir: s > 0 ? 'long' : 'short', sl: clampPct(2 * v.atr[i], 0.3, 30), tp: 0, lev: perp ? 3 : 1, risk: 0.015, maxFrac: 0.8,
            note: `${s > 0 ? '多頭' : '空頭'}趨勢（ADX ${v.adx[i].toFixed(0)}、價格在 EMA200 ${s > 0 ? '之上' : '之下'}）→ ${s > 0 ? '做多' : '做空'}` };
        },
      };
    },
  },
  {
    key: 'revert', name: '反轉小雅', avatar: '🔄', level: '進階',
    style: '逆勢：只在震盪時，超賣止跌才買、超買轉弱才空',
    desc: '只在震盪行情（ER < 0.35 且 ADX < 30）出手：RSI 超賣、碰到布林下軌後「收紅確認止跌」才做多（相反做空）；回到布林中線就獲利了結。停損 1.5×ATR、每筆最多虧 1%；持有超過 40 根還沒回到中線就出場。',
    create() {
      const st = {};
      return {
        st,
        decide(ctx) {
          const { i, v, pos, perp, cur } = ctx;
          if (pos > 0 && v.c[i] >= v.bb.mid[i]) return { act: 'close', note: '回到布林中線，獲利了結' };
          if (pos < 0 && v.c[i] <= v.bb.mid[i]) return { act: 'close', note: '回到布林中線，獲利了結' };
          if (pos && cur && ctx.sess.cursor - cur.entryIdx >= 40) return { act: 'close', note: '等了 40 根還沒回到中線，判斷錯了，出場' };
          if (pos) return manage(st, { ...ctx, dir: pos }, 2);
          if (blocked(st, ctx)) return null;
          const s = revertSignal(v, i);
          if (!s || (s < 0 && !perp) || !ok(v.atr[i])) return null;
          return { act: 'open', dir: s > 0 ? 'long' : 'short', sl: clampPct(1.5 * v.atr[i], 0.3, 30), tp: 0, lev: perp ? 2 : 1, risk: 0.01, maxFrac: 0.8,
            note: `震盪行情（ER ${v.er[i].toFixed(2)}），RSI ${s > 0 ? '超賣' : '超買'}後${s > 0 ? '收紅止跌' : '收黑轉弱'} → ${s > 0 ? '做多' : '做空'}，目標布林中線` };
        },
      };
    },
  },
  {
    key: 'breakout', name: '突破阿強', avatar: '🚀', level: '進階',
    style: '突破：放量創 20 根新高就追、新低就空',
    desc: '收盤突破前 20 根最高價、而且放量（成交量 > 平均 1.3 倍）、ADX 上升才追多（相反做空）；停損 2×ATR、不設停利，浮盈後移動停損（3×ATR）讓獲利奔跑，跌回通道中線就出場。',
    create() {
      const st = {};
      return {
        st,
        decide(ctx) {
          const { i, v, pos, perp } = ctx;
          if (pos > 0 && v.c[i] < v.don.mid[i]) return { act: 'close', note: '跌回唐奇安通道中線，出場' };
          if (pos < 0 && v.c[i] > v.don.mid[i]) return { act: 'close', note: '漲回唐奇安通道中線，出場' };
          if (pos) return manage(st, { ...ctx, dir: pos }, 3);
          if (blocked(st, ctx)) return null;
          const s = breakoutSignal(v, i);
          if (!s || (s < 0 && !perp) || !ok(v.atr[i])) return null;
          return { act: 'open', dir: s > 0 ? 'long' : 'short', sl: clampPct(2 * v.atr[i], 0.3, 30), tp: 0, lev: perp ? 2 : 1, risk: 0.015, maxFrac: 0.8,
            note: `收盤${s > 0 ? '突破前 20 根最高價' : '跌破前 20 根最低價'}，放量且 ADX 上升 → 追${s > 0 ? '多' : '空'}` };
        },
      };
    },
  },
  {
    key: 'master', name: 'AI 大師', avatar: '🧠', level: '高手',
    style: '看盤勢切換打法：趨勢時順勢、震盪時高拋低吸、亂時不做',
    desc: '先判斷盤勢：ER ≥ 0.3 或 ADX ≥ 25 是趨勢盤，只順著 EMA50/EMA200 與 DI 的方向、在回檔後重新轉強（RSI 回升或碰 EMA20 收紅）時進場；ER < 0.25 且 ADX < 25 是震盪盤，用超買超賣反轉；其他或行情劇烈時空手。每筆最多虧 1%，浮盈後保本、移動停損；盤勢翻轉就出場；連虧 3 次休息 20 根。',
    create() {
      const st = {};
      return {
        st,
        decide(ctx) {
          const { i, v, pos, perp } = ctx;
          if (!ok(v.ema50[i], v.ema200[i], v.adx[i], v.er[i], v.rsi[i], v.rsi[i - 1], v.atr[i])) return null;
          const up = v.ema50[i] > v.ema200[i] && v.plusDI[i] > v.minusDI[i];
          const dn = v.ema50[i] < v.ema200[i] && v.plusDI[i] < v.minusDI[i];
          const trending = v.er[i] >= 0.3 || v.adx[i] >= 25;
          const ranging = v.er[i] < 0.25 && v.adx[i] < 25;
          if (pos) {
            if (st.mode === 'trend' && ((pos > 0 && dn) || (pos < 0 && up))) return { act: 'close', note: '盤勢翻轉（均線與 DI 都轉向），出場' };
            if (st.mode === 'range' && ((pos > 0 && v.c[i] >= v.bb.mid[i]) || (pos < 0 && v.c[i] <= v.bb.mid[i]))) return { act: 'close', note: '震盪盤回到中線，獲利了結' };
            if (st.mode === 'range' && trending) return { act: 'close', note: '震盪盤變成趨勢盤，逆勢單先出場' };
            return manage(st, { ...ctx, dir: pos }, st.mode === 'trend' ? 3 : 2);
          }
          if (blocked(st, ctx)) return null;
          const lev = perp ? 3 : 1;
          if (trending) {
            const ts = trendSignal(v, i);
            if (up && ((v.rsi[i - 1] < 48 && v.rsi[i] >= 48) || ts > 0) && v.c[i] > v.ema50[i]) { st.mode = 'trend'; return { act: 'open', dir: 'long', sl: clampPct(2 * v.atr[i], 0.3, 30), tp: 0, lev, risk: 0.01, maxFrac: 0.8, note: `趨勢盤（ER ${v.er[i].toFixed(2)}、ADX ${v.adx[i].toFixed(0)}）多頭，回檔後 RSI 重新轉強 → 做多` }; }
            if (perp && dn && ((v.rsi[i - 1] > 52 && v.rsi[i] <= 52) || ts < 0) && v.c[i] < v.ema50[i]) { st.mode = 'trend'; return { act: 'open', dir: 'short', sl: clampPct(2 * v.atr[i], 0.3, 30), tp: 0, lev, risk: 0.01, maxFrac: 0.8, note: `趨勢盤（ER ${v.er[i].toFixed(2)}、ADX ${v.adx[i].toFixed(0)}）空頭，反彈後 RSI 重新轉弱 → 做空` }; }
          } else if (ranging) {
            const s = revertSignal(v, i);
            if (s && (s > 0 || perp)) { st.mode = 'range'; return { act: 'open', dir: s > 0 ? 'long' : 'short', sl: clampPct(1.5 * v.atr[i], 0.3, 30), tp: 0, lev: perp ? 2 : 1, risk: 0.01, maxFrac: 0.8, note: `震盪盤（ER ${v.er[i].toFixed(2)}），${s > 0 ? '超賣止跌 → 低接做多' : '超買轉弱 → 高空'}` }; }
          }
          return null;
        },
      };
    },
  },
  {
    key: 'learner', name: '學習型 AI', avatar: '📚', level: '高手',
    style: '邊比賽邊學：看最近哪種打法有效就用哪種',
    desc: '同時追蹤「順勢、反轉、突破」三種訊號，在最近 400 根已經知道結果的訊號裡（只用過去，沒有偷看未來），算每種打法扣掉成本後平均每次賺多少，只跟著最近表現最好、而且是賺錢的那一種；全部都不賺就空手。停損 2×ATR、停利 3×ATR，浮盈後保本。',
    create() {
      const st = {};
      return {
        st,
        decide(ctx) {
          const { i, v, pos, perp } = ctx;
          if (pos) {
            const sc = v.learn.score(i, st.using);
            if (sc && sc.avg < 0) return { act: 'close', note: `「${LEARN_NAMES[st.using]}」最近轉為虧損（平均 ${(sc.avg * 100).toFixed(2)}%），先出場` };
            return manage(st, { ...ctx, dir: pos }, 2.5);
          }
          if (blocked(st, ctx) || !ok(v.atr[i])) return null;
          const best = v.learn.best(i);
          if (!best) return null;
          const s = v.sig[best.key][i];
          if (!s || (s < 0 && !perp)) return null;
          st.using = best.key;
          return { act: 'open', dir: s > 0 ? 'long' : 'short', sl: clampPct(2 * v.atr[i], 0.3, 30), tp: clampPct(3 * v.atr[i], 0.5, 100), lev: perp ? 2 : 1, risk: 0.012, maxFrac: 0.8,
            note: `最近 ${LEARN_WINDOW} 根裡「${LEARN_NAMES[best.key]}」訊號 ${best.n} 次、扣成本平均每次 ${best.avg >= 0 ? '+' : ''}${(best.avg * 100).toFixed(2)}%，表現最好 → 跟著${s > 0 ? '做多' : '做空'}` };
        },
      };
    },
  },
  {
    key: 'hold', name: '抱緊阿婆', avatar: '👵', level: '基準', passive: true,
    style: '買進持有：一開始全買、什麼都不做',
    desc: '第一根就把資金全部買進（1 倍、不設停損停利），一路抱到比賽結束。用來當「什麼都不做」的比較基準。',
    create() {
      return { st: {}, decide({ pos, first }) { return first && !pos ? { act: 'open', dir: 'long', sl: 0, tp: 0, lev: 1, risk: 1, maxFrac: 0.98, note: '一開始就全部買進，抱到最後' } : null; } };
    },
  },
  {
    key: 'monkey', name: '亂槍猴子', avatar: '🐒', level: '基準',
    style: '隨機：丟銅板決定多空（用來看「運氣」有多大）',
    desc: '空手時每根 K 線約 1/8 機率隨機做多或做空；停損停利都是 2×ATR、投入一半資金。如果你輸給猴子，代表這段時間運氣的影響很大。',
    create() {
      return {
        st: {},
        decide({ i, v, pos, perp, rng }) {
          if (pos || !ok(v.atr[i]) || rng() >= 0.125) return null;
          const dir = perp && rng() < 0.5 ? 'short' : 'long';
          const x = clampPct(2 * v.atr[i], 0.3, 30);
          return { act: 'open', dir, sl: x, tp: x, lev: 1, risk: 1, maxFrac: 0.5, note: `丟銅板 → ${dir === 'long' ? '做多' : '做空'}` };
        },
      };
    },
  },
];
export const BOT_MAP = Object.fromEntries(BOTS.map((b) => [b.key, b]));
/** 可以交給「自動交易」的策略（基準選手除外） */
export const AUTOPILOTS = BOTS.filter((b) => b.level !== '基準');

const LEARN_NAMES = { trend: '順勢', revert: '反轉', breakout: '突破' };
const LEARN_WINDOW = 400;
const LEARN_H = 12; // 每個訊號看之後 12 根的結果

/** 指標只算一次（全部是因果指標：第 i 根只用到 i 以前），以「S.first 起算」的相對索引讀取 */
function indicatorsOf(S, costs) {
  const sub = (a) => a.subarray(S.first, S.last + 1);
  const c = sub(S.c); const h = sub(S.h); const l = sub(S.l); const o = sub(S.o);
  const vol = S.v ? sub(S.v) : new Float64Array(c.length);
  const a = I.adx(h, l, c, 14);
  const atr = I.atrPercent(h, l, c, 14);
  const v = {
    off: S.first, c, h, l, o, vol,
    ema20: I.ema(c, 20), ema50: I.ema(c, 50), ema200: I.ema(c, 200), adx: a.adx, plusDI: a.plusDI, minusDI: a.minusDI,
    atr, atrAvg: I.sma(atr.map((x) => (Number.isFinite(x) ? x : 0)), 100), rsi: I.rsi(c, 14), er: I.efficiencyRatio(c, 20),
    bb: I.bollinger(c, 20, 2), don: I.donchian(h, l, 20), volAvg: I.sma(vol, 20),
  };
  // 學習型 AI：三種訊號的「事後結果」前綴和。第 s 個訊號的結果要到第 s+H 根收盤才知道，讀取時只用 s+H ≤ 目前這根的部分
  const n = c.length;
  const cost = 2 * ((costs.fee || 0) + (costs.slippage || 0));
  v.sig = { trend: new Int8Array(n), revert: new Int8Array(n), breakout: new Int8Array(n) };
  const P = {}; const N = {};
  for (const k of Object.keys(v.sig)) {
    const sig = v.sig[k];
    for (let i = 1; i < n; i++) sig[i] = k === 'trend' ? trendSignal(v, i) : k === 'revert' ? revertSignal(v, i) : breakoutSignal(v, i);
    const p = new Float64Array(n + 1); const m = new Int32Array(n + 1);
    for (let s = 0; s < n; s++) {
      const done = sig[s] && s + LEARN_H < n;
      p[s + 1] = p[s] + (done ? sig[s] * (c[s + LEARN_H] / o[s + 1] - 1) - cost : 0);
      m[s + 1] = m[s] + (done ? 1 : 0);
    }
    P[k] = p; N[k] = m;
  }
  v.learn = {
    score(i, k) {
      if (!k) return null;
      const b = i - LEARN_H; // 最後一個「結果已知」的訊號
      if (b < 1) return null;
      const a0 = Math.max(0, b - LEARN_WINDOW);
      const cnt = N[k][b + 1] - N[k][a0];
      return cnt ? { key: k, n: cnt, avg: (P[k][b + 1] - P[k][a0]) / cnt } : null;
    },
    best(i) {
      let best = null;
      for (const k of Object.keys(LEARN_NAMES)) {
        const sc = this.score(i, k);
        if (sc && sc.n >= 5 && sc.avg > 0 && (!best || sc.avg > best.avg)) best = sc;
      }
      return best;
    },
  };
  return v;
}

const posDir = (sess) => (sess.pos ? (sess.pos.order.dir === 'long' ? 1 : -1) : sess.pending ? (sess.pending.dir === 'long' ? 1 : -1) : 0);

export class Arena {
  /** @param {{ds, si, start, capital, costs, bars:number, bots:string[], seed?:number}} o */
  constructor({ ds, si, start, capital, costs, bars, bots = BOTS.map((b) => b.key), seed }) {
    const end = start + bars;
    this.user = new ReplaySession({ ds, si, start, capital, costs, end });
    this.S = this.user.S;
    this.v = indicatorsOf(this.S, costs);
    this.rng = makeRng(seed ?? (start * 2654435761 + si) >>> 0);
    this.perp = ds.market === 'perp';
    this.costs = costs;
    this.bots = bots.filter((k) => BOT_MAP[k]).map((k) => ({ def: BOT_MAP[k], ai: BOT_MAP[k].create(), sess: new ReplaySession({ ds, si, start, capital, costs, end }), first: true, nTrades: 0 }));
    this.feed = []; // AI 動態
    this.auto = null; // 你的自動交易 {def, ai, nTrades}
    this.user.onBar = () => this.autoStep();
    this.user.onBarActive = () => !!this.auto;
    for (const b of this.bots) this.decide(b, b);
  }

  get done() { return this.user.done; }

  /** 讓每位 AI 追上使用者目前播放到的那一根（逐根播放、逐根決策） */
  sync() {
    const target = this.user.cursor;
    for (const b of this.bots) {
      if (b.def.passive && !b.first) { b.sess.fastForward(target); this.afterBar(b, b); continue; }
      while (b.sess.cursor < target) {
        b.sess.lastEvent = null;
        b.sess.step(1, { stopOnExit: false });
        this.afterBar(b, b);
        this.decide(b, b);
      }
    }
  }

  /** 交易結束後：寫動態、更新連虧（連虧 3 次休息 20 根） */
  afterBar(who, b) {
    const sess = b.sess;
    while (b.nTrades < sess.trades.length) {
      const t = sess.trades[b.nTrades++];
      const st = b.ai.st;
      st.streak = t.pnl > 0 ? 0 : (st.streak || 0) + 1;
      st.be = false; st.trail = false; st.peak = 0; st.R = 0;
      if (st.streak >= 3) { st.coolUntil = sess.cursor - this.v.off + 20; st.streak = 0; this.log(who, sess, '連續虧損 3 次，休息 20 根再說（避免情緒化加碼）', 'info'); }
      const reason = { tp: '停利', sl: '停損', trail: '移動停損出場', be: '保本出場', liq: '被強制平倉', time: '平倉', end: '比賽結束結算' }[t.reason] || '出場';
      this.log(who, sess, `${reason}：${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(2)}`, t.pnl >= 0 ? 'good' : 'bad');
    }
    if (sess.lastEvent && sess.lastEvent.kind === 'reject') this.log(who, sess, sess.lastEvent.text, 'info');
  }

  log(who, sess, text, level = 'info') {
    const e = { bot: who.key || who.def.key, name: who.name || who.def.name, avatar: who.avatar || who.def.avatar, bar: sess.cursor - sess.start, text, level, user: !!who.user };
    this.feed.push(e);
  }

  /** who：誰的名義（AI 或「你（自動）」）；b：{ai, sess, first} */
  decide(who, b) {
    const sess = b.sess;
    if (sess.done) return;
    const i = sess.cursor - this.v.off;
    if (i < 4) return;
    const pos = posDir(sess);
    const cur = sess.current;
    const d = b.ai.decide({ i, v: this.v, pos, cur, perp: this.perp, rng: this.rng, first: b.first, costs: this.costs, sess });
    b.first = false;
    if (!d) return;
    try {
      if (d.act === 'close') {
        if (sess.pos && sess.pos.closeAt === null) { sess.close(); this.log(who, sess, d.note, 'info'); }
      } else if (d.act === 'sl') {
        if (sess.pos && sess.pos.closeAt === null) { sess.modify({ slPrice: d.price }); if (d.note) this.log(who, sess, d.note, 'info'); }
      } else if (d.act === 'open' && !pos) {
        const margin = sizeByRisk(sess.cash, d.sl, d.lev, d.risk, d.maxFrac);
        sess.place({ dir: d.dir, margin, lev: d.lev, sl: d.sl, tp: d.tp, note: d.note });
        b.ai.st.R = d.sl / 100;
        this.log(who, sess, `${d.note}（${d.lev}×、投入 ${margin.toFixed(0)}${d.sl ? `、停損 ${d.sl}%` : ''}${d.tp ? `、停利 ${d.tp}%` : ''}）`, d.dir === 'long' ? 'long' : 'short');
      }
    } catch { /* 資金不足、價格不合理等：這根不動作 */ }
  }

  // ---- 你的自動交易（可以隨時開關、換策略；手動下單仍然有效） ----
  setAutopilot(key) {
    if (!key) { this.auto = null; return; }
    const def = BOT_MAP[key];
    if (!def || def.level === '基準') throw new Error('這個策略不能自動交易');
    this.auto = { def, ai: def.create(), sess: this.user, first: false, nTrades: this.user.trades.length, who: { key: 'you', name: `你（自動：${def.name}）`, avatar: '🧑', user: true } };
    if (this.user.pos && this.user.current) this.auto.ai.st.R = this.user.pos.order.sl > 0 ? this.user.pos.order.sl / 100 : 0;
    this.decide(this.auto.who, this.auto); // 切換當下就依目前這根收盤判斷
  }

  autoStep() {
    if (!this.auto) return;
    this.afterBar(this.auto.who, this.auto);
    this.decide(this.auto.who, this.auto);
  }

  /** 揭曉：使用者和 AI 都播放到最後 */
  reveal() {
    this.user.reveal();
    this.sync();
  }

  /** 排名：以期間報酬率（＝淨值，因為每人起始資金相同）排序；相同時交易筆數少的在前 */
  standings() {
    const row = (sess, who) => {
      const st = sess.status();
      return {
        ...who, equity: st.equity, ret: st.ret, trades: st.trades, winRate: st.winRate, mdd: sess.maxDrawdown(),
        pos: st.open ? { dir: st.open.dir, lev: st.open.lev, pnl: st.open.pnl } : null, pending: !!st.pending && !st.open, eq: sess.eq,
      };
    };
    const rows = [row(this.user, { key: 'you', name: '你', avatar: '🧑', isUser: true, style: this.auto ? `自動交易中：${this.auto.def.name}` : '' })]
      .concat(this.bots.map((b) => row(b.sess, { key: b.def.key, name: b.def.name, avatar: b.def.avatar, style: b.def.style, desc: b.def.desc, level: b.def.level })));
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
