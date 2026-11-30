import test from 'node:test';
import assert from 'node:assert/strict';
import { Arena, BOTS, arenaStart, arenaBars, loadRecord, saveGame, summarizeRecord } from '../../public/js/core/arena.js';
import { HISTORY_BARS } from '../../public/js/core/replay.js';
import { mkDs } from '../helpers/ds.js';
import { makeRng } from '../../public/js/core/util.js';

const C0 = { fee: 0.0005, slippage: 0.0002, mmr: 0.005 };
// 有趨勢段也有震盪段、成交量會變化的行情（讓每位 AI 都有機會出手）
function market(n = 700, seed = 42) {
  const rng = makeRng(seed);
  const bars = []; const vol = [];
  let p = 100; let anchor = 100;
  for (let i = 0; i < n; i++) {
    const seg = Math.floor(i / 90) % 3; // 0 漲、1 震盪、2 跌
    const z = (rng() + rng() + rng() - 1.5) * 0.012;
    const drift = seg === 0 ? 0.003 : seg === 2 ? -0.003 : (anchor - p) / p * 0.15;
    if (seg !== 1) anchor = p;
    const o = p; p = p * (1 + drift + z);
    const wick = 0.002 + rng() * 0.006;
    bars.push([o, Math.max(o, p) * (1 + wick * rng()), Math.min(o, p) * (1 - wick * rng()), p]);
    vol.push(100 * (0.5 + rng()) * (1 + Math.abs(p / o - 1) * 80));
  }
  return { bars, vol };
}
function mkMarket(opts = {}, gen = market()) {
  const r = mkDs(gen.bars, opts);
  r.ds.symbols[0].v = Float64Array.from(gen.vol);
  return r;
}
const wave = () => market().bars;

test('每位 AI 都會在比賽中出手（行情有趨勢也有震盪），排名包含你和所有 AI', () => {
  const { ds } = mkMarket();
  const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, bars: 449, seed: 7 });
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
  const g = market();
  const run = (bs) => {
    const { ds } = mkMarket({}, { bars: bs, vol: g.vol });
    const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, bars: 449, seed: 3 });
    a.user.step(cut - 250, { stopOnExit: false });
    a.sync();
    return a;
  };
  const A = run(bars); const B = run(changed);
  assert.deepEqual(B.feed.map((e) => e.text), A.feed.map((e) => e.text));
  for (let k = 0; k < A.bots.length; k++) assert.deepEqual(B.bots[k].sess.eq, A.bots[k].sess.eq);
});

test('回合長度：播到 start + bars 就結束；抱緊阿婆第一根就買進並抱到最後', () => {
  const { ds } = mkMarket();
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
  const { ds } = mkMarket({ market: 'spot' });
  const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, bars: 449, seed: 1 });
  a.reveal();
  for (const b of a.bots) for (const t of b.sess.trades) assert.equal(t.dir, 1);
});

test('隨機起點會留下回合長度；戰績統計', () => {
  const { ds } = mkMarket();
  for (let k = 0; k < 20; k++) {
    const s = arenaStart(ds, 0, 'random', 100, () => k / 20);
    assert.ok(s >= HISTORY_BARS && s + 100 <= ds.symbols[0].last);
  }
  assert.equal(arenaStart(ds, 0, 'latest', 100), ds.symbols[0].last - 100);
  assert.throws(() => arenaStart(ds, 0, 'latest', 600), /回測資料長度/);
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(summarizeRecord(loadRecord(store)), null);
  saveGame({ rank: 1, n: 6, beatHold: true }, store);
  saveGame({ rank: 3, n: 6, beatHold: false }, store);
  const s = summarizeRecord(loadRecord(store));
  assert.equal(s.n, 2); assert.equal(s.firsts, 1); assert.equal(s.avgRank, 2); assert.equal(s.beatHold, 1);
});

test('比賽期間換算成 K 線根數：當沖～3 個月；太少、太多、台股當沖都會提醒', () => {
  const mk = (baseMs, market = 'perp') => ({ baseMs, market });
  assert.equal(arenaBars(mk(5 * 60000), '1d'), 288);
  assert.equal(arenaBars(mk(3600000), '1m'), 720);
  assert.throws(() => arenaBars(mk(86400000), '1d'), /執行週期太大/);
  assert.throws(() => arenaBars(mk(5 * 60000), '3m'), /太多/);
  assert.equal(arenaBars(mk(86400000, 'tw'), '1m'), 21);
  assert.throws(() => arenaBars(mk(86400000, 'tw'), '1d'), /台股/);
});

test('AI 會臨場調整：浮盈後停損移到成本價／移動停損，並寫在動態裡', () => {
  const { ds } = mkMarket();
  const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, bars: 449, seed: 7 });
  a.reveal();
  assert.ok(a.feed.some((e) => /成本價|移動停損/.test(e.text)), '應該有保本或移動停損');
  const reasons = a.bots.flatMap((b) => b.sess.trades.map((t) => t.reason));
  assert.ok(reasons.includes('trail') || reasons.includes('sl'));
});

test('你的自動交易：開啟後依策略下單，可中途切換或關閉；手動單照樣有效', () => {
  const { ds } = mkMarket();
  const a = new Arena({ ds, si: 0, start: 250, capital: 1000, costs: C0, bars: 449, bots: ['hold'] });
  a.setAutopilot('master');
  a.user.step(150, { stopOnExit: false }); a.sync();
  const n1 = a.user.trades.length + (a.user.pos ? 1 : 0);
  assert.ok(n1 >= 1, '自動交易有出手');
  assert.ok(a.feed.some((e) => e.user && /自動/.test(e.name)));
  a.setAutopilot('learner');
  a.user.step(150, { stopOnExit: false });
  a.setAutopilot(null);
  const before = a.user.trades.length + (a.user.pos || a.user.pending ? 1 : 0);
  if (a.user.pos) { a.user.close(); }
  a.user.step(60, { stopOnExit: false });
  assert.ok(a.user.trades.length <= before, '關閉後不再自動開新倉');
  assert.throws(() => a.setAutopilot('monkey'));
});
