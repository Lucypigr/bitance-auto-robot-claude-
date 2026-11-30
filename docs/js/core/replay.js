// 模擬下單（K 線回放）：把時間倒回過去，只給使用者看「當時已收盤」的 K 線，讓他下單，再一根一根往前播放，
// 立刻看到這筆是賺是賠。成交、手續費、滑價、停損停利、清算、資金費率全部沿用回測引擎（simulateOneTrade）。
import { simulateOneTrade } from './engine.js';
import { strategyToCfg } from './portfolio.js';

export const REPLAY_OFFSETS = [
  { key: '12h', label: '半天前', ms: 12 * 3600000 },
  { key: '1d', label: '1 天前', ms: 86400000 },
  { key: '3d', label: '3 天前', ms: 3 * 86400000 },
  { key: '7d', label: '1 週前', ms: 7 * 86400000 },
  { key: '30d', label: '1 個月前', ms: 30 * 86400000 },
  { key: 'random', label: '隨機時間點（不告訴你是哪天）', ms: 0 },
];
export const HISTORY_BARS = 200; // 起點之前至少要有多少根歷史 K 線可以看
export const REASON_REPLAY = { tp: '停利', sl: '停損', trail: '移動停損', be: '保本', liq: '強制平倉（清算）', time: '手動平倉', end: '資料結束' };

/** 找出起點：最後一根已收盤 K 線往前推 offsetMs；隨機模式在可用範圍內隨機挑 */
export function replayStart(ds, si, offsetKey, rng = Math.random) {
  const S = ds.symbols[si];
  const minIdx = S.first + HISTORY_BARS;
  const off = REPLAY_OFFSETS.find((o) => o.key === offsetKey);
  if (!off) throw new Error('回推時間不正確');
  if (S.last - minIdx < 10) throw new Error('資料太少，無法模擬：請把步驟 1 的「回測資料長度」調長');
  if (off.key === 'random') return minIdx + Math.floor(rng() * Math.max(1, S.last - minIdx - 20));
  const bars = Math.floor(off.ms / ds.baseMs);
  if (bars < 1) throw new Error(`執行週期太大：${off.label}不到 1 根 K 線，請把執行週期調小（例如 5 分或 15 分）`);
  const idx = S.last - bars;
  if (idx < minIdx) {
    const needDays = Math.ceil(((bars + HISTORY_BARS) * ds.baseMs) / 86400000) + 1;
    throw new Error(`載入的資料不夠往回推到${off.label}：請把步驟 1 的「回測資料長度」調到至少 ${needDays} 天`);
  }
  return idx;
}

export class ReplaySession {
  /**
   * @param {{ds:object, si:number, start:number, capital:number, costs:object}} o
   *   start＝目前看得到的最後一根（已收盤）；下單在下一根開盤成交
   */
  constructor({ ds, si, start, capital, costs, end }) {
    this.ds = ds;
    this.si = si;
    this.S = ds.symbols[si];
    this.cursor = start;
    this.start = start;
    this.end = Number.isFinite(end) ? Math.max(start, Math.min(this.S.last, end)) : this.S.last; // 對戰模式可限制回合長度
    this.capital = capital;
    this.cash = capital; // 已實現淨值
    this.costs = costs;
    this.pending = null; // 已下單、等下一根開盤成交
    this.pos = null; // 持倉中 {k, order, cfg, closeAt}
    this.trades = [];
    this.eq = [capital]; // 每播放一根後的淨值（第 0 個是起點），畫淨值賽跑圖用
  }

  get market() { return this.ds.market; }
  get done() { return this.cursor >= this.end; }

  /** 看得到的 K 線（只到 cursor 為止，沒有未來） */
  candles(maxBars = 300) {
    const S = this.S;
    const from = Math.max(S.first, this.cursor - maxBars + 1);
    const out = [];
    for (let i = from; i <= this.cursor; i++) out.push({ i, o: S.o[i], h: S.h[i], l: S.l[i], c: S.c[i] });
    return out;
  }

  timeOf(i) { return this.ds.times ? this.ds.times[i] : this.ds.t0 + i * this.ds.baseMs; }

  /** 這一根（執行週期）屬於哪一根大週期 K 線（以 UTC 對齊，和幣安相同） */
  bucketOf(i, tfMs) { const t = this.timeOf(i); return Math.floor(t / tfMs) * tfMs; }

