// 圖表：TradingView Lightweight Charts（已隨專案一起放在 vendor/，不需要連外部 CDN）
import { createChart, CandlestickSeries, LineSeries, AreaSeries, HistogramSeries, createSeriesMarkers, ColorType, CrosshairMode, LineStyle } from '../../vendor/lightweight-charts.mjs';

const live = new Set();

export const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

/** 以「本機時區」顯示：把 UTC 毫秒轉成圖表用的秒（加上時區位移） */
export function toChartTime(ms) {
  return Math.floor(ms / 1000) - new Date(ms).getTimezoneOffset() * 60;
}

/** 台股日線的時間就是「交易日日期」，不做時區位移；加密貨幣用本機時區 */
export function chartTime(ds, ms) {
  return ds.times ? Math.floor(ms / 1000) : toChartTime(ms);
}

function themeOptions() {
  return {
    layout: { background: { type: ColorType.Solid, color: cssVar('--panel') }, textColor: cssVar('--muted'), fontFamily: 'inherit' },
    grid: { vertLines: { color: cssVar('--border') }, horzLines: { color: cssVar('--border') } },
    rightPriceScale: { borderColor: cssVar('--border') },
    timeScale: { borderColor: cssVar('--border'), timeVisible: true, minBarSpacing: 0.01, secondsVisible: false },
    crosshair: { mode: CrosshairMode.Normal },
  };
}

export function refreshChartTheme() {
  for (const h of live) {
    h.chart.applyOptions(themeOptions());
    if (h.restyle) h.restyle();
  }
}

function base(el) {
  el.innerHTML = '';
  const chart = createChart(el, { ...themeOptions(), autoSize: true, localization: { locale: 'zh-TW' } });
  // 容器第一次有寬度時再 fitContent 一次：圖建立當下若容器還沒排好版（寬度 0），之後會只顯示最後一小段
  let fitted = false;
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
    const w = entries[0] && entries[0].contentRect.width;
    if (!fitted && w > 50) { fitted = true; try { chart.timeScale().fitContent(); } catch { /* ignore */ } ro.disconnect(); }
  }) : null;
  if (ro) ro.observe(el);
  const handle = { chart, el, destroy() { live.delete(handle); if (ro) ro.disconnect(); try { chart.remove(); } catch { /* ignore */ } } };
  live.add(handle);
  return handle;
}

/** K 線圖 */
export function candleChart(el, { candles, markers = [], lines = [], onReady }) {
  const h = base(el);
  const up = () => cssVar('--up');
  const down = () => cssVar('--down');
  const series = h.chart.addSeries(CandlestickSeries, {
    upColor: up(), downColor: down(), borderUpColor: up(), borderDownColor: down(), wickUpColor: up(), wickDownColor: down(),
  });
  series.setData(candles);
  const lineSeries = lines.map((ln) => {
    const s = h.chart.addSeries(LineSeries, { color: ln.color, lineWidth: ln.width || 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, lineStyle: ln.dashed ? LineStyle.Dashed : LineStyle.Solid, title: ln.title || '' });
    s.setData(ln.data);
    return s;
  });
  const mk = createSeriesMarkers(series, markers);
  h.series = series;
  h.setMarkers = (m) => mk.setMarkers(m);
  h.restyle = () => series.applyOptions({ upColor: up(), downColor: down(), borderUpColor: up(), borderDownColor: down(), wickUpColor: up(), wickDownColor: down() });
  h.chart.timeScale().fitContent();
  if (onReady) onReady(h);
  return h;
}

/** 折線／面積圖（淨值、回撤） */
export function lineChart(el, { series, markers = {} }) {
  const h = base(el);
  h.series = {};
  for (const s of series) {
    const opts = { priceLineVisible: false, lastValueVisible: true, title: s.title || '' };
    let ser;
    if (s.type === 'area') {
      ser = h.chart.addSeries(AreaSeries, { ...opts, lineColor: s.color, topColor: s.color + '55', bottomColor: s.color + '08', lineWidth: 2, invertFilledArea: !!s.invert });
    } else {
      ser = h.chart.addSeries(LineSeries, { ...opts, color: s.color, lineWidth: s.width || 2, lineStyle: s.dashed ? LineStyle.Dashed : LineStyle.Solid });
    }
    ser.setData(s.data);
    h.series[s.key] = ser;
    if (markers[s.key] && markers[s.key].length) createSeriesMarkers(ser, markers[s.key]);
  }
  h.chart.timeScale().fitContent();
  return h;
}

export function destroyAll() {
  for (const h of [...live]) h.destroy();
}

