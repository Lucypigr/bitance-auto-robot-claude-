import test from 'node:test';
import assert from 'node:assert/strict';
import { ReplaySession, replayStart, HISTORY_BARS } from '../../public/js/core/replay.js';
import { mkDs, flat } from '../helpers/ds.js';

const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) <= e, `${a} !≈ ${b}`);
const C0 = { fee: 0, slippage: 0, mmr: 0.005 };
function session(tail, { start = 2, capital = 1000, costs = C0, market = 'perp' } = {}) {
  const bars = [...flat(100, start + 1), ...tail];
  const { ds } = mkDs(bars, { market });
  return new ReplaySession({ ds, si: 0, start, capital, costs });
}

test('看不到未來：candles 只到目前這一根；下單後要等下一根「開盤價」才成交', () => {
  const s = session([[100, 101, 99, 100], [110, 112, 108, 111], ...flat(111, 3)]);
  assert.equal(s.candles().at(-1).i, s.cursor);
  s.place({ dir: 'long', margin: 100, lev: 1 });
  assert.equal(s.status().open, null);
  assert.ok(s.status().pending);
  s.step(1);
  const st = s.status();
  assert.equal(st.open.entryPrice, 100, '以下一根的開盤價成交');
  assert.equal(st.open.entryIdx, s.cursor);
});

test('做多 → 往前播放 → 即時損益；手動平倉在下一根開盤成交；資金與報酬率正確', () => {
  const s = session([[100, 101, 99, 100], [110, 112, 108, 111], [111, 113, 110, 112], ...flat(112, 3)]);
  s.place({ dir: 'long', margin: 100, lev: 2 }); // 名目 200 → 2 單位
  s.step(1); // 進場 100
  s.step(1); // 收盤 111
  near(s.status().open.pnl, 2 * (111 - 100));
  near(s.status().open.roe, 22 / 100);
  s.close();
  assert.equal(s.status().open.closing, true);
  s.step(1); // 下一根開盤 111 平倉
  assert.equal(s.trades.length, 1);
  assert.equal(s.trades[0].reason, 'time');
  assert.equal(s.trades[0].manual, true);
  near(s.trades[0].pnl, 22);
  near(s.cash, 1022);
  near(s.status().ret, 0.022);
  assert.equal(s.status().open, null);
});

test('停利／停損自動觸發，播放會停在出場那一根；做空對稱', () => {
  const s = session([[100, 101, 99, 100], [100, 106, 99.5, 105], ...flat(105, 5)]);
  s.place({ dir: 'long', margin: 100, lev: 1, tp: 5 });
  const moved = s.step(10); // 要求播 10 根，但停利後就停
  assert.equal(s.trades[0].reason, 'tp');
  near(s.trades[0].pnl, 5);
  assert.ok(moved < 10);
  const t = session([[100, 101, 99, 100], [100, 100.5, 94, 95], ...flat(95, 3)]);
  t.place({ dir: 'short', margin: 100, lev: 1, tp: 4 });
  t.step(5);
  assert.equal(t.trades[0].reason, 'tp');
  near(t.trades[0].pnl, 4);
});

test('高槓桿被清算：虧掉整筆保證金', () => {
  const s = session([[100, 101, 99, 100], [100, 100, 85, 86], ...flat(86, 3)]);
  s.place({ dir: 'long', margin: 100, lev: 10 });
  s.step(5);
  assert.equal(s.trades[0].reason, 'liq');
  near(s.trades[0].pnl, -100);
  near(s.cash, 900);
});

test('成本：手續費與滑價會讓剛進場就小虧', () => {
  const s = session([[100, 100, 100, 100], ...flat(100, 3)], { costs: { fee: 0.001, slippage: 0.001, mmr: 0.005 } });
  s.place({ dir: 'long', margin: 100, lev: 1 });
  s.step(1);
  assert.ok(s.status().open.pnl < 0, '價格沒動也因成本小虧');
});