  /**
   * 把執行週期的 K 線合成大週期（例如 5 分 → 1 小時），只用到目前這一根為止。
   * 最後一根大週期 K 線若還沒走完，就是「形成中」（partial），和實盤看盤時一樣會跟著每一根更新。
   */
  aggregate(tfMs) {
    const S = this.S;
    const out = [];
    let cur = null;
    if (!(tfMs > this.ds.baseMs)) {
      for (let i = S.first; i <= this.cursor; i++) if (!Number.isNaN(S.o[i])) out.push({ t: this.timeOf(i), o: S.o[i], h: S.h[i], l: S.l[i], c: S.c[i], v: S.v[i] || 0, i0: i, i1: i, partial: false });
      return out;
    }
    for (let i = S.first; i <= this.cursor; i++) {
      if (Number.isNaN(S.o[i])) continue;
      const b = this.bucketOf(i, tfMs);
      if (!cur || cur.t !== b) {
        cur = { t: b, o: S.o[i], h: S.h[i], l: S.l[i], c: S.c[i], v: S.v[i] || 0, i0: i, i1: i, partial: false };
        out.push(cur);
      } else {
        if (S.h[i] > cur.h) cur.h = S.h[i];
        if (S.l[i] < cur.l) cur.l = S.l[i];
        cur.c = S.c[i]; cur.v += S.v[i] || 0; cur.i1 = i;
      }
    }
    if (cur) cur.partial = this.timeOf(cur.i1) + this.ds.baseMs < cur.t + tfMs;
    return out;
  }

  cfgOf(order) {
    const tax = this.market === 'tw' ? (this.S.isEtf ? this.costs.taxEtf ?? 0.001 : this.costs.tax ?? 0.003) : 0;
    const cfg = strategyToCfg({ dir: order.dir, lev: order.lev, sl: order.sl, tp: order.tp, unit: 'pct', posUsdt: order.margin }, this.costs, this.market);
    cfg.feeOut = this.costs.fee + tax;
    return cfg;
  }

  validate(order) {
    if (this.pos || this.pending) return '已經有持倉或掛單：請先平倉或取消';
    if (this.done) return '已經播放到最後一根，沒有下一根可以成交了';
    if (order.dir !== 'long' && order.dir !== 'short') return '請選擇做多或做空';
    if (order.dir === 'short' && this.market !== 'perp') return this.market === 'tw' ? '台股不能做空' : '現貨不能做空（請改用 USDT 永續合約）';
    if (!(order.margin > 0)) return '請輸入投入金額';
    if (order.margin > this.cash + 1e-9) return `投入金額超過可用資金（${this.cash.toFixed(2)}）`;
    const lev = order.lev || 1;
    if (this.market !== 'perp' && lev !== 1) return '只有永續合約可以開槓桿';
    if (!(lev >= 1 && lev <= 125)) return '槓桿必須介於 1 ～ 125 倍';
    if (order.sl < 0 || order.tp < 0 || order.sl >= 100) return '停損停利必須是 0 以上（停損小於 100%）';
    return '';
  }

  /** 下單：以「下一根開盤價」成交（和回測相同，不能用已經看到的收盤價成交） */
  place(order) {
    const o = { dir: order.dir, margin: Number(order.margin), lev: Number(order.lev) || 1, sl: Number(order.sl) || 0, tp: Number(order.tp) || 0 };
    if (order.note) o.note = String(order.note);
    const err = this.validate(o);
    if (err) throw new Error(err);
    this.pending = { ...o, placedAt: this.cursor };
    return this.pending;
  }

  cancel() { this.pending = null; }

  /** 平倉：下一根開盤成交 */
  close() {
    if (this.pending && !this.pos) { this.pending = null; return; }
    if (this.pending && this.pending.reverse) this.pending = null; // 取消反手的開倉部分
    if (this.pos && this.pos.closeAt === null) this.pos.closeAt = this.cursor + 1;
  }

  /** 依目前 cursor 重算持倉（從進場那根開始，用回測引擎） */
  evalPos() {
    const p = this.pos;
    const cfg = { ...p.cfg };
    if (p.closeAt !== null) cfg.maxBars = p.closeAt - p.k;
    cfg.mods = p.mods || [];
    return simulateOneTrade(this.ds, this.S, cfg, p.k, this.cursor + 1, this.cash);
  }

  /** 開倉中的持倉在目前這根收盤時的狀態（step 時算好，給 AI 讀，不用重算） */
  get current() { return this.pos ? this._cur || null : null; }

