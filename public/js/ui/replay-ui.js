// 模擬下單（K 線回放）的畫面：圖表只畫到目前這一根，下單面板、播放控制、損益與交易紀錄
import { esc, decorate, term } from './info.js';
import { candleChart, chartTime, cssVar } from './charts.js';
import { fmtMoney, fmtPct, fmtPrice, fmtStamp, signClass } from './format.js';
import { REASON_REPLAY } from '../core/replay.js';
import { TF_LABEL } from '../core/util.js';

export function createReplayUI({ el, toast, onAgain }) {
  let s = null; // ReplaySession
  let opts = {};
  let chart = null;
  let timer = 0;
  let dir = 'long';

  const C = () => (s && s.market === 'tw' ? 'TWD' : 'USDT');
  const stop = () => { if (timer) { clearInterval(timer); timer = 0; } };
  const timeLabel = (st) => (opts.random ? `隨機模式（日期已隱藏）· 第 ${st.barsPlayed} 根` : fmtStamp(s.ds, st.time));

  function mount(session, o = {}) {
    stop();
    s = session;
    opts = o;
    dir = 'long';
    render(true);
  }

  function drawChart() {
    if (chart) { chart.destroy(); chart = null; }
    const box = el.querySelector('#rp-chart');
    const ds = s.ds;
    const T = (i) => chartTime(ds, ds.times ? ds.times[i] : ds.t0 + i * ds.baseMs);
    const bars = s.candles(220);
    const candles = bars.map((b) => ({ time: T(b.i), open: b.o, high: b.h, low: b.l, close: b.c }));
    const first = bars[0].i;
    const markers = [];
    const up = cssVar('--up'); const dn = cssVar('--down');
    for (const t of s.trades) {
      if (t.exitIdx < first) continue;
      if (t.entryIdx >= first) markers.push({ time: T(t.entryIdx), position: t.dir > 0 ? 'belowBar' : 'aboveBar', color: t.dir > 0 ? up : dn, shape: t.dir > 0 ? 'arrowUp' : 'arrowDown', text: t.dir > 0 ? '多' : '空' });
      markers.push({ time: T(t.exitIdx), position: t.dir > 0 ? 'aboveBar' : 'belowBar', color: t.pnl >= 0 ? up : dn, shape: 'circle', text: `${REASON_REPLAY[t.reason] || ''} ${fmtMoney(t.pnl, 2, true)}` });
    }
    const st = s.status();
    const lines = [];
    const flatLine = (v, color, title, dashed = true) => lines.push({ color, title, dashed, width: 1, data: candles.map((c) => ({ time: c.time, value: v })) });
    if (st.open) {
      if (st.open.entryIdx >= first) markers.push({ time: T(st.open.entryIdx), position: st.open.dir > 0 ? 'belowBar' : 'aboveBar', color: st.open.dir > 0 ? up : dn, shape: st.open.dir > 0 ? 'arrowUp' : 'arrowDown', text: st.open.dir > 0 ? '多' : '空' });
      flatLine(st.open.entryPrice, '#4c82ff', '進場');
      if (st.open.slPrice) flatLine(st.open.slPrice, dn, '停損');
      if (st.open.tpPrice) flatLine(st.open.tpPrice, up, '停利');
      if (st.open.liqPrice > 0 && st.open.lev > 1) flatLine(st.open.liqPrice, '#a855f7', '強平');
    }
    markers.sort((a, b) => a.time - b.time);
    chart = candleChart(box, { candles, markers, lines });
    if (opts.random) chart.chart.applyOptions({ timeScale: { visible: false }, localization: { timeFormatter: () => '' } });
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
    const lev = Math.min(perp ? 125 : 1, Number(el.querySelector('#rp-lev') ? el.querySelector('#rp-lev').value : 1) || 1);
    return `<div class="seg" role="radiogroup" aria-label="方向">
        <button type="button" class="seg-btn" data-rp-dir="long" role="radio" aria-checked="${dir === 'long'}">做多（看漲）</button>
        <button type="button" class="seg-btn" data-rp-dir="short" role="radio" aria-checked="${dir === 'short'}" ${perp ? '' : 'disabled'}>做空（看跌）</button></div>
      <div class="grid2" style="margin-top:8px">
        <div class="field"><label class="label" for="rp-margin">投入金額（${C()}）</label><input id="rp-margin" type="number" min="1" step="1" value="${Math.min(100, Math.floor(st.cash))}"></div>
        <div class="field"><label class="label" for="rp-lev">${term('leverage', '槓桿')}（倍）</label><input id="rp-lev" type="number" min="1" max="${perp ? 125 : 1}" step="1" value="${lev}" ${perp ? '' : 'disabled'}></div>
        <div class="field"><label class="label" for="rp-sl">${term('stoploss', '停損')}（價格 %，0＝不設）</label><input id="rp-sl" type="number" min="0" max="99" step="0.1" value="0"></div>
        <div class="field"><label class="label" for="rp-tp">${term('takeprofit', '停利')}（價格 %，0＝不設）</label><input id="rp-tp" type="number" min="0" step="0.1" value="0"></div>
      </div>
      <div class="muted small" id="rp-preview"></div>
      <button type="button" class="btn primary block" data-rp="place" ${s.done ? 'disabled' : ''}>下單（下一根開盤成交）</button>`;
  }

  function preview() {
    const box = el.querySelector('#rp-preview');
    if (!box) return;
    const st = s.status();
    const m = Number(el.querySelector('#rp-margin').value) || 0;
    const lev = Number(el.querySelector('#rp-lev').value) || 1;
    const sl = Number(el.querySelector('#rp-sl').value) || 0;
    const tp = Number(el.querySelector('#rp-tp').value) || 0;
    const d = dir === 'long' ? 1 : -1;
    const n = m * lev;
    const parts = [`名目價值約 ${fmtMoney(n)} ${C()}（參考價 ${fmtPrice(st.price)}）`];
    if (sl) parts.push(`停損價約 ${fmtPrice(st.price * (1 - (d * sl) / 100))}，觸發時約虧 ${fmtMoney((n * sl) / 100)}`);
    if (tp) parts.push(`停利價約 ${fmtPrice(st.price * (1 + (d * tp) / 100))}，觸發時約賺 ${fmtMoney((n * tp) / 100)}`);
    if (s.market === 'perp' && lev > 1) parts.push(`價格反向約 ${(100 / lev).toFixed(1)}% 會被強制平倉`);
    box.textContent = parts.join('；') + '（實際以下一根開盤價為準，另計手續費與滑價）';
  }

  function render(first = false) {
    const st = s.status();
    const ds = s.ds;
    const rows = s.trades.slice().reverse().map((t, i) => `<tr><td>${s.trades.length - i}</td><td class="${t.dir > 0 ? 'pos' : 'neg'}">${t.dir > 0 ? '做多' : '做空'} ${t.lev}×</td>
      <td>${opts.random ? '—' : fmtStamp(ds, t.entryTime)}</td><td>${fmtPrice(t.entryPrice)}</td><td>${fmtPrice(t.exitPrice)}</td><td>${REASON_REPLAY[t.reason] || t.reason}</td><td>${t.bars}</td>
      <td class="${signClass(t.pnl)}">${fmtMoney(t.pnl, 2, true)}</td><td class="${signClass(t.pnl)}">${fmtPct(t.pnl / t.margin, 1, true)}</td></tr>`).join('');
    el.innerHTML = `<div class="rp-head"><h2>🎮 模擬下單：${esc(s.S.symbol)}${s.S.name ? ' ' + esc(s.S.name) : ''}（${TF_LABEL[ds.baseTf] || ds.baseTf} K 線）</h2>
        <div class="muted small" data-testid="rp-time">目前：<b>${esc(timeLabel(st))}</b>　收盤價 <b>${fmtPrice(st.price)}</b>　${st.barsLeft > 0 ? `之後還有 ${st.barsLeft} 根可以播放` : '<b>已經播放到最新一根</b>'}</div></div>
      <div id="rp-chart" class="chart-box"></div>
      <div class="rp-controls">
        <button type="button" class="btn" data-rp="step" data-n="1" ${s.done ? 'disabled' : ''} title="鍵盤 →">▶ 下一根</button>
        <button type="button" class="btn" data-rp="step" data-n="10" ${s.done ? 'disabled' : ''} title="鍵盤 Shift+→">▶▶ 10 根</button>
        <button type="button" class="btn" data-rp="step" data-n="50" ${s.done ? 'disabled' : ''}>▶▶▶ 50 根</button>
        <button type="button" class="btn" data-rp="auto" ${s.done ? 'disabled' : ''}>${timer ? '⏸ 暫停' : '⏯ 自動播放'}</button>
        <button type="button" class="btn" data-rp="reveal" ${s.done ? 'disabled' : ''}>⏩ 直接揭曉結果</button>
        <button type="button" class="btn ghost" data-rp="again">↻ 重新開始</button>
      </div>
      <div class="rp-grid">
        <div class="card-lite">${orderPanel(st)}</div>
        <div class="card-lite rp-stats" data-testid="rp-stats">
          <div class="rp-row"><span>模擬資金</span><b>${fmtMoney(s.capital)} ${C()}</b></div>
          <div class="rp-row big"><span>目前淨值</span><b class="${signClass(st.equity - s.capital)}" data-testid="rp-equity">${fmtMoney(st.equity)} ${C()}</b></div>
          <div class="rp-row"><span>報酬率</span><b class="${signClass(st.ret)}">${fmtPct(st.ret, 2, true)}</b></div>
          <div class="rp-row"><span>已實現損益</span><b class="${signClass(st.realized)}">${fmtMoney(st.realized, 2, true)}</b></div>
          <div class="rp-row"><span>已平倉筆數／勝率</span><b>${st.trades}${st.trades ? `／${fmtPct(st.winRate, 0)}` : ''}</b></div>
          <div class="rp-row"><span>可用資金</span><b>${fmtMoney(st.cash)}</b></div>
        </div>
      </div>
      ${s.done ? `<div class="note ${st.ret >= 0 ? 'good' : 'bad'}" data-testid="rp-final"><b>模擬結束</b>：從 ${fmtMoney(s.capital)} 變成 ${fmtMoney(st.equity)} ${C()}（${fmtPct(st.ret, 2, true)}），共 ${st.trades} 筆。${opts.random ? `這段行情的起點是 ${esc(fmtStamp(ds, ds.times ? ds.times[s.start] : ds.t0 + s.start * ds.baseMs))}。` : ''}</div>` : ''}
      <div class="tbl-wrap" style="margin-top:10px"><table class="tbl" data-testid="rp-trades"><thead><tr><th>#</th><th>方向</th><th>進場時間</th><th>進場價</th><th>出場價</th><th>出場原因</th><th>K 數</th><th>損益</th><th>報酬（對保證金）</th></tr></thead><tbody>${rows || '<tr><td colspan="9" class="muted">還沒有平倉的交易</td></tr>'}</tbody></table></div>
      <div class="muted small" style="margin-top:6px">規則和回測相同：只看得到已收盤的 K 線、下單與平倉在<b>下一根開盤價</b>成交、手續費與不利方向滑價照步驟 1 的設定計算、同一根 K 線同時碰到停損停利一律先算停損、高槓桿會被強制平倉、永續合約計資金費率。鍵盤：→ 下一根、Shift+→ 10 根。這是練習工具，不代表實盤表現。</div>`;
    drawChart();
    decorate(el);
    if (!st.open && !st.pending && el.querySelector('#rp-margin')) preview();
    if (first) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function afterStep() {
    const ev = s.lastEvent;
    s.lastEvent = null;
    if (ev && ev.kind === 'exit') { stop(); toast(`${REASON_REPLAY[ev.trade.reason] || '出場'}：${fmtMoney(ev.trade.pnl, 2, true)} ${C()}（${fmtPct(ev.trade.pnl / ev.trade.margin, 1, true)}）`); }
    if (ev && ev.kind === 'reject') { stop(); toast(ev.text); }
    if (s.done) stop();
    render();
  }

  el.addEventListener('click', (e) => {
    if (!s) return;
    const d = e.target.closest('[data-rp-dir]');
    if (d && !d.disabled) { dir = d.dataset.rpDir; el.querySelectorAll('[data-rp-dir]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.rpDir === dir))); preview(); return; }
    const b = e.target.closest('[data-rp]');
    if (!b) return;
    const act = b.dataset.rp;
    try {
      if (act === 'step') { s.step(Number(b.dataset.n) || 1); afterStep(); }
      else if (act === 'place') {
        s.place({ dir, margin: Number(el.querySelector('#rp-margin').value), lev: Number(el.querySelector('#rp-lev').value) || 1, sl: Number(el.querySelector('#rp-sl').value) || 0, tp: Number(el.querySelector('#rp-tp').value) || 0 });
        render();
      } else if (act === 'cancel') { s.cancel(); render(); }
      else if (act === 'close') { s.close(); render(); }
      else if (act === 'reveal') { stop(); s.reveal(); s.lastEvent = null; render(); }
      else if (act === 'auto') {
        if (timer) { stop(); render(); } else { timer = setInterval(() => { s.step(1); afterStep(); }, 350); render(); }
      } else if (act === 'again') { stop(); onAgain(); }
    } catch (err) { toast(err.message); }
  });
  el.addEventListener('input', (e) => { if (e.target.closest('#rp-margin, #rp-lev, #rp-sl, #rp-tp')) preview(); });
  document.addEventListener('keydown', (e) => {
    if (!s || el.hidden || e.key !== 'ArrowRight' || /input|select|textarea/i.test((document.activeElement || {}).tagName || '')) return;
    if (document.body.classList.contains('tut-open')) return;
    e.preventDefault();
    s.step(e.shiftKey ? 10 : 1);
    afterStep();
  });

  return { mount, stop, get session() { return s; } };
}
