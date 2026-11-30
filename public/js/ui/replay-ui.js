// 模擬下單（K 線回放）的畫面：像一般看盤一樣可切換 K 線週期、加指標；圖表只畫到目前這一根（沒有未來）
import { esc, decorate, term } from './info.js';
import { tradingChart, chartTime, cssVar } from './charts.js';
import { fmtMoney, fmtPct, fmtPrice, fmtStamp, signClass } from './format.js';
import { REASON_REPLAY } from '../core/replay.js';
import { TF_LABEL, TF_MS, TIMEFRAMES, tfIndex } from '../core/util.js';
import * as I from '../core/indicators.js';

const VIEW_KEY = 'bt.replay.view';
export const INDICATORS = [
  { key: 'ema20', label: 'EMA20', kind: 'overlay' },
  { key: 'ema50', label: 'EMA50', kind: 'overlay' },
  { key: 'ema200', label: 'EMA200', kind: 'overlay' },
  { key: 'bb', label: '布林通道', kind: 'overlay' },
  { key: 'vol', label: '成交量', kind: 'pane' },
  { key: 'rsi', label: 'RSI', kind: 'pane' },
  { key: 'macd', label: 'MACD', kind: 'pane' },
  { key: 'kd', label: 'KD', kind: 'pane' },
];
const DEFAULT_VIEW = { tf: null, ind: { ema20: true, ema50: true, ema200: false, bb: false, vol: true, rsi: true, macd: false, kd: false } };