  /** 往前播放 n 根；遇到持倉被平掉（停損、停利、清算、手動平倉）就停下來，讓使用者看清楚 */
  step(n = 1, { stopOnExit = true } = {}) {
    let moved = 0;
    for (let s = 0; s < n && !this.done; s++) {
      this.cursor++;
      moved++;
      let exited = false;
      let openNet = 0;
      const settle = (r) => {
        const t = { ...r.trade, manual: r.trade.reason === 'time', order: this.pos.order };
        this.cash += r.net;
        this.trades.push(t);
        this.pos = null;
        this._cur = null;
        this.lastEvent = { kind: 'exit', trade: t };
        exited = true;
      };
      // 1) 原本的持倉（含「下一根開盤平倉／反手」）
      if (this.pos) {
        const r = this.evalPos();
        if (r.trade.reason !== 'end' || this.done) settle(r);
        else { openNet = r.net; this._cur = r.trade; }
      }
      // 2) 掛單在這根開盤成交（反手時，舊倉已在上一步平掉）
      if (this.pending && !this.pos) {
        const cfg = this.cfgOf(this.pending);
        this.pos = { k: this.cursor, order: this.pending, cfg, closeAt: null, mods: [] };
        this.pending = null;
        const r = this.evalPos();
        if (!r) { // 買不起（台股整股）或漲停鎖死
          this.pos = null;
          this.lastEvent = { kind: 'reject', text: '沒有成交（金額不夠買 1 股，或開盤漲停鎖死）' };
        } else if (r.trade.reason !== 'end' || this.done) settle(r);
        else { openNet = r.net; this._cur = r.trade; }
      }
      this.eq.push(this.cash + (this.pos ? openNet : 0));
      if (this.onBar) this.onBar(this);
      if (exited && stopOnExit) break;
    }
    return moved;
  }

  // ---- 持倉中途調整：都在「下一根開盤」生效（和真的看盤一樣，看到這根收盤才決定） ----
  _mod(m) {
    if (!this.pos || this.pos.closeAt !== null) throw new Error('目前沒有可以調整的持倉');
    if (this.done) throw new Error('已經播放到最後一根');
    const j = this.cursor + 1;
    if ((m.kind === 'sl' || m.kind === 'tp')) this.pos.mods = this.pos.mods.filter((x) => !(x.j === j && x.kind === m.kind));
    this.pos.mods.push({ ...m, j });
  }

  /** 改停損／停利「價格」（0 或空白＝取消）；檢查方向是否合理 */
  modify({ slPrice, tpPrice }) {
    const cur = this.current;
    const price = this.S.c[this.cursor];
    const d = this.pos && this.pos.order.dir === 'long' ? 1 : -1;
    const P = (x) => String(Number(x.toPrecision(6)));
    if (slPrice !== undefined) {
      const p = Number(slPrice) || 0;
      if (p > 0 && (d > 0 ? p >= price : p <= price)) throw new Error(`${d > 0 ? '做多' : '做空'}的停損價要${d > 0 ? '低於' : '高於'}目前價格 ${P(price)}（不然下一根開盤就會直接停損）`);
      this._mod({ kind: 'sl', price: p });
    }
    if (tpPrice !== undefined) {
      const p = Number(tpPrice) || 0;
      if (p > 0 && (d > 0 ? p <= price : p >= price)) throw new Error(`${d > 0 ? '做多' : '做空'}的停利價要${d > 0 ? '高於' : '低於'}目前價格 ${P(price)}`);
      this._mod({ kind: 'tp', price: p });
    }
    return cur;
  }

  /** 停損移到成本價（保本） */
  breakeven() {
    const cur = this.current;
    if (!cur) throw new Error('目前沒有持倉');
    const avg = cur.avgNow || cur.entryPrice;
    const d = this.pos.order.dir === 'long' ? 1 : -1;
    if (d * (this.S.c[this.cursor] - avg) <= 0) throw new Error('目前還沒有浮盈：把停損移到成本價會馬上被觸發。等價格往有利方向走之後再按「保本」');
    this.modify({ slPrice: avg });
  }

  /** 減倉（市價，下一根開盤成交），frac＝要平掉的比例 */
  reduce(frac = 0.5) { this._mod({ kind: 'reduce', frac }); }

  /** 加碼（市價，下一根開盤成交），margin＝追加的保證金 */
  add(margin) {
    const m = Number(margin);
    if (!(m > 0)) throw new Error('請輸入加碼金額');
    const cur = this.current;
    const used = cur ? cur.marginNow || cur.margin : 0;
    if (m + used > this.cash + 1e-9) throw new Error(`加碼後的保證金超過可用資金（還能加約 ${Math.max(0, this.cash - used).toFixed(2)}）`);
    this._mod({ kind: 'add', margin: m });
  }