/**
 * 看盤用的圖：主圖 K 線＋疊加指標（均線、布林），下方可加多個副圖（成交量、RSI、MACD…）。
 * update() 可以重複呼叫：結構（有哪些指標）沒變就只更新資料，保留使用者的縮放與捲動位置。
 *  candles: [{time, open, high, low, close}]
 *  overlays: [{key, title, color, data:[{time,value}], dashed?}]
 *  panes: [{key, height, series:[{key, type:'line'|'histogram', title, color, data, levels?:[{price,color,title}]}]}]
 *  priceLines: [{price, color, title}]（畫在 K 線上，例如進場價、停損、停利）
 */
export function tradingChart(el) {
  let struct = null;
  const handle = { el, chart: null, destroy() { live.delete(handle); struct = null; if (handle.chart) { try { handle.chart.remove(); } catch { /* ignore */ } handle.chart = null; } } };
  let candle = null;
  let marks = null;
  let series = {};
  let lines = [];
  const build = (overlays, panes, hideTime) => {
    if (handle.chart) { try { handle.chart.remove(); } catch { /* ignore */ } }
    el.innerHTML = '';
    el.style.height = `${360 + panes.reduce((a, p) => a + (p.height || 120), 0)}px`;
    const chart = createChart(el, { ...themeOptions(), autoSize: true, localization: { locale: 'zh-TW', ...(hideTime ? { timeFormatter: () => '' } : {}) }, ...(hideTime ? { timeScale: { ...themeOptions().timeScale, visible: false } } : {}) });
    handle.chart = chart;
    const up = () => cssVar('--up');
    const down = () => cssVar('--down');
    candle = chart.addSeries(CandlestickSeries, { upColor: up(), downColor: down(), borderUpColor: up(), borderDownColor: down(), wickUpColor: up(), wickDownColor: down() });
    handle.restyle = () => candle.applyOptions({ upColor: up(), downColor: down(), borderUpColor: up(), borderDownColor: down(), wickUpColor: up(), wickDownColor: down() });
    marks = createSeriesMarkers(candle, []);
    series = {};
    lines = [];
    for (const o of overlays) series[o.key] = chart.addSeries(LineSeries, { color: o.color, lineWidth: o.width || 1, lineStyle: o.dashed ? LineStyle.Dashed : LineStyle.Solid, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, title: o.title || '' });
    panes.forEach((p, i) => {
      for (const s of p.series) {
        const opt = { color: s.color, priceLineVisible: false, lastValueVisible: true, title: s.title || '' };
        const ser = s.type === 'histogram' ? chart.addSeries(HistogramSeries, { ...opt, priceFormat: s.volume ? { type: 'volume' } : undefined }, i + 1) : chart.addSeries(LineSeries, { ...opt, lineWidth: 1 }, i + 1);
        for (const lv of s.levels || []) ser.createPriceLine({ price: lv.price, color: lv.color || cssVar('--muted'), lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false, title: lv.title || '' });
        series[`${p.key}:${s.key}`] = ser;
      }
    });
    // 用比例分配高度（建立當下容器可能還沒有尺寸，setHeight 會失效）
    try { const ps = chart.panes(); ps[0].setStretchFactor(360); panes.forEach((p, i) => ps[i + 1] && ps[i + 1].setStretchFactor(p.height || 120)); } catch { /* ignore */ }
    live.add(handle);
  };
  handle.update = ({ candles, overlays = [], panes = [], markers = [], priceLines = [], visible = 150, hideTime = false }) => {
    const key = JSON.stringify([overlays.map((o) => o.key), panes.map((p) => [p.key, p.series.map((s) => s.key)]), hideTime]);
    const fresh = key !== struct;
    let atEnd = true;
    if (!fresh) { try { atEnd = handle.chart.timeScale().scrollPosition() > -3; } catch { /* ignore */ } }
    if (fresh) { build(overlays, panes, hideTime); struct = key; }
    candle.setData(candles);
    for (const o of overlays) series[o.key].setData(o.data);
    for (const p of panes) for (const s of p.series) series[`${p.key}:${s.key}`].setData(s.data);
    marks.setMarkers(markers);
    for (const l of lines) { try { candle.removePriceLine(l); } catch { /* ignore */ } }
    lines = priceLines.map((pl) => candle.createPriceLine({ price: pl.price, color: pl.color, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: pl.title || '' }));
    const ts = handle.chart.timeScale();
    if (fresh) ts.setVisibleLogicalRange({ from: Math.max(0, candles.length - visible), to: candles.length + 3 });
    else if (atEnd) ts.scrollToRealTime();
  };
  return handle;
}