function loadView() {
  try { const v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null'); if (v && v.ind) return { tf: null, ind: { ...DEFAULT_VIEW.ind, ...v.ind } }; } catch { /* ignore */ }
  return JSON.parse(JSON.stringify(DEFAULT_VIEW));
}
function saveView(v) { try { localStorage.setItem(VIEW_KEY, JSON.stringify({ ind: v.ind })); } catch { /* ignore */ } }

/** 依目前看得到的 K 線算指標（只用已出現的資料；形成中的那根用它目前的收盤價，和實盤看盤一樣） */
export function buildIndicators(bars, ind, timeFn) {
  const c = Float64Array.from(bars.map((b) => b.c));
  const h = Float64Array.from(bars.map((b) => b.h));
  const l = Float64Array.from(bars.map((b) => b.l));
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
  return { overlays, panes };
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

  const C = () => (s && s.market === 'tw' ? 'TWD' : 'USDT');
  const stop = () => { if (timer) { clearInterval(timer); timer = 0; } };
  const timeLabel = (st) => (opts.random ? `隨機模式（日期已隱藏）· 第 ${st.barsPlayed} 根` : fmtStamp(s.ds, st.time));
  const tfOptions = () => (s.ds.times ? [s.ds.baseTf] : TIMEFRAMES.filter((tf) => tfIndex(tf) >= tfIndex(s.ds.baseTf)));

  function mount(session, o = {}) {
    stop();
    s = session;
    opts = o;
    dir = 'long';
    form = { margin: Math.min(100, Math.floor(session.cash)), lev: 1, sl: 0, tp: 0 };
    view.tf = session.ds.baseTf;
    if (chart) { chart.destroy(); chart = null; }
    panelKind = '';
    shell();
    update();
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function shell() {
    const ds = s.ds;
    el.innerHTML = `<div class="rp-head"><h2>🎮 模擬下單：${esc(s.S.symbol)}${s.S.name ? ' ' + esc(s.S.name) : ''}</h2><div class="muted small" data-testid="rp-time" id="rp-time"></div></div>
      <div class="rp-toolbar" data-testid="rp-toolbar">
        <div class="rp-tfs" role="radiogroup" aria-label="K 線週期">${tfOptions().map((tf) => `<button type="button" class="btn small" data-rp-tf="${tf}" role="radio" aria-checked="${tf === view.tf}">${TF_LABEL[tf]}</button>`).join('')}</div>
        <div class="rp-inds">${INDICATORS.map((x) => `<label class="check"><input type="checkbox" data-rp-ind="${x.key}" ${view.ind[x.key] ? 'checked' : ''}> ${esc(x.label)}</label>`).join('')}</div>
      </div>
      <div id="rp-chart" class="rp-chart"></div>
      <div class="muted small" id="rp-chartnote"></div>
      <div class="rp-controls" id="rp-controls"></div>
      <div class="rp-grid">
        <div class="card-lite" id="rp-order"></div>
        <div class="card-lite rp-stats" data-testid="rp-stats" id="rp-stats"></div>
      </div>
      <div id="rp-final"></div>
      <div class="tbl-wrap" style="margin-top:10px"><table class="tbl" data-testid="rp-trades"><thead><tr><th>#</th><th>方向</th><th>進場時間</th><th>進場價</th><th>出場價</th><th>出場原因</th><th>K 數</th><th>損益</th><th>報酬（對保證金）</th></tr></thead><tbody id="rp-tbody"></tbody></table></div>
      <div class="muted small" style="margin-top:6px">規則和回測相同：只看得到已收盤的 K 線（大週期的最後一根是「形成中」，跟實盤一樣會隨著播放更新）、下單與平倉在<b>下一根${TF_LABEL[ds.baseTf]} K 線的開盤價</b>成交、手續費與不利方向滑價照步驟 1 的設定計算、同一根 K 線同時碰到停損停利一律先算停損、高槓桿會被強制平倉、永續合約計資金費率。鍵盤：→ 下一根、Shift+→ 10 根。這是練習工具，不代表實盤表現。</div>`;
    decorate(el);
  }

  function drawChart(st) {
    const tfMs = TF_MS[view.tf] || s.ds.baseMs;
    const bars = s.aggregate(tfMs);
    const T = (b) => chartTime(s.ds, b.t);
    const candles = bars.map((b) => ({ time: T(b), open: b.o, high: b.h, low: b.l, close: b.c }));
    const { overlays, panes } = buildIndicators(bars, view.ind, T);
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
    if (st.pending) {
      const p = st.pending;
      return `<div class="note info" data-testid="rp-pending">已下單：${p.dir === 'long' ? '做多' : '做空'}，投入 ${fmtMoney(p.margin)} ${C()}、${p.lev}×${p.sl ? `、停損 ${p.sl}%` : ''}${p.tp ? `、停利 ${p.tp}%` : ''}。<b>會在下一根 K 線開盤價成交</b>（按「▶ 下一根」）。</div>
        <button type="button" class="btn" data-rp="cancel">取消掛單</button>`;
    }
    if (st.open) {
      const o = st.open;
      return `<div class="rp-pos" data-testid="rp-position">
        <div class="rp-row"><span>方向</span><b class="${o.dir > 0 ? 'pos' : 'neg'}">${o.dir > 0 ? '做多' : '做空'} ${o.lev}×</b></div>
        <div class="rp-row"><span>進場價</span><b>${fmtPrice(o.entryPrice)}</b></div>
        <div class="rp-row"><span>目前價</span><b>${fmtPrice(st.price)}</b></div>
        <div class="rp-row"><span>投入（保證金）</span><b>${fmtMoney(o.margin)} ${C()}</b></div>
        <div class="rp-row big"><span>未實現損益（若現在平倉）</span><b class="${signClass(o.pnl)}" data-testid="rp-pnl">${fmtMoney(o.pnl, 2, true)} ${C()}（${fmtPct(o.roe, 1, true)}）</b></div>
        ${o.slPrice ? `<div class="rp-row"><span>停損價</span><b>${fmtPrice(o.slPrice)}</b></div>` : ''}
        ${o.tpPrice ? `<div class="rp-row"><span>停利價</span><b>${fmtPrice(o.tpPrice)}</b></div>` : ''}
        ${perp && o.lev > 1 ? `<div class="rp-row"><span>${term('liquidation', '強平價（估計）')}</span><b>${fmtPrice(o.liqPrice)}</b></div>` : ''}
        <div class="rp-row muted small"><span>已持有 ${o.bars} 根；含手續費 ${fmtMoney(o.fee)}${perp ? `、資金費 ${fmtMoney(o.funding, 2, true)}` : ''}</span></div>
      </div>
      ${o.closing ? '<div class="note info">已送出平倉：下一根開盤價成交。</div>' : '<button type="button" class="btn danger block" data-rp="close">平倉（下一根開盤成交）</button>'}`;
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
    const st = s.status();
    const ds = s.ds;
    el.querySelector('#rp-time').innerHTML = `目前：<b>${esc(timeLabel(st))}</b>　收盤價 <b>${fmtPrice(st.price)}</b>　${st.barsLeft > 0 ? `之後還有 ${st.barsLeft} 根可以播放（以 ${TF_LABEL[ds.baseTf]} 計）` : '<b>已經播放到最新一根</b>'}`;
    el.querySelector('#rp-controls').innerHTML = `
        <button type="button" class="btn" data-rp="step" data-n="1" ${s.done ? 'disabled' : ''} title="鍵盤 →">▶ 下一根</button>
        <button type="button" class="btn" data-rp="step" data-n="10" ${s.done ? 'disabled' : ''} title="鍵盤 Shift+→">▶▶ 10 根</button>
        <button type="button" class="btn" data-rp="step" data-n="50" ${s.done ? 'disabled' : ''}>▶▶▶ 50 根</button>
        <button type="button" class="btn" data-rp="auto" ${s.done ? 'disabled' : ''}>${timer ? '⏸ 暫停' : '⏯ 自動播放'}</button>
        <button type="button" class="btn" data-rp="reveal" ${s.done ? 'disabled' : ''}>⏩ 直接揭曉結果</button>
        <button type="button" class="btn ghost" data-rp="again">↻ 重新開始</button>`;
    const kind = st.pending ? 'pending' : st.open ? 'open' : 'form';
    if (kind !== 'form' || panelKind !== 'form' || s.done) { el.querySelector('#rp-order').innerHTML = orderPanel(st); decorate(el.querySelector('#rp-order')); }
    if (kind === 'form' && el.querySelector('[data-rp="place"]')) el.querySelector('[data-rp="place"]').disabled = s.done;
    panelKind = kind;
    el.querySelector('#rp-stats').innerHTML = `
      <div class="rp-row"><span>模擬資金</span><b>${fmtMoney(s.capital)} ${C()}</b></div>
      <div class="rp-row big"><span>目前淨值</span><b class="${signClass(st.equity - s.capital)}" data-testid="rp-equity">${fmtMoney(st.equity)} ${C()}</b></div>
      <div class="rp-row"><span>報酬率</span><b class="${signClass(st.ret)}">${fmtPct(st.ret, 2, true)}</b></div>
      <div class="rp-row"><span>已實現損益</span><b class="${signClass(st.realized)}">${fmtMoney(st.realized, 2, true)}</b></div>
      <div class="rp-row"><span>已平倉筆數／勝率</span><b>${st.trades}${st.trades ? `／${fmtPct(st.winRate, 0)}` : ''}</b></div>
      <div class="rp-row"><span>可用資金</span><b>${fmtMoney(st.cash)}</b></div>`;
    el.querySelector('#rp-final').innerHTML = s.done ? `<div class="note ${st.ret >= 0 ? 'good' : 'bad'}" data-testid="rp-final"><b>模擬結束</b>：從 ${fmtMoney(s.capital)} 變成 ${fmtMoney(st.equity)} ${C()}（${fmtPct(st.ret, 2, true)}），共 ${st.trades} 筆。${opts.random ? `這段行情的起點是 ${esc(fmtStamp(ds, s.timeOf(s.start)))}。` : ''}</div>` : '';
    el.querySelector('#rp-tbody').innerHTML = s.trades.slice().reverse().map((t, i) => `<tr><td>${s.trades.length - i}</td><td class="${t.dir > 0 ? 'pos' : 'neg'}">${t.dir > 0 ? '做多' : '做空'} ${t.lev}×</td>
      <td>${opts.random ? '—' : fmtStamp(ds, t.entryTime)}</td><td>${fmtPrice(t.entryPrice)}</td><td>${fmtPrice(t.exitPrice)}</td><td>${REASON_REPLAY[t.reason] || t.reason}</td><td>${t.bars}</td>
      <td class="${signClass(t.pnl)}">${fmtMoney(t.pnl, 2, true)}</td><td class="${signClass(t.pnl)}">${fmtPct(t.pnl / t.margin, 1, true)}</td></tr>`).join('') || '<tr><td colspan="9" class="muted">還沒有平倉的交易</td></tr>';
    drawChart(st);
    if (kind === 'form') preview();
  }

  function afterStep() {
    const ev = s.lastEvent;
    s.lastEvent = null;
    if (ev && ev.kind === 'exit') { stop(); toast(`${REASON_REPLAY[ev.trade.reason] || '出場'}：${fmtMoney(ev.trade.pnl, 2, true)} ${C()}（${fmtPct(ev.trade.pnl / ev.trade.margin, 1, true)}）`); }
    if (ev && ev.kind === 'reject') { stop(); toast(ev.text); }
    if (s.done) stop();
    update();
  }

  el.addEventListener('click', (e) => {
    if (!s) return;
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
      else if (act === 'reveal') { stop(); s.reveal(); s.lastEvent = null; update(); }
      else if (act === 'auto') {
        if (timer) { stop(); update(); } else { timer = setInterval(() => { s.step(1); afterStep(); }, 350); update(); }
      } else if (act === 'again') { stop(); onAgain(); }
    } catch (err) { toast(err.message); }
  });
  el.addEventListener('change', (e) => {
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
