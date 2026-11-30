// 模擬下單（K 線回放）的畫面：像一般看盤一樣可切換 K 線週期、加指標；圖表只畫到目前這一根（沒有未來）
import { esc, decorate, term } from './info.js';
import { tradingChart, chartTime, cssVar } from './charts.js';
import { fmtMoney, fmtPct, fmtPrice, fmtStamp, signClass } from './format.js';
import { REASON_REPLAY } from '../core/replay.js';
import { TF_LABEL, TF_MS, TIMEFRAMES, tfIndex } from '../core/util.js';
import * as I from '../core/indicators.js';
import { reviewTrade, reviewSession } from '../core/review.js';
import { saveGame, loadRecord, summarizeRecord, AUTOPILOTS } from '../core/arena.js';

const VIEW_KEY = 'bt.replay.view';
export const INDICATORS = [
  { key: 'ema20', label: 'EMA20', kind: 'overlay', term: 'ema' },
  { key: 'ema50', label: 'EMA50', kind: 'overlay', term: 'ema' },
  { key: 'ema200', label: 'EMA200', kind: 'overlay', term: 'ema' },
  { key: 'bb', label: '布林通道(20,2)', kind: 'overlay', term: 'bollinger_upper' },
  { key: 'kc', label: 'Keltner(20,10,2)', kind: 'overlay', term: 'keltner' },
  { key: 'don', label: '唐奇安(20)', kind: 'overlay', term: 'donchian' },
  { key: 'st', label: 'Supertrend(10,3)', kind: 'overlay', term: 'supertrend' },
  { key: 'vwap', label: 'VWAP（每日）', kind: 'overlay', term: 'vwap' },
  { key: 'fib', label: '斐波那契（最近波段）', kind: 'overlay', term: 'fibonacci' },
  { key: 'vol', label: '成交量', kind: 'pane', term: 'volume' },
  { key: 'rsi', label: 'RSI(14)', kind: 'pane', term: 'rsi' },
  { key: 'macd', label: 'MACD', kind: 'pane', term: 'macd' },
  { key: 'kd', label: 'KD(9)', kind: 'pane', term: 'kd' },
  { key: 'adx', label: 'ADX/DI(14)', kind: 'pane', term: 'adx' },
  { key: 'atr', label: 'ATR%(14)', kind: 'pane', term: 'atr' },
  { key: 'cci', label: 'CCI(20)', kind: 'pane', term: 'cci' },
  { key: 'mfi', label: 'MFI(14)', kind: 'pane', term: 'mfi' },
  { key: 'obv', label: 'OBV', kind: 'pane', term: 'obv' },
];
const DEFAULT_VIEW = { tf: null, ind: { ema20: true, ema50: true, vol: true, rsi: true } };