test('下單驗證：不能重複下單、超過資金、現貨做空、現貨開槓桿；可取消掛單', () => {
  const s = session([...flat(100, 5)]);
  assert.throws(() => s.place({ dir: 'long', margin: 2000, lev: 1 }), /超過可用資金/);
  s.place({ dir: 'long', margin: 100, lev: 1 });
  assert.throws(() => s.place({ dir: 'long', margin: 100, lev: 1 }), /已經有持倉或掛單/);
  s.cancel();
  assert.equal(s.pending, null);
  const spot = session([...flat(100, 5)], { market: 'spot' });
  assert.throws(() => spot.place({ dir: 'short', margin: 100, lev: 1 }), /現貨不能做空/);
  assert.throws(() => spot.place({ dir: 'long', margin: 100, lev: 3 }), /槓桿/);
});

test('揭曉：一路播放到最後，持倉以最後一根收盤結算；播放到底後不能再下單', () => {
  const s = session([[100, 101, 99, 100], ...Array.from({ length: 10 }, (_, i) => [100 + i, 101 + i, 99 + i, 101 + i])]);
  s.place({ dir: 'long', margin: 100, lev: 1 });
  s.reveal();
  assert.ok(s.done);
  assert.equal(s.trades.length, 1);
  assert.equal(s.trades[0].reason, 'end');
  assert.ok(s.trades[0].pnl > 0);
  assert.throws(() => s.place({ dir: 'long', margin: 10, lev: 1 }), /最後一根/);
});

test('起點：依回推時間換算根數；資料不夠時說明要調多長；隨機起點在範圍內', () => {
  const n = HISTORY_BARS + 400;
  const { ds } = mkDs(flat(100, n)); // 1h
  assert.equal(replayStart(ds, 0, '12h'), n - 1 - 12);
  assert.equal(replayStart(ds, 0, '1d'), n - 1 - 24);
  assert.throws(() => replayStart(ds, 0, '30d'), /至少 \d+ 天/);
  const r = replayStart(ds, 0, 'random', () => 0.5);
  assert.ok(r >= HISTORY_BARS && r < n - 20);
  const daily = mkDs(flat(100, n), { baseMs: 86400000 }).ds;
  assert.throws(() => replayStart(daily, 0, '12h'), /執行週期太大/);
});

test('合成大週期 K 線：OHLCV 正確、只到目前這一根、最後一根標示形成中；改未來資料不影響', () => {
  const H = 3600000;
  const bars = Array.from({ length: 30 }, (_, i) => [100 + i, 101 + i, 99 + i, 100.5 + i]);
  const { ds } = mkDs(bars); // 1h，t0 = 0（UTC 00:00）
  const s = new ReplaySession({ ds, si: 0, start: 9, capital: 1000, costs: C0 });
  const k4 = s.aggregate(4 * H);
  assert.equal(k4.length, 3); // 0–3、4–7、8–9（形成中）
  assert.deepEqual([k4[0].o, k4[0].h, k4[0].l, k4[0].c], [100, 104, 99, 103.5]);
  assert.equal(k4[0].partial, false);
  assert.equal(k4[2].partial, true);
  assert.equal(k4[2].c, 109.5, '形成中的那根收盤＝目前這一根的收盤');
  assert.equal(k4[2].h, 110);
  near(k4[0].v, 400);
  const same = s.aggregate(H);
  assert.equal(same.length, 10);
  assert.equal(same.at(-1).i0, 9);
  // 改動 cursor 之後的資料，合成結果不變（沒有偷看）
  ds.symbols[0].h[11] = 9999;
  assert.deepEqual(s.aggregate(4 * H).map((b) => b.h), k4.map((b) => b.h));
  s.step(2); // cursor 11 → 8–11 走完
  const after = s.aggregate(4 * H);
  assert.equal(after[2].partial, false);
  assert.equal(after[2].h, 9999);
  assert.equal(s.bucketOf(11, 4 * H), 8 * H);
});

test('持倉中改停損價：下一根開盤才生效；移到成本價後回落就保本出場', () => {
  const s = session([[100, 101, 99, 100], [100, 106, 100, 105], [105, 106, 104, 105], [105, 105, 98, 99], ...flat(99, 3)]);
  s.place({ dir: 'long', margin: 100, lev: 1, sl: 5 });
  s.step(1); // 進場 100，停損 95
  s.step(1); // 收 105
  assert.equal(s.status().open.slPrice, 95);
  s.breakeven();
  assert.equal(s.status().open.slNext, 100, '已送出、下一根生效');
  assert.equal(s.status().open.slPrice, 95);
  s.step(1); // 新停損 100 生效
  assert.equal(s.status().open.slPrice, 100);
  s.step(1); // 最低 98 → 在 100 停損
  assert.equal(s.trades.length, 1);
  near(s.trades[0].exitPrice, 100);
  near(s.trades[0].pnl, 0);
  assert.throws(() => s.modify({ slPrice: 120 }), /沒有可以調整/);
});

