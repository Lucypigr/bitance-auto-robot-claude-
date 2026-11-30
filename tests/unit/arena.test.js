import test from 'node:test';
import assert from 'node:assert/strict';
import { Arena, BOTS, arenaStart, loadRecord, saveGame, summarizeRecord } from '../../public/js/core/arena.js';
import { HISTORY_BARS } from '../../public/js/core/replay.js';
import { mkDs } from '../helpers/ds.js';
import { makeRng } from '../../public/js/core/util.js';

const C0 = { fee: 0.0005, slippage: 0.0002, mmr: 0.005 };
// 有漲有跌、有震盪的行情（讓每位 AI 都有機會出手）
function wave(n = 700) {
  const bars = [];
  const rng = makeRng(42);
  let p = 100;
  for (let i = 0; i < n; i++) {
    const drift = Math.sin(i / 60) * 0.003 + (rng() - 0.5) * 0.02;
    const o = p; p = p * (1 + drift);
    bars.push([o, Math.max(o, p) * 1.003, Math.min(o, p) * 0.997, p]);
  }
  return bars;
}

test('每位 AI 都會在比賽中出手（行情有趨勢也有震盪），排名包含你和所有 AI', () => {
  const { ds } = mkDs(wave());
  const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, seed: 7 });
  a.reveal();
  assert.ok(a.done);
  const rows = a.standings();
  assert.equal(rows.length, 1 + BOTS.length);
  assert.ok(rows.some((r) => r.isUser));
  for (let k = 1; k < rows.length; k++) assert.ok(rows[k - 1].equity >= rows[k].equity);
  for (const b of a.bots) assert.ok(b.sess.trades.length >= 1, `${b.def.name} 沒有交易`);
  // 淨值曲線：每播放一根記一筆，長度一致
  for (const r of rows) assert.equal(r.eq.length, a.user.cursor - a.user.start + 1);
});

test('AI 沒有偷看未來：改掉「之後」的 K 線，之前的決策與損益完全不變', () => {
  const bars = wave();
  const cut = 400;
  const changed = bars.map((b, i) => (i > cut + 1 ? b.map((x) => x * (1 + 0.3 * Math.sin(i))) : b));
  const run = (bs) => {
    const { ds } = mkDs(bs);
    const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, seed: 3 });
    a.user.step(cut - 250, { stopOnExit: false });
    a.sync();
    return a;
  };
  const A = run(bars); const B = run(changed);
  assert.deepEqual(B.feed.map((e) => e.text), A.feed.map((e) => e.text));
  for (let k = 0; k < A.bots.length; k++) assert.deepEqual(B.bots[k].sess.eq, A.bots[k].sess.eq);
});

test('回合長度：播到 start + bars 就結束；抱緊阿婆第一根就買進並抱到最後', () => {
  const { ds } = mkDs(wave());
  const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, bars: 50, bots: ['hold'] });
  assert.equal(a.bots[0].sess.pending.dir, 'long');
  a.user.step(10); a.sync();
  assert.ok(a.bots[0].sess.pos, '持有中');
  a.reveal();
  assert.equal(a.user.cursor, 300);
  const t = a.bots[0].sess.trades;
  assert.equal(t.length, 1);
  assert.equal(t[0].reason, 'end');
  assert.equal(t[0].entryIdx, 251);
});

test('現貨不做空：所有 AI 的交易都是做多', () => {
  const { ds } = mkDs(wave(), { market: 'spot' });
  const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, seed: 1 });
  a.reveal();
  for (const b of a.bots) for (const t of b.sess.trades) assert.equal(t.dir, 1);
});

test('隨機起點會留下回合長度；戰績統計', () => {
  const { ds } = mkDs(wave());
  for (let k = 0; k < 20; k++) {
    const s = arenaStart(ds, 0, 'random', 100, () => k / 20);
    assert.ok(s >= HISTORY_BARS && s + 100 <= ds.symbols[0].last);
  }
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(summarizeRecord(loadRecord(store)), null);
  saveGame({ rank: 1, n: 6, beatHold: true }, store);
  saveGame({ rank: 3, n: 6, beatHold: false }, store);
  const s = summarizeRecord(loadRecord(store));
  assert.equal(s.n, 2); assert.equal(s.firsts, 1); assert.equal(s.avgRank, 2); assert.equal(s.beatHold, 1);
});
