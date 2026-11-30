import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewTrade, reviewSession } from '../../public/js/core/review.js';
import { ReplaySession } from '../../public/js/core/replay.js';
import { mkDs } from '../helpers/ds.js';

const C0 = { fee: 0, slippage: 0, mmr: 0.005 };
// 300 根穩定上漲（多頭排列、ATR 約 0.8%），之後接自訂的走勢
function market(tail) {
  const bars = [];
  for (let i = 0; i < 300; i++) { const c = 100 * 1.002 ** i * (1 + 0.003 * Math.sin(i)); bars.push([c, c * 1.004, c * 0.996, c]); }
  return mkDs([...bars, ...tail]).ds;
}
const last = (ds) => ds.symbols[0].c[299];
function play(tail, order, steps = 10) {
  const ds = market(tail);
  const s = new ReplaySession({ ds, si: 0, start: 299, capital: 1000, costs: C0 });
  s.place(order);
  s.step(steps);
  if (s.pos) { s.close(); s.step(1); }
  return { s, t: s.trades[0], ctx: { S: s.S, cursor: s.cursor, cache: {} } };
}

test('好的決策：順勢、停損約 2 倍 ATR、風險 ≤2%、報酬風險比 2 → 決策良好；就算虧損也說是「運氣成本」', () => {
  const p = 100 * 1.002 ** 299;
  const tail = [[p, p * 1.001, p * 0.97, p * 0.975], ...Array.from({ length: 5 }, () => [p * 0.975, p * 0.98, p * 0.97, p * 0.975])];
  const { t, ctx } = play(tail, { dir: 'long', margin: 100, lev: 1, sl: 2, tp: 4 });
  assert.equal(t.reason, 'sl');
  const r = reviewTrade(t, ctx);
  assert.equal(r.quality, 'good', JSON.stringify(r.checks));
  assert.equal(r.win, false);
  assert.match(r.quadrant, /運氣成本/);
  assert.ok(r.checks.some((c) => c.level === 'good' && /順勢/.test(c.text)));
  assert.ok(r.notes.some((c) => /−?1\.0R|-1\.0R/.test(c.text)), JSON.stringify(r.notes));
});

test('壞的決策：沒停損＋10 倍槓桿＋重倉 → 決策需改進；賺錢也要說是運氣', () => {
  const p = 100 * 1.002 ** 299;
  const tail = Array.from({ length: 6 }, (_, i) => [p * (1 + 0.002 * i), p * (1 + 0.002 * i + 0.002), p * (1 + 0.002 * i - 0.001), p * (1 + 0.002 * (i + 1))]);
  const { t, ctx } = play(tail, { dir: 'long', margin: 800, lev: 10 }, 3);
  const r = reviewTrade(t, ctx);
  assert.ok(r.win);
  assert.equal(r.quality, 'poor', JSON.stringify(r.checks));
  assert.match(r.quadrant, /運氣好/);
  assert.ok(r.checks.some((c) => c.level === 'bad' && /沒有設停損/.test(c.text)));
  assert.ok(r.checks.some((c) => c.level === 'bad' && /強制平倉/.test(c.text)));
  assert.ok(r.checks.some((c) => c.level === 'bad' && /單筆風險太大/.test(c.text)));
});

test('逆勢做空、在超賣區追空、停損比波動還近 → 逐項指出', () => {
  const p = 100 * 1.002 ** 299;
  // 先急跌讓 RSI 進超賣，但均線仍是多頭排列 → 做空是逆勢且追空
  const drop = Array.from({ length: 8 }, (_, i) => { const c = p * (1 - 0.012 * (i + 1)); return [c / 0.988, c / 0.988, c * 0.998, c]; });
  const ds = market([...drop, ...Array.from({ length: 10 }, () => { const c = p * 0.9; return [c, c * 1.003, c * 0.997, c]; })]);
  const s = new ReplaySession({ ds, si: 0, start: 307, capital: 1000, costs: C0 });
  s.place({ dir: 'short', margin: 100, lev: 1, sl: 0.3, tp: 1 });
  s.step(5);
  if (s.pos) { s.close(); s.step(1); }
  const r = reviewTrade(s.trades[0], { S: s.S, cursor: s.cursor, cache: {} });
  const txt = r.checks.map((c) => `${c.level}:${c.text}`).join('\n');
  assert.match(txt, /warn:.*容易被正常的來回跳動掃掉/);
  assert.match(txt, /warn:.*追空/);
});

test('事後走勢只看「已播放」的 K 線（不偷看未來）；整段總結會統計常見問題', () => {
  const p = 100 * 1.002 ** 299;
  const tail = [[p, p * 1.001, p * 0.97, p * 0.975], ...Array.from({ length: 10 }, (_, i) => { const c = p * (1 + 0.01 * i); return [c, c * 1.01, c * 0.995, c * 1.005]; })];
  const ds = market(tail);
  const s = new ReplaySession({ ds, si: 0, start: 299, capital: 1000, costs: C0 });
  s.place({ dir: 'long', margin: 100, lev: 1, sl: 2 });
  s.step(5); // 第一根就停損
  const t = s.trades[0];
  const atExit = reviewTrade(t, { S: s.S, cursor: t.exitIdx, cache: {} });
  assert.ok(!atExit.notes.some((c) => /事後/.test(c.text)), '出場當下還看不到之後的走勢');
  const later = reviewTrade(t, { S: s.S, cursor: t.exitIdx + 8, cache: {} });
  assert.ok(later.notes.some((c) => /事後/.test(c.text)), '播放之後才補上事後走勢');
  s.place({ dir: 'long', margin: 900, lev: 10 });
  s.step(2); s.close(); s.step(1);
  const sum = reviewSession(s.trades, { S: s.S, cursor: s.cursor, cache: {} });
  assert.equal(sum.n, 2);
  assert.ok(sum.issues.some((x) => x.k === 'noSl'));
  assert.equal(reviewSession([], {}), null);
});