test('停損價方向不合理會擋下；停利價可以中途設定並觸發', () => {
  const s = session([[100, 101, 99, 100], [100, 102, 99, 101], [101, 108, 101, 107], ...flat(107, 3)]);
  s.place({ dir: 'long', margin: 100, lev: 1 });
  s.step(2);
  assert.throws(() => s.modify({ slPrice: 105 }), /低於目前價格/);
  assert.throws(() => s.modify({ tpPrice: 90 }), /高於目前價格/);
  s.modify({ tpPrice: 106 });
  s.step(1);
  assert.equal(s.trades[0].reason, 'tp');
  near(s.trades[0].exitPrice, 106);
});

test('減倉一半、加碼：下一根開盤市價成交，損益與數量正確', () => {
  const s = session([[100, 101, 99, 100], [100, 101, 99, 100], [110, 111, 109, 110], [120, 121, 119, 120], ...flat(120, 3)]);
  s.place({ dir: 'long', margin: 100, lev: 1 }); // 1 單位
  s.step(2); // 進場 100，收 100
  s.add(100); // 下一根 110 加碼 100/110 單位
  s.step(1);
  const o = s.status().open;
  near(o.qty, 1 + 100 / 110);
  near(o.avgPrice, 200 / (1 + 100 / 110));
  s.reduce(0.5);
  s.step(1); // 120 減一半
  near(s.status().open.qty, (1 + 100 / 110) / 2);
  s.close(); s.step(1);
  near(s.trades[0].pnl, (1 + 100 / 110) * 120 - 200);
  assert.throws(() => s.add(-1), /加碼金額/);
});

test('反手：下一根開盤先平多、同時開空', () => {
  const s = session([[100, 101, 99, 100], [100, 101, 99, 100], [110, 111, 109, 110], [100, 101, 99, 100], ...flat(100, 3)]);
  s.place({ dir: 'long', margin: 100, lev: 1 });
  s.step(2);
  s.reverse();
  assert.equal(s.status().open.reversing, true);
  s.step(1, { stopOnExit: false }); // 110 平多、開空
  assert.equal(s.trades.length, 1);
  near(s.trades[0].pnl, 10);
  assert.equal(s.status().open.dir, -1);
  near(s.status().open.entryPrice, 110);
  s.step(1); // 收 100
  near(s.status().open.pnl, (100 / 110) * 10 + 0, 1e-6);
});

test('快轉（揭曉）的結果和一根一根播放完全一樣（含淨值曲線）', () => {
  const tail = [];
  let p = 100;
  for (let i = 0; i < 300; i++) { const o = p; p *= 1 + Math.sin(i * 1.3) * 0.01; tail.push([o, Math.max(o, p) * 1.004, Math.min(o, p) * 0.996, p]); }
  const C1 = { fee: 0.0005, slippage: 0.0003, mmr: 0.005 };
  const mk = () => { const s = session(tail, { costs: C1 }); s.place({ dir: 'long', margin: 300, lev: 3, sl: 6, tp: 0 }); s.step(5); s.modify({ tpPrice: s.S.c[s.cursor] * 1.05 }); return s; };
  const a = mk(); const b = mk();
  while (!a.done) a.step(1, { stopOnExit: false });
  b.reveal();
  assert.equal(b.trades.length, a.trades.length);
  near(b.cash, a.cash, 1e-9);
  assert.equal(b.eq.length, a.eq.length);
  for (let k = 0; k < a.eq.length; k++) near(b.eq[k], a.eq[k], 1e-9);
});

test('還在虧損時按保本會提醒，不會送出', () => {
  const s = session([[100, 101, 99, 100], [100, 101, 95, 96], ...flat(96, 3)]);
  s.place({ dir: 'long', margin: 100, lev: 1 });
  s.step(2);
  assert.throws(() => s.breakeven(), /還沒有浮盈/);
  assert.equal(s.status().open.queued.length, 0);
});