function loadView() {
  try { const v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null'); if (v && v.ind) return { tf: null, ind: { ...DEFAULT_VIEW.ind, ...v.ind } }; } catch { /* ignore */ }
  return JSON.parse(JSON.stringify(DEFAULT_VIEW));
}
function saveView(v) { try { localStorage.setItem(VIEW_KEY, JSON.stringify({ ind: v.ind })); } catch { /* ignore */ } }

/** 依目前看得到的 K 線算指標（只用已出現的資料；形成中的那根用它目前的收盤價，和實盤看盤一樣） */
export function buildIndicators(bars, ind, timeFn, tfMs = 3600000) {
  const c = Float64Array.from(bars.map((b) => b.c));
  const h = Float64Array.from(bars.map((b) => b.h));
  const l = Float64Array.from(bars.map((b) => b.l));
  const v = Float64Array.from(bars.map((b) => b.v));
  const pts = (arr) => { const out = []; for (let i = 0; i < arr.length; i++) if (Number.isFinite(arr[i])) out.push({ time: timeFn(bars[i]), value: arr[i] }); return out; };
  const overlays = [];
  const panes = [];
  const EMA_COLORS = { ema20: '#f59e0b', ema50: '#4c82ff', ema200: '#a855f7' };
  for (const k of ['ema20', 'ema50', 'ema200']) if (ind[k]) overlays.push({ key: k, title: k.toUpperCase(), color: EMA_COLORS[k], data: pts(I.ema(c, Number(k.slice(3)))) });
  if (ind.bb) {
    const b = I.bollinger(c, 20, 2);
    overlays.push({ key: 'bbU', title: 'BB上', color: '#14b8a6', dashed: true, data: pts(b.upper) });
    overlays.push({ key: 'bbM', title: '', color: '#14b8a6', dashed: true, data: pts(b.mid) });
    overlays.push({ key: 'bbL', title: 'BB下', color: '#14b8a6', dashed: true, data: pts(b.lower) });
  }
  const up = cssVar('--up'); const dn = cssVar('--down');
  const band = (key, b, color, label) => {
    overlays.push({ key: `${key}U`, title: `${label}上`, color, dashed: true, data: pts(b.upper) });
    overlays.push({ key: `${key}L`, title: `${label}下`, color, dashed: true, data: pts(b.lower) });
  };
  if (ind.kc) band('kc', I.keltner(h, l, c, 20, 10, 2), '#f97316', 'KC');
  if (ind.don) band('don', I.donchian(h, l, 20), '#64748b', '唐奇安');
  if (ind.st) {
    const st = I.supertrend(h, l, c, 10, 3);
    const data = [];
    for (let i = 0; i < bars.length; i++) if (Number.isFinite(st.line[i])) data.push({ time: timeFn(bars[i]), value: st.line[i], color: st.dir[i] > 0 ? up : dn });
    overlays.push({ key: 'st', title: 'ST', color: up, width: 2, data });
  }
  if (ind.vwap) overlays.push({ key: 'vwap', title: 'VWAP', color: '#eab308', data: pts(I.vwap(Float64Array.from(bars.map((b) => b.t)), h, l, c, v, tfMs)) });
  if (ind.fib) {
    const sw = lastSwing(h, l, 5);
    if (sw) {
      const a = Math.min(sw.hi, sw.lo); // 波段起點
      const H = h[sw.hi]; const L = l[sw.lo];
      const upLeg = sw.hi > sw.lo; // 低 → 高：回檔位從高點往下量
      for (const lv of [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]) {
        const price = upLeg ? H - (H - L) * lv : L + (H - L) * lv;
        overlays.push({ key: `fib${lv}`, title: `${+(lv * 100).toFixed(1)}%`, color: lv === 0.618 || lv === 0.382 ? '#a855f7' : '#94a3b8', dashed: true, data: [a, bars.length - 1].map((i) => ({ time: timeFn(bars[i]), value: price })) });
      }
    }
  }
  if (ind.vol) panes.push({ key: 'vol', height: 90, series: [{ key: 'v', type: 'histogram', volume: true, title: '成交量', data: bars.map((b) => ({ time: timeFn(b), value: b.v, color: `${b.c >= b.o ? up : dn}88` })) }] });
  if (ind.rsi) panes.push({ key: 'rsi', height: 110, series: [{ key: 'r', type: 'line', title: 'RSI(14)', color: '#a855f7', data: pts(I.rsi(c, 14)), levels: [{ price: 70, color: dn }, { price: 30, color: up }] }] });
  if (ind.macd) {
    const m = I.macd(c, 12, 26, 9);
    panes.push({ key: 'macd', height: 120, series: [
      { key: 'h', type: 'histogram', title: '', data: pts(m.hist).map((p) => ({ ...p, color: p.value >= 0 ? `${up}99` : `${dn}99` })) },
      { key: 'l', type: 'line', title: 'MACD', color: '#4c82ff', data: pts(m.line) },
      { key: 's', type: 'line', title: '訊號', color: '#f59e0b', data: pts(m.signal) },
    ] });
  }
  if (ind.kd) {
    const k = I.stochastic(h, l, c, 9, 3, 3);
    panes.push({ key: 'kd', height: 110, series: [
      { key: 'k', type: 'line', title: 'K(9)', color: '#4c82ff', data: pts(k.k), levels: [{ price: 80, color: dn }, { price: 20, color: up }] },
      { key: 'd', type: 'line', title: 'D', color: '#f59e0b', data: pts(k.d) },
    ] });
  }
  if (ind.adx) {
    const a = I.adx(h, l, c, 14);
    panes.push({ key: 'adx', height: 110, series: [
      { key: 'a', type: 'line', title: 'ADX(14)', color: '#a855f7', data: pts(a.adx), levels: [{ price: 25, title: '' }] },
      { key: 'p', type: 'line', title: '+DI', color: up, data: pts(a.plusDI) },
      { key: 'm', type: 'line', title: '−DI', color: dn, data: pts(a.minusDI) },
    ] });
  }
  if (ind.atr) panes.push({ key: 'atr', height: 90, series: [{ key: 'a', type: 'line', title: 'ATR%(14)', color: '#0ea5e9', data: pts(I.atrPercent(h, l, c, 14)) }] });
  if (ind.cci) panes.push({ key: 'cci', height: 100, series: [{ key: 'c', type: 'line', title: 'CCI(20)', color: '#14b8a6', data: pts(I.cci(h, l, c, 20)), levels: [{ price: 100, color: dn }, { price: -100, color: up }] }] });
  if (ind.mfi) panes.push({ key: 'mfi', height: 100, series: [{ key: 'm', type: 'line', title: 'MFI(14)', color: '#f97316', data: pts(I.mfi(h, l, c, v, 14)), levels: [{ price: 80, color: dn }, { price: 20, color: up }] }] });
  if (ind.obv) panes.push({ key: 'obv', height: 90, series: [{ key: 'o', type: 'line', title: 'OBV', color: '#64748b', data: pts(I.obv(c, v)) }] });
  return { overlays, panes };
}

/** 最近一段「已確認」的波段（轉折點要等右邊 n 根收盤才確認） */
export function lastSwing(h, l, n = 5) {
  let hi = -1; let lo = -1;
  for (let p = h.length - 1 - n; p >= n && (hi < 0 || lo < 0); p--) {
    let isH = hi < 0; let isL = lo < 0;
    for (let k = p - n; k <= p + n && (isH || isL); k++) {
      if (k === p) continue;
      if (k < p ? h[k] >= h[p] : h[k] > h[p]) isH = false;
      if (k < p ? l[k] <= l[p] : l[k] < l[p]) isL = false;
    }
    if (isH && hi < 0) hi = p;
    if (isL && lo < 0 && p !== hi) lo = p;
  }
  return hi >= 0 && lo >= 0 && hi !== lo ? { hi, lo } : null;
}

export function createReplayUI({ el, toast, onAgain }) {
  let s = null; // ReplaySession
  let opts = {};
  let chart = null;
  let timer = 0;
  let dir = 'long';
  let view = loadView();
  let form = { margin: null, lev: 1, sl: 0, tp: 0 };
  let panelKind = '';
  let arena = null; // 對戰 AI 模式
  let recorded = false;
  const ARENA_COLORS = { you: '#2563eb', trend: '#16a34a', revert: '#db2777', breakout: '#f59e0b', master: '#0891b2', learner: '#dc2626', hold: '#64748b', monkey: '#8b5cf6' };
  const SPEEDS = [{ ms: 2000, label: '慢（每根 2 秒）' }, { ms: 1000, label: '一般（每根 1 秒）' }, { ms: 300, label: '快（每根 0.3 秒）' }, { ms: 100, label: '很快（每根 0.1 秒）' }, { ms: 20, label: '極速' }];
  let speed = 300;
  let keys = {}; // 只有內容結構變了才重畫（播放中點按鈕不會因為畫面刷新而失效）
  const once = (id, key, fn) => { if (keys[id] !== key) { keys[id] = key; fn(); } };
  let reviewIdx = null; // 正在看第幾筆交易的回顧
  let reviewCache = {};

  const C = () => (s && s.market === 'tw' ? 'TWD' : 'USDT');
  const stop = () => { if (timer) { clearInterval(timer); timer = 0; } };
  /** K 線根數 → 白話時間長度 */
  const span = (bars) => {
    if (s.ds.times) return `${bars} 個交易日`;
    const m = Math.round((bars * s.ds.baseMs) / 60000);
    const d = Math.floor(m / 1440); const h = Math.floor((m % 1440) / 60); const mm = m % 60;
    return [d ? `${d} 天` : '', h ? `${h} 小時` : '', !d && mm ? `${mm} 分` : ''].filter(Boolean).join(' ') || '0 分';
  };
  const timeLabel = (st) => (opts.random ? `隨機模式（日期已隱藏）· 第 ${st.barsPlayed} 根` : fmtStamp(s.ds, st.time));
  const tfOptions = () => (s.ds.times ? [s.ds.baseTf] : TIMEFRAMES.filter((tf) => tfIndex(tf) >= tfIndex(s.ds.baseTf)));

  function mount(session, o = {}) {
    stop();
    s = session;
    opts = o;
    arena = o.arena || null;
    recorded = false;
    dir = 'long';
    form = { margin: Math.min(100, Math.floor(session.cash)), lev: 1, sl: 0, tp: 0 };
    view.tf = session.ds.baseTf;
    if (chart) { chart.destroy(); chart = null; }
    panelKind = '';
    reviewIdx = null;
    reviewCache = {};
    keys = {};
    speed = arena ? 1000 : 300;
    shell();
    update();
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function shell() {
    const ds = s.ds;
    el.innerHTML = `<div class="rp-head"><h2>${arena ? '🏆 對戰 AI' : '🎮 模擬下單'}：${esc(s.S.symbol)}${s.S.name ? ' ' + esc(s.S.name) : ''}</h2><div class="muted small" data-testid="rp-time" id="rp-time"></div></div>
      <div class="rp-toolbar" data-testid="rp-toolbar">
        <div class="rp-tfs" role="radiogroup" aria-label="K 線週期">${tfOptions().map((tf) => `<button type="button" class="btn small" data-rp-tf="${tf}" role="radio" aria-checked="${tf === view.tf}">${TF_LABEL[tf]}</button>`).join('')}</div>
        <details class="rp-indbox" open><summary>指標（勾選疊加，會記住）</summary>
          <div class="rp-inds"><span class="muted small">主圖：</span>${INDICATORS.filter((x) => x.kind === 'overlay').map((x) => `<label class="check"><input type="checkbox" data-rp-ind="${x.key}" ${view.ind[x.key] ? 'checked' : ''}> <span data-term="${x.term}">${esc(x.label)}</span></label>`).join('')}</div>
          <div class="rp-inds"><span class="muted small">副圖：</span>${INDICATORS.filter((x) => x.kind === 'pane').map((x) => `<label class="check"><input type="checkbox" data-rp-ind="${x.key}" ${view.ind[x.key] ? 'checked' : ''}> <span data-term="${x.term}">${esc(x.label)}</span></label>`).join('')}</div>
        </details>
        ${arena ? `<label class="check small"><input type="checkbox" data-rp-aimarks ${view.aiMarks ? 'checked' : ''}> 在 K 線上標出 AI 的買賣點</label>` : ''}
      </div>
      <div id="rp-chart" class="rp-chart"></div>
      <div class="muted small" id="rp-chartnote"></div>
      <div class="rp-controls" id="rp-controls"></div>
      <div class="rp-grid">
        <div class="card-lite" id="rp-order"></div>
        <div class="card-lite rp-stats" data-testid="rp-stats" id="rp-stats"></div>
      </div>
      ${arena ? arenaShell() : ''}
      <div id="rp-final"></div>
      <div id="rp-review"></div>
      <div id="rp-summary"></div>
      <div class="tbl-wrap" style="margin-top:10px"><table class="tbl" data-testid="rp-trades"><thead><tr><th>#</th><th>方向</th><th>進場時間</th><th>進場價</th><th>出場價</th><th>出場原因</th><th>K 數</th><th>損益</th><th>報酬（對保證金）</th><th>回顧</th></tr></thead><tbody id="rp-tbody"></tbody></table></div>
      <div class="muted small" style="margin-top:6px">規則和回測相同：只看得到已收盤的 K 線（大週期的最後一根是「形成中」，跟實盤一樣會隨著播放更新）、下單與平倉在<b>下一根${TF_LABEL[ds.baseTf]} K 線的開盤價</b>成交、手續費與不利方向滑價照步驟 1 的設定計算、同一根 K 線同時碰到停損停利一律先算停損、高槓桿會被強制平倉、永續合約計資金費率。鍵盤：→ 下一根、Shift+→ 10 根。這是練習工具，不代表實盤表現。</div>`;
    decorate(el);
  }

  function drawChart(st) {
    const tfMs = TF_MS[view.tf] || s.ds.baseMs;
    const bars = s.aggregate(tfMs);
    const T = (b) => chartTime(s.ds, b.t);
    const candles = bars.map((b) => ({ time: T(b), open: b.o, high: b.h, low: b.l, close: b.c }));
    const { overlays, panes } = buildIndicators(bars, view.ind, T, tfMs);
    const up = cssVar('--up'); const dn = cssVar('--down');
    const bt = (idx) => chartTime(s.ds, tfMs > s.ds.baseMs ? s.bucketOf(idx, tfMs) : s.timeOf(idx));
    const markers = [];
    for (const t of s.trades) {
      markers.push({ time: bt(t.entryIdx), position: t.dir > 0 ? 'belowBar' : 'aboveBar', color: t.dir > 0 ? up : dn, shape: t.dir > 0 ? 'arrowUp' : 'arrowDown', text: t.dir > 0 ? '多' : '空' });
      markers.push({ time: bt(t.exitIdx), position: t.dir > 0 ? 'aboveBar' : 'belowBar', color: t.pnl >= 0 ? up : dn, shape: 'circle', text: `${REASON_REPLAY[t.reason] || ''} ${fmtMoney(t.pnl, 2, true)}` });
    }
    const priceLines = [];
    if (st.open) {
      markers.push({ time: bt(st.open.entryIdx), position: st.open.dir > 0 ? 'belowBar' : 'aboveBar', color: st.open.dir > 0 ? up : dn, shape: st.open.dir > 0 ? 'arrowUp' : 'arrowDown', text: st.open.dir > 0 ? '多' : '空' });
      priceLines.push({ price: st.open.entryPrice, color: '#4c82ff', title: '進場' });
      if (st.open.slPrice) priceLines.push({ price: st.open.slPrice, color: dn, title: '停損' });
      if (st.open.tpPrice) priceLines.push({ price: st.open.tpPrice, color: up, title: '停利' });
      if (st.open.liqPrice > 0 && st.open.lev > 1) priceLines.push({ price: st.open.liqPrice, color: '#a855f7', title: '強平' });
    }
    if (arena && view.aiMarks) {
      for (const b of arena.bots) {
        const tag = b.def.name.slice(-1);
        const col = ARENA_COLORS[b.def.key] || '#888';
        const list = b.sess.trades.map((t) => ({ i: t.entryIdx, d: t.dir }));
        if (b.sess.pos) list.push({ i: b.sess.pos.k, d: b.sess.pos.order.dir === 'long' ? 1 : -1 });
        for (const x of list) markers.push({ time: bt(x.i), position: x.d > 0 ? 'belowBar' : 'aboveBar', color: col, shape: x.d > 0 ? 'arrowUp' : 'arrowDown', text: `${tag}${x.d > 0 ? '多' : '空'}` });
      }
    }
    markers.sort((a, b) => a.time - b.time);
    if (!chart) chart = tradingChart(el.querySelector('#rp-chart'));
    chart.update({ candles, overlays, panes, markers, priceLines, hideTime: !!opts.random });
    const last = bars[bars.length - 1];
    el.querySelector('#rp-chartnote').textContent = tfMs > s.ds.baseMs && last && last.partial
      ? `目前看的是 ${TF_LABEL[view.tf]} K 線（由 ${TF_LABEL[s.ds.baseTf]} K 線合成）；最右邊那根還在形成中，播放時會跟著變化。`
      : `目前看的是 ${TF_LABEL[view.tf]} K 線。`;
  }

  function orderPanel(st) {
    const perp = s.market === 'perp';
    if (st.open) return posControls(st);
    if (st.pending) {
      const p = st.pending;
      return `<div class="note info" data-testid="rp-pending">已下單：${p.dir === 'long' ? '做多' : '做空'}，投入 ${fmtMoney(p.margin)} ${C()}、${p.lev}×${p.sl ? `、停損 ${p.sl}%` : ''}${p.tp ? `、停利 ${p.tp}%` : ''}。<b>會在下一根 K 線開盤價成交</b>（按「▶ 下一根」或自動播放）。</div>
        <button type="button" class="btn" data-rp="cancel">取消掛單</button>`;
    }
    return `<div class="seg" role="radiogroup" aria-label="方向">
        <button type="button" class="seg-btn" data-rp-dir="long" role="radio" aria-checked="${dir === 'long'}">做多（看漲）</button>
        <button type="button" class="seg-btn" data-rp-dir="short" role="radio" aria-checked="${dir === 'short'}" ${perp ? '' : 'disabled'}>做空（看跌）</button></div>
      <div class="grid2" style="margin-top:8px">
        <div class="field"><label class="label" for="rp-margin">投入金額（${C()}）</label><input id="rp-margin" type="number" min="1" step="1" value="${form.margin}"></div>
        <div class="field"><label class="label" for="rp-lev">${term('leverage', '槓桿')}（倍）</label><input id="rp-lev" type="number" min="1" max="${perp ? 125 : 1}" step="1" value="${perp ? form.lev : 1}" ${perp ? '' : 'disabled'}></div>
        <div class="field"><label class="label" for="rp-sl">${term('stoploss', '停損')}（價格 %，0＝不設）</label><input id="rp-sl" type="number" min="0" max="99" step="0.1" value="${form.sl}"></div>
        <div class="field"><label class="label" for="rp-tp">${term('takeprofit', '停利')}（價格 %，0＝不設）</label><input id="rp-tp" type="number" min="0" step="0.1" value="${form.tp}"></div>
      </div>
      <div class="muted small" id="rp-preview"></div>
      <button type="button" class="btn primary block" data-rp="place" ${s.done ? 'disabled' : ''}>下單（下一根開盤成交）</button>`;
  }

  /** 持倉的即時數字（每根都更新） */
  function posInfo(st) {
    const o = st.open;
    const perp = s.market === 'perp';
    const q = o.queued.map((m) => (m.kind === 'sl' ? (m.price > 0 ? `停損改為 ${fmtPrice(m.price)}` : '取消停損') : m.kind === 'tp' ? (m.price > 0 ? `停利改為 ${fmtPrice(m.price)}` : '取消停利') : m.kind === 'reduce' ? `減倉 ${Math.round(m.frac * 100)}%` : `加碼 ${fmtMoney(m.margin)}`));
    if (o.reversing) q.push('反手（平倉並開相反方向）');
    else if (o.closing) q.push('全部平倉');
    return `<div class="rp-pos" data-testid="rp-position">
        <div class="rp-row"><span>方向</span><b class="${o.dir > 0 ? 'pos' : 'neg'}">${o.dir > 0 ? '做多' : '做空'} ${o.lev}×</b></div>
        <div class="rp-row"><span>${o.legs.some((x) => x.kind === 'add') ? '平均成本' : '進場價'}</span><b>${fmtPrice(o.avgPrice)}</b></div>
        <div class="rp-row"><span>目前價</span><b>${fmtPrice(st.price)}</b></div>
        <div class="rp-row"><span>保證金</span><b>${fmtMoney(o.margin)} ${C()}</b></div>
        <div class="rp-row big"><span>未實現損益（若現在平倉）</span><b class="${signClass(o.pnl)}" data-testid="rp-pnl">${fmtMoney(o.pnl, 2, true)} ${C()}（${fmtPct(o.roe, 1, true)}）</b></div>
        <div class="rp-row"><span>停損價</span><b>${o.slPrice ? fmtPrice(o.slPrice) : '未設定'}</b></div>
        <div class="rp-row"><span>停利價</span><b>${o.tpPrice ? fmtPrice(o.tpPrice) : '未設定'}</b></div>
        ${perp && o.lev > 1 ? `<div class="rp-row"><span>${term('liquidation', '強平價（估計）')}</span><b>${fmtPrice(o.liqPrice)}</b></div>` : ''}
        <div class="rp-row muted small"><span>已持有 ${o.bars} 根（${esc(span(o.bars))}）；含手續費 ${fmtMoney(o.fee)}${perp ? `、資金費 ${fmtMoney(o.funding, 2, true)}` : ''}</span></div>
        ${q.length ? `<div class="note info small" data-testid="rp-queued">已送出，<b>下一根開盤生效</b>：${q.map(esc).join('、')}</div>` : ''}
      </div>`;
  }

  /** 持倉中的臨場調整（只在換了一筆持倉時重畫，輸入中的數字不會被刷新蓋掉） */
  function posControls(st) {
    const o = st.open;
    const perp = s.market === 'perp';
    const sl = o.slNext !== undefined ? o.slNext : o.slPrice;
    const tp = o.tpNext !== undefined ? o.tpNext : o.tpPrice;
    const busy = o.closing || o.reversing;
    return `<div id="rp-posinfo"></div>
      ${busy ? '' : `<div class="rp-adjust" data-testid="rp-adjust">
        <div class="rv-title">臨場調整（看到這根收盤才決定，<b>下一根開盤生效</b>）</div>
        <div class="grid2">
          <div class="field"><label class="label" for="rp-slp">停損價（空白＝不設）</label><input id="rp-slp" type="number" min="0" step="any" value="${sl ? +sl.toPrecision(8) : ''}"></div>
          <div class="field"><label class="label" for="rp-tpp">停利價（空白＝不設）</label><input id="rp-tpp" type="number" min="0" step="any" value="${tp ? +tp.toPrecision(8) : ''}"></div>
        </div>
        <div class="rp-btns">
          <button type="button" class="btn small" data-rp="modify">✔ 更新停損停利</button>
          <button type="button" class="btn small" data-rp="be" title="把停損移到平均成本，這筆最差打平（不含成本）">🛡 保本</button>
          <button type="button" class="btn small" data-rp="half">✂ 平倉一半</button>
        </div>
        <div class="rp-btns">
          <input id="rp-addm" type="number" min="1" step="1" value="${Math.max(1, Math.floor(Math.min(o.margin, Math.max(0, s.cash - o.margin))))}" aria-label="加碼金額">
          <button type="button" class="btn small" data-rp="add">➕ 加碼</button>
          ${perp ? '<button type="button" class="btn small" data-rp="reverse" title="平掉現在的倉位，同時開相反方向">🔄 反手</button>' : ''}
        </div>`}
      </div>
      ${busy ? '' : '<button type="button" class="btn danger block" data-rp="close">全部平倉（下一根開盤成交）</button>'}`;
  }

  function preview() {
    const box = el.querySelector('#rp-preview');
    if (!box) return;
    const st = s.status();
    const n = (form.margin || 0) * (form.lev || 1);
    const d = dir === 'long' ? 1 : -1;
    const parts = [`名目價值約 ${fmtMoney(n)} ${C()}（參考價 ${fmtPrice(st.price)}）`];
    if (form.sl) parts.push(`停損價約 ${fmtPrice(st.price * (1 - (d * form.sl) / 100))}，觸發時約虧 ${fmtMoney((n * form.sl) / 100)}`);
    if (form.tp) parts.push(`停利價約 ${fmtPrice(st.price * (1 + (d * form.tp) / 100))}，觸發時約賺 ${fmtMoney((n * form.tp) / 100)}`);
    if (s.market === 'perp' && form.lev > 1) parts.push(`價格反向約 ${(100 / form.lev).toFixed(1)}% 會被強制平倉`);
    box.textContent = parts.join('；') + '（實際以下一根開盤價為準，另計手續費與滑價）';
  }

  /** 每次播放或下單後更新畫面（不重畫工具列與圖表容器，保留縮放位置與輸入中的數字） */
  function update() {
    if (arena) arena.sync();
    const st = s.status();
    const ds = s.ds;
    el.querySelector('#rp-time').innerHTML = `目前：<b>${esc(timeLabel(st))}</b>　收盤價 <b>${fmtPrice(st.price)}</b>　${st.barsLeft > 0 ? `之後還有 ${st.barsLeft} 根可以播放（以 ${TF_LABEL[ds.baseTf]} 計）` : '<b>已經播放到最新一根</b>'}`;
    once('controls', `${s.done}:${!!timer}:${speed}`, () => {
      el.querySelector('#rp-controls').innerHTML = `
        <button type="button" class="btn" data-rp="step" data-n="1" ${s.done ? 'disabled' : ''} title="鍵盤 →">▶ 下一根</button>
        <button type="button" class="btn" data-rp="step" data-n="10" ${s.done ? 'disabled' : ''} title="鍵盤 Shift+→">▶▶ 10 根</button>
        <button type="button" class="btn ${timer ? 'primary' : ''}" data-rp="auto" ${s.done ? 'disabled' : ''}>${timer ? '⏸ 暫停' : '⏯ 自動播放'}</button>
        <label class="rp-speed small">速度 <select data-rp-speed aria-label="播放速度">${SPEEDS.map((x) => `<option value="${x.ms}" ${x.ms === speed ? 'selected' : ''}>${x.label}</option>`).join('')}</select></label>
        <button type="button" class="btn" data-rp="reveal" ${s.done ? 'disabled' : ''}>⏩ 直接揭曉結果</button>
        <button type="button" class="btn ghost" data-rp="again">↻ 重新開始</button>`;
    });
    const kind = st.open ? 'open' : st.pending ? 'pending' : 'form';
    const pkey = kind === 'open' ? `open:${st.open.entryIdx}:${st.open.closing}:${st.open.reversing}:${s.done}:${st.open.slNext ?? st.open.slPrice}:${st.open.tpNext ?? st.open.tpPrice}` : `${kind}:${s.done}`;
    once('order', pkey, () => { el.querySelector('#rp-order').innerHTML = orderPanel(st); decorate(el.querySelector('#rp-order')); });
    if (kind === 'open') el.querySelector('#rp-posinfo').innerHTML = posInfo(st);
    panelKind = kind;
    el.querySelector('#rp-stats').innerHTML = `
      <div class="rp-row"><span>模擬資金</span><b>${fmtMoney(s.capital)} ${C()}</b></div>
      <div class="rp-row big"><span>目前淨值</span><b class="${signClass(st.equity - s.capital)}" data-testid="rp-equity">${fmtMoney(st.equity)} ${C()}</b></div>
      <div class="rp-row"><span>報酬率</span><b class="${signClass(st.ret)}">${fmtPct(st.ret, 2, true)}</b></div>
      <div class="rp-row"><span>已實現損益</span><b class="${signClass(st.realized)}">${fmtMoney(st.realized, 2, true)}</b></div>
      <div class="rp-row"><span>已平倉筆數／勝率</span><b>${st.trades}${st.trades ? `／${fmtPct(st.winRate, 0)}` : ''}</b></div>
      <div class="rp-row"><span>可用資金</span><b>${fmtMoney(st.cash)}</b></div>`;
    el.querySelector('#rp-final').innerHTML = s.done ? `<div class="note ${st.ret >= 0 ? 'good' : 'bad'}" data-testid="rp-final"><b>模擬結束</b>：從 ${fmtMoney(s.capital)} 變成 ${fmtMoney(st.equity)} ${C()}（${fmtPct(st.ret, 2, true)}），共 ${st.trades} 筆。${opts.random ? `這段行情的起點是 ${esc(fmtStamp(ds, s.timeOf(s.start)))}。` : ''}</div>` : '';
    once('tbody', `${s.trades.length}:${s.done}`, () => { el.querySelector('#rp-tbody').innerHTML = s.trades.slice().reverse().map((t, i) => `<tr><td>${s.trades.length - i}</td><td class="${t.dir > 0 ? 'pos' : 'neg'}">${t.dir > 0 ? '做多' : '做空'} ${t.lev}×</td>
      <td>${opts.random ? '—' : fmtStamp(ds, t.entryTime)}</td><td>${fmtPrice(t.entryPrice)}</td><td>${fmtPrice(t.exitPrice)}</td><td>${REASON_REPLAY[t.reason] || t.reason}</td><td>${t.bars}</td>
      <td class="${signClass(t.pnl)}">${fmtMoney(t.pnl, 2, true)}</td><td class="${signClass(t.pnl)}">${fmtPct(t.pnl / t.margin, 1, true)}</td>
      <td><button type="button" class="btn small" data-rp-review="${s.trades.length - 1 - i}">${qualityBadge(s.trades.length - 1 - i)}</button></td></tr>`).join('') || '<tr><td colspan="10" class="muted">還沒有平倉的交易</td></tr>'; });
    once('review', `${reviewIdx}:${s.trades.length}:${Math.floor(st.cursor / 10)}:${s.done}`, () => renderReview(st));
    if (arena) renderArena(st);
    drawChart(st);
    if (kind === 'form') preview();
  }

  const ctx = (st) => ({ S: s.S, cursor: st ? st.cursor : s.cursor, cache: reviewCache });
  const QUALITY = { good: ['決策良好', 'good', '✅'], ok: ['決策普通', 'warn', '🟡'], poor: ['決策有問題', 'bad', '❌'] };
  const ICON = { good: '✓', warn: '⚠', bad: '✗', info: '•' };
  function qualityBadge(i) {
    const r = reviewTrade(s.trades[i], ctx());
    return `${QUALITY[r.quality][2]} 看回顧`;
  }

  /** 單筆回顧卡＋整體回顧 */
  function renderReview(st) {
    const box = el.querySelector('#rp-review');
    const t = reviewIdx !== null ? s.trades[reviewIdx] : null;
    if (!t) box.innerHTML = '';
    else {
      const r = reviewTrade(t, ctx(st));
      const [ql, qc] = QUALITY[r.quality];
      const li = (c) => `<li class="rv-${c.level}"><span class="rv-ic" aria-hidden="true">${ICON[c.level]}</span><span>${esc(c.text)}</span></li>`;
      box.innerHTML = `<div class="card-lite rp-review" data-testid="rp-review">
        <div class="rp-review-head"><b>第 ${reviewIdx + 1} 筆交易回顧</b>
          <span class="badge ${qc}" data-testid="rp-review-quality">${ql}</span>
          <span class="badge ${r.win ? 'good' : 'bad'}">結果：${r.win ? '獲利' : '虧損'}</span>
          <button type="button" class="btn small ghost" data-rp="review-close" aria-label="關閉回顧">✕</button></div>
        <div class="note ${r.quality === 'poor' ? 'bad' : r.quality === 'good' ? (r.win ? 'good' : 'info') : 'warn'}">${esc(r.quadrant)}</div>
        <div class="rv-title">① 下單當下的判斷（只用當時已收盤的 K 線評估，沒有偷看未來）</div>
        <ul class="rv-list">${r.checks.map(li).join('')}</ul>
        <div class="rv-title">② 結果與事後檢討</div>
        <ul class="rv-list">${r.notes.map(li).join('')}</ul>
        <div class="muted small">標「事後」的是出場後才知道的資訊，只用目前播放到的 K 線，不能拿來責怪當下的決定。這些檢查是常見的交易紀律（經驗法則），不是唯一正解；判斷對錯要看很多筆，不要只看一筆的輸贏。</div>
      </div>`;
    }
    const sm = el.querySelector('#rp-summary');
    const R = reviewSession(s.trades, ctx(st));
    if (!R || (R.n < 2 && !s.done)) { sm.innerHTML = ''; return; }
    const top = R.issues.slice(0, 4);
    sm.innerHTML = `<details class="card-lite rp-summary" data-testid="rp-summary" ${s.done ? 'open' : ''}><summary><b>整體回顧</b>（${R.n} 筆：決策良好 ${R.goodDecisions}、有問題 ${R.poorDecisions}）</summary>
      <ul class="rv-list">
        <li class="rv-info"><span class="rv-ic">•</span><span>賺錢 ${R.wins} 筆、虧損 ${R.n - R.wins} 筆。</span></li>
        ${R.luckyWins ? `<li class="rv-warn"><span class="rv-ic">⚠</span><span>有 ${R.luckyWins} 筆是「決策有問題卻賺錢」——靠運氣的獲利，不要把它當成成功經驗。</span></li>` : ''}
        ${R.unluckyLosses ? `<li class="rv-good"><span class="rv-ic">✓</span><span>有 ${R.unluckyLosses} 筆是「決策合理但虧損」——屬於正常的成本，不必因此改掉好習慣。</span></li>` : ''}
        ${top.map((x) => `<li class="rv-${x.k === 'noSl' || x.k === 'liq' ? 'bad' : 'warn'}"><span class="rv-ic">${x.k === 'noSl' || x.k === 'liq' ? '✗' : '⚠'}</span><span>${esc(x.text)}：${x.n} 筆</span></li>`).join('')}
        ${!top.length ? '<li class="rv-good"><span class="rv-ic">✓</span><span>沒有發現常見的紀律問題，繼續保持；樣本還少時，結果好壞多半是運氣。</span></li>' : ''}
      </ul>
      ${top.length ? `<div class="muted small">最常出現的問題是「${esc(top[0].text)}」，下一輪先專心改這一點。</div>` : ''}
    </details>`;
  }

  /** 淨值賽跑圖（SVG，不顯示日期，隨機模式也不會洩漏時間） */
  function raceSvg(rows) {
    const total = Math.max(1, s.end - s.start);
    let lo = s.capital; let hi = s.capital;
    for (const r of rows) for (const e of r.eq) { if (e < lo) lo = e; if (e > hi) hi = e; }
    const pad = (hi - lo) * 0.08 || s.capital * 0.01;
    lo -= pad; hi += pad;
    const W = 600; const H = 180;
    const X = (k) => (k / total) * W; const Y = (e) => H - ((e - lo) / (hi - lo)) * H;
    const stepK = Math.max(1, Math.ceil(total / 600)); // 點太多就抽樣（畫面寬度也只有幾百像素）
    const pts = (eq) => { const out = []; for (let k = 0; k < eq.length; k += stepK) out.push(`${X(k).toFixed(1)},${Y(eq[k]).toFixed(1)}`); if ((eq.length - 1) % stepK) out.push(`${X(eq.length - 1).toFixed(1)},${Y(eq[eq.length - 1]).toFixed(1)}`); return out.join(' '); };
    const line = (r) => `<polyline fill="none" stroke="${ARENA_COLORS[r.key] || '#888'}" stroke-width="${r.isUser ? 3 : 1.6}" vector-effect="non-scaling-stroke" points="${pts(r.eq)}"/>`;
    const order = rows.slice().sort((a, b) => (a.isUser ? 1 : 0) - (b.isUser ? 1 : 0)); // 你的線畫在最上面
    return `<svg class="race" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="淨值賽跑圖">
      <line x1="0" x2="${W}" y1="${Y(s.capital).toFixed(1)}" y2="${Y(s.capital).toFixed(1)}" stroke="currentColor" stroke-opacity=".35" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>
      ${order.map(line).join('')}</svg>
      <div class="race-legend">${rows.map((r) => `<span><i style="background:${ARENA_COLORS[r.key] || '#888'}"></i>${r.avatar} ${esc(r.name)}</span>`).join('')}<span class="muted">虛線＝起始資金；橫軸＝第幾根（共 ${total} 根）</span></div>`;
  }

  /** 對戰畫面的固定部分（只畫一次；數字由 renderArena 更新） */
  function arenaShell() {
    return `<div class="rp-arena" id="rp-arena">
      <div class="card-lite rp-auto" data-testid="arena-auto">
        <div class="rp-review-head"><b>🤖 自動交易</b><span class="muted small">交給 AI 策略幫你下單；隨時可以換策略或關掉，手動下單、調整停損照樣有效</span></div>
        <select id="ar-auto" aria-label="自動交易策略"><option value="">關閉（全部自己來）</option>${AUTOPILOTS.map((b) => `<option value="${b.key}">${b.avatar} 用「${esc(b.name)}」的打法</option>`).join('')}</select>
        <div class="muted small" id="ar-auto-desc" style="margin-top:4px"></div>
      </div>
      <div id="ar-final"></div>
      <div class="card-lite" data-testid="arena-board">
        <div class="rp-review-head"><b>🏆 期間報酬排名</b><span class="muted small" id="ar-head"></span></div>
        <div class="tbl-wrap"><table class="tbl arena-tbl"><thead><tr><th>名次</th><th class="arena-name">選手</th><th>淨值</th><th>期間報酬</th><th>筆數</th><th>勝率</th><th>${term('drawdown', '最大回撤')}</th><th>目前</th></tr></thead><tbody id="ar-body"></tbody></table></div>
        <div id="ar-race"></div>
      </div>
      <div class="card-lite" data-testid="arena-feed"><b>🤖 AI 動態</b>（每根 K 線收盤後決定，下一根開盤成交，和你一樣）
        <ul class="rv-list" id="ar-feed"></ul>
        <details><summary class="small">AI 選手是怎麼交易的？</summary><ul class="rv-list">${arena.bots.map((b) => `<li class="rv-info"><span class="rv-ic">${b.def.avatar}</span><span><b>${esc(b.def.name)}</b>（${esc(b.def.level)}）：${esc(b.def.desc)}</span></li>`).join('')}</ul></details>
      </div>
    </div>`;
  }

  function renderArena(st) {
    const rows = arena.standings();
    const me = rows.find((r) => r.isUser);
    const total = s.end - s.start;
    const medal = (k) => ['🥇', '🥈', '🥉'][k - 1] || `${k}`;
    const now = (r) => (r.pos ? `<span class="${r.pos.dir > 0 ? 'pos' : 'neg'}">${r.pos.dir > 0 ? '多' : '空'} ${r.pos.lev}×</span> <span class="${signClass(r.pos.pnl)}">${fmtMoney(r.pos.pnl, 2, true)}</span>` : r.pending ? '掛單中' : '<span class="muted">空手</span>');
    el.querySelector('#ar-head').textContent = `已過 ${span(st.barsPlayed)}／共 ${span(total)}（${st.barsPlayed}／${total} 根）；每位選手都從 ${fmtMoney(s.capital)} ${C()} 開始，成本與成交規則相同`;
    el.querySelector('#ar-body').innerHTML = rows.map((r) => `<tr class="${r.isUser ? 'me' : ''}" data-arena-row="${r.key}"><td>${medal(r.rank)}</td><td class="arena-name"><b>${r.avatar} ${esc(r.name)}</b>${r.style ? `<div class="muted small">${esc(r.style)}</div>` : ''}</td>
        <td>${fmtMoney(r.equity)}</td><td class="${signClass(r.ret)}"><b>${fmtPct(r.ret, 2, true)}</b></td><td>${r.trades}</td><td>${r.trades ? fmtPct(r.winRate, 0) : '—'}</td><td>${fmtPct(r.mdd, 1)}</td><td>${now(r)}</td></tr>`).join('');
    el.querySelector('#ar-race').innerHTML = raceSvg(rows);
    const feed = arena.feed.map((e, k) => ({ ...e, k })).sort((a, b) => b.bar - a.bar || b.k - a.k).slice(0, 10);
    once('feed', `${arena.feed.length}`, () => {
      el.querySelector('#ar-feed').innerHTML = feed.length ? feed.map((e) => `<li class="rv-${e.level === 'bad' ? 'bad' : e.level === 'good' ? 'good' : 'info'}${e.user ? ' me' : ''}"><span class="rv-ic">${e.avatar}</span><span><span class="muted small">${e.bar ? `第 ${e.bar} 根` : '開賽時'}</span> <b>${esc(e.name)}</b>：${esc(e.text)}</span></li>`).join('') : '<li class="rv-info"><span class="rv-ic">•</span><span class="muted">AI 還在觀察行情，還沒有出手。</span></li>';
    });
    const sel = el.querySelector('#ar-auto');
    if (sel && sel.value !== (arena.auto ? arena.auto.def.key : '')) sel.value = arena.auto ? arena.auto.def.key : '';
    el.querySelector('#ar-auto-desc').textContent = arena.auto ? `自動交易中：${arena.auto.def.desc}` : '目前全部由你自己操作。';
    once('final', `${s.done}`, () => {
      if (!s.done) { el.querySelector('#ar-final').innerHTML = ''; return; }
      const top = rows[0];
      const hold = rows.find((r) => r.key === 'hold');
      const monkey = rows.find((r) => r.key === 'monkey');
      if (!recorded) { recorded = true; saveGame({ rank: me.rank, n: rows.length, ret: me.ret, beatHold: hold ? me.equity > hold.equity : null, sym: s.S.symbol, bars: total }); }
      const rec = summarizeRecord(loadRecord());
      const lines = [];
      if (hold) lines.push(me.equity > hold.equity ? `你比「什麼都不做、一直抱著」的抱緊阿婆多賺 ${fmtPct(me.ret - hold.ret, 2)}：主動交易這局有加分。` : `你輸給「什麼都不做、一直抱著」的抱緊阿婆 ${fmtPct(hold.ret - me.ret, 2)}：這局主動交易反而扣分（成本與進出時機）。`);
      if (monkey && me.equity < monkey.equity) lines.push('你輸給了亂丟銅板的猴子：這段時間運氣影響很大，也可能是進出場有可以改進的地方（看上方的交易回顧）。');
      if (!me.trades) lines.push('你這局沒有交易：空手不會虧，但也沒有機會贏過有賺錢的 AI。');
      el.querySelector('#ar-final').innerHTML = `<div class="note ${me.rank === 1 ? 'good' : 'info'}" data-testid="arena-final">
        <div class="arena-win">${me.rank === 1 ? `🎉 <b>你贏了！</b>${rows.length} 位選手中期間報酬第 1 名（${fmtPct(me.ret, 2, true)}）` : `冠軍是 <b>${top.avatar} ${esc(top.name)}</b>（期間報酬 ${fmtPct(top.ret, 2, true)}）；你是第 <b>${me.rank}</b> 名（${fmtPct(me.ret, 2, true)}）`}</div>
        <div class="muted small">比賽期間 ${esc(span(total))}${opts.random ? `，起點是 ${esc(fmtStamp(s.ds, s.timeOf(s.start)))}` : ''}。</div>
        ${lines.map((x) => `<div>• ${esc(x)}</div>`).join('')}
        ${rec ? `<div class="muted small" data-testid="arena-record">你的戰績（存在這台瀏覽器）：共 ${rec.n} 場，第 1 名 ${rec.firsts} 次，平均第 ${rec.avgRank.toFixed(1)} 名${rec.holdGames ? `；贏過買進持有 ${rec.beatHold}／${rec.holdGames} 場` : ''}。</div>` : ''}
        <div class="muted small">AI 選手是固定規則（加上一點自我學習），不是會預測未來的神；一場的勝負有很大的運氣成分，多比幾場、看平均名次才準。</div>
      </div>`;
    });
  }

  function afterStep() {
    const ev = s.lastEvent;
    s.lastEvent = null;
    if (ev && ev.kind === 'exit') { reviewIdx = s.trades.length - 1; if (!arena) stop(); toast(`${REASON_REPLAY[ev.trade.reason] || '出場'}：${fmtMoney(ev.trade.pnl, 2, true)} ${C()}（${fmtPct(ev.trade.pnl / ev.trade.margin, 1, true)}）`); }
    if (ev && ev.kind === 'reject') { if (!arena) stop(); toast(ev.text); }
    if (s.done) stop();
    update();
  }

  /** 自動播放：速度很快時一次走好幾根，畫面才跟得上 */
  function play() {
    stop();
    const tick = Math.max(60, speed);
    const per = Math.max(1, Math.round(tick / speed));
    timer = setInterval(() => { s.step(per, { stopOnExit: !arena }); afterStep(); }, tick);
  }
  const adjusted = (msg) => { keys.order = ''; update(); toast(msg); };

  el.addEventListener('click', (e) => {
    if (!s) return;
    const rv = e.target.closest('[data-rp-review]');
    if (rv) { reviewIdx = Number(rv.dataset.rpReview); update(); el.querySelector('#rp-review').scrollIntoView({ behavior: 'smooth', block: 'nearest' }); return; }
    const tfb = e.target.closest('[data-rp-tf]');
    if (tfb) { view.tf = tfb.dataset.rpTf; el.querySelectorAll('[data-rp-tf]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.rpTf === view.tf))); if (chart) { chart.destroy(); chart = null; } update(); return; }
    const d = e.target.closest('[data-rp-dir]');
    if (d && !d.disabled) { dir = d.dataset.rpDir; el.querySelectorAll('[data-rp-dir]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.rpDir === dir))); preview(); return; }
    const b = e.target.closest('[data-rp]');
    if (!b) return;
    const act = b.dataset.rp;
    try {
      if (act === 'step') { s.step(Number(b.dataset.n) || 1); afterStep(); }
      else if (act === 'place') { s.place({ dir, margin: form.margin, lev: form.lev, sl: form.sl, tp: form.tp }); update(); }
      else if (act === 'cancel') { s.cancel(); update(); }
      else if (act === 'close') { s.close(); update(); }
      else if (act === 'modify') {
        const v = (id) => { const x = el.querySelector(id).value.trim(); return x === '' ? 0 : Number(x); };
        s.modify({ slPrice: v('#rp-slp'), tpPrice: v('#rp-tpp') }); adjusted('已送出：停損停利在下一根開盤生效');
      } else if (act === 'be') { s.breakeven(); adjusted('已送出：停損移到成本價（下一根生效）'); }
      else if (act === 'half') { s.reduce(0.5); adjusted('已送出：下一根開盤平掉一半'); }
      else if (act === 'add') { s.add(Number(el.querySelector('#rp-addm').value)); adjusted('已送出：下一根開盤加碼'); }
      else if (act === 'reverse') { s.reverse(); adjusted('已送出：下一根開盤反手'); }
      else if (act === 'reveal') { stop(); const n0 = s.trades.length; s.reveal(); s.lastEvent = null; if (s.trades.length > n0) reviewIdx = s.trades.length - 1; update(); }
      else if (act === 'review-close') { reviewIdx = null; update(); }
      else if (act === 'auto') {
        if (timer) { stop(); update(); } else { play(); update(); }
      } else if (act === 'again') { stop(); onAgain(); }
    } catch (err) { toast(err.message); }
  });
  el.addEventListener('change', (e) => {
    if (e.target.matches && e.target.matches('[data-rp-aimarks]')) { view.aiMarks = e.target.checked; update(); return; }
    if (e.target.matches && e.target.matches('[data-rp-speed]')) { speed = Number(e.target.value) || 300; if (timer) play(); keys.controls = ''; update(); return; }
    if (e.target.id === 'ar-auto' && arena) {
      try { arena.setAutopilot(e.target.value || null); toast(e.target.value ? `自動交易：改用「${arena.auto.def.name}」的打法（從這根收盤開始判斷）` : '自動交易已關閉，接下來全部由你操作'); } catch (err) { toast(err.message); }
      keys.order = ''; update(); return;
    }
    const k = e.target.dataset && e.target.dataset.rpInd;
    if (k && s) { view.ind[k] = e.target.checked; saveView(view); update(); }
  });
  el.addEventListener('input', (e) => {
    const id = e.target.id;
    const map = { 'rp-margin': 'margin', 'rp-lev': 'lev', 'rp-sl': 'sl', 'rp-tp': 'tp' };
    if (map[id]) { form[map[id]] = Number(e.target.value) || 0; preview(); }
  });
  document.addEventListener('keydown', (e) => {
    if (!s || el.hidden || e.key !== 'ArrowRight' || /input|select|textarea/i.test((document.activeElement || {}).tagName || '')) return;
    if (document.body.classList.contains('tut-open')) return;
    e.preventDefault();
    s.step(e.shiftKey ? 10 : 1);
    afterStep();
  });

  return { mount, stop, get session() { return s; } };
}