  /** 反手：下一根開盤先平掉現在的倉位，同時以相反方向開倉（投入金額、槓桿沿用，停損停利可另外指定） */
  reverse({ sl = 0, tp = 0, margin } = {}) {
    if (!this.pos) throw new Error('目前沒有持倉可以反手');
    if (this.market !== 'perp') throw new Error(this.market === 'tw' ? '台股不能做空' : '現貨不能做空（請改用 USDT 永續合約）');
    const o = this.pos.order;
    const next = { dir: o.dir === 'long' ? 'short' : 'long', margin: Math.min(margin || o.margin, this.cash), lev: o.lev, sl: Number(sl) || 0, tp: Number(tp) || 0 };
    this.close();
    this.pending = { ...next, placedAt: this.cursor, reverse: true };
  }

  /**
   * 快轉到 target（不需要每根決策時用，例如揭曉結果、只會抱著不動的對手）：
   * 持倉只模擬一次到 target，結果和逐根 step 完全相同，但快很多（一個月 5 分 K 也不會卡）
   */
  fastForward(target = this.end) {
    target = Math.min(target, this.end);
    while (this.cursor < target) {
      if (this.pending || (this.onBar && this.onBarActive && this.onBarActive())) { this.step(1, { stopOnExit: false }); continue; }
      if (!this.pos) { while (this.cursor < target) { this.cursor++; this.eq.push(this.cash); } break; }
      const p = this.pos;
      const cfg = { ...p.cfg, mods: p.mods || [] };
      if (p.closeAt !== null) cfg.maxBars = p.closeAt - p.k;
      const marks = new Map();
      const r = simulateOneTrade(this.ds, this.S, cfg, p.k, target + 1, this.cash, (j, net) => marks.set(j, net));
      const stopAt = r.trade.reason !== 'end' || target === this.end ? r.exitIdx : target;
      for (let j = this.cursor + 1; j < stopAt; j++) this.eq.push(this.cash + marks.get(j));
      this.cursor = Math.max(this.cursor, stopAt - 1);
      this.step(1, { stopOnExit: false }); // 出場（或 target）那一根照一般規則結算
    }
  }

  /** 到目前為止的最大回撤（以每根收盤後的淨值計） */
  maxDrawdown() {
    let peak = -Infinity; let mdd = 0;
    for (const e of this.eq) { peak = Math.max(peak, e); if (peak > 0) mdd = Math.max(mdd, 1 - e / peak); }
    return mdd;
  }

  /** 直接揭曉：一路播放到資料結束（持倉會在停損停利觸發時出場，否則以最後一根收盤結算） */
  reveal() {
    this.fastForward(this.end);
  }

  /** 目前狀態：可用資金、持倉的即時損益（若現在平倉）等 */
  status() {
    const S = this.S;
    const price = S.c[this.cursor];
    let open = null;
    let equity = this.cash;
    if (this.pos) {
      const r = this.evalPos();
      const t = r.trade;
      const d = t.dir;
      equity = this.cash + r.net;
      open = {
        dir: d, entryIdx: t.entryIdx, entryPrice: t.entryPrice, avgPrice: t.avgNow, qty: t.qtyNow, margin: t.marginNow, lev: t.lev, notional: t.qtyNow * t.avgNow,
        pnl: r.net, roe: r.net / t.marginNow, fee: t.fee, funding: t.funding,
        liqPrice: this.market === 'perp' ? t.liqNow : null,
        slPrice: t.slNow > 0 ? t.slNow : null,
        tpPrice: t.tpNow > 0 ? t.tpNow : null,
        legs: t.legs || [],
        queued: this.pos.mods.filter((m) => m.j > this.cursor),
        reversing: !!(this.pending && this.pending.reverse),
        closing: this.pos.closeAt !== null, bars: this.cursor - t.entryIdx + 1,
      };
      // 已送出、下一根才生效的停損／停利（畫面上先顯示新的價格）
      for (const m of open.queued) {
        if (m.kind === 'sl') open.slNext = m.price > 0 ? m.price : 0;
        if (m.kind === 'tp') open.tpNext = m.price > 0 ? m.price : 0;
      }
    }
    const closed = this.trades;
    const wins = closed.filter((t) => t.pnl > 0).length;
    return {
      cursor: this.cursor, time: this.ds.times ? this.ds.times[this.cursor] : this.ds.t0 + this.cursor * this.ds.baseMs,
      price, cash: this.cash, equity, open, pending: this.pending,
      realized: this.cash - this.capital, ret: equity / this.capital - 1,
      trades: closed.length, winRate: closed.length ? wins / closed.length : 0,
      barsLeft: this.end - this.cursor, barsPlayed: this.cursor - this.start,
    };
  }
}
