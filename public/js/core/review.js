// 交易回顧：把「決策好不好」和「結果賺不賺」分開看。
// 決策只用「下單當下看得到」的資料評估（訊號那根收盤為止）；出場後的走勢屬於「事後」，只當參考並明確標示。
// 這些是常見的交易紀律檢查（經驗法則），不是唯一正解。
import * as I from './indicators.js';

const pct = (x, d = 1) => `${(x * 100).toFixed(d)}%`;

/** 只算一次的指標快取（全部是因果指標：第 i 根只用到 i 以前） */
function indicatorsOf(S, cache) {
  if (cache.S === S) return cache.v;
  const sub = (a) => a.subarray(S.first, S.last + 1);
  const c = sub(S.c); const h = sub(S.h); const l = sub(S.l);
  const v = { off: S.first, ema50: I.ema(c, 50), ema200: I.ema(c, 200), rsi: I.rsi(c, 14), atrPct: I.atrPercent(h, l, c, 14), er: I.efficiencyRatio(c, 20), hi20: I.donchian(h, l, 20) };
  cache.S = S; cache.v = v;
  return v;
}

/**
 * @param {object} t 已平倉的交易（含 order：{dir, margin, lev, sl, tp}）
 * @param {object} ctx {S, cursor（目前播放到哪一根，事後走勢只看到這裡）, cache}
 */
export function reviewTrade(t, { S, cursor, cache = {} }) {
  const iv = indicatorsOf(S, cache);
  const s = t.entryIdx - 1; // 下單當下看得到的最後一根
  const at = (arr) => arr[s - iv.off];
  const d = t.dir;
  const o = t.order || {};
  const checks = []; // 決策（過程）
  const notes = []; // 結果與事後
  const add = (list, level, text, weight = 1) => list.push({ level, text, weight });

  const atrPct = at(iv.atrPct) / 100;
  const close = S.c[s];
  const ema50 = at(iv.ema50);
  const ema200 = at(iv.ema200);
  const rsi = at(iv.rsi);
  const er = at(iv.er);
  const sl = (o.sl || 0) / 100;
  const tp = (o.tp || 0) / 100;
  const lev = t.lev || 1;
  const equity = t.equityBefore || 1;

  // 1) 停損
  if (!sl) add(checks, 'bad', '沒有設停損：行情一路反向時只能被動承受（或被強制平倉），單筆虧損沒有上限。', 2);
  else if (atrPct > 0 && sl < atrPct) add(checks, 'warn', `停損距離 ${pct(sl)} 小於當時的平均波動（ATR ≈ ${pct(atrPct, 2)}），很容易被正常的來回跳動掃掉。`);
  else add(checks, 'good', `有設停損（${pct(sl)}），${atrPct > 0 ? `約是當時平均波動的 ${(sl / atrPct).toFixed(1)} 倍，給了價格合理的空間。` : '控制了單筆虧損。'}`);

  // 2) 強平 vs 停損
  const liqDist = t.liqDist > 0 ? t.liqDist : 1 / lev;
  if (lev > 1 && (!sl || sl >= liqDist)) add(checks, 'bad', `${lev} 倍槓桿下，價格反向約 ${pct(liqDist)} 就會強制平倉${sl ? `，比你的停損 ${pct(sl)} 還近——停損形同虛設` : ''}。`, 2);

  // 3) 這筆最多虧多少（佔下單前資金）
  const risk = sl ? (t.notional * sl) / equity : t.margin / equity;
  if (risk > 0.05) add(checks, 'bad', `這筆若${sl ? '停損' : '被打到底'}會虧掉約 ${pct(risk)} 的資金，單筆風險太大（常見建議是 1%～2%）。`, 2);
  else if (risk > 0.02) add(checks, 'warn', `這筆若${sl ? '停損' : '被打到底'}約虧 ${pct(risk)} 的資金，偏高（常見建議 1%～2%）。`);
  else add(checks, 'good', `單筆風險約 ${pct(risk)} 的資金，在常見建議的範圍內。`);

  // 4) 報酬風險比
  if (sl && tp) {
    const rr = tp / sl;
    if (rr >= 1.5) add(checks, 'good', `停利／停損 = ${rr.toFixed(1)}，賺的時候賺得比賠的多（勝率只要高於約 ${pct(1 / (1 + rr), 0)} 就划算）。`);
    else if (rr < 1) add(checks, 'warn', `停利（${pct(tp)}）比停損（${pct(sl)}）還小，報酬風險比 ${rr.toFixed(2)}：勝率要超過 ${pct(1 / (1 + rr), 0)} 才不會賠，還要扣成本。`);
    else add(checks, 'info', `報酬風險比 ${rr.toFixed(1)}，普通。`, 0);
  } else if (sl && !tp) add(checks, 'info', '沒有設停利：讓獲利奔跑，但也可能把浮盈吐回去，可以考慮移動停損或分批出場。', 0);

  // 5) 順勢／逆勢
  if (Number.isFinite(ema50) && Number.isFinite(ema200)) {
    const upTrend = close > ema50 && ema50 > ema200;
    const downTrend = close < ema50 && ema50 < ema200;
    const ranging = er <= 0.12;
    if ((d > 0 && upTrend) || (d < 0 && downTrend)) add(checks, 'good', `順勢：下單時收盤價${d > 0 ? '在' : '在'} EMA50、EMA200 ${d > 0 ? '之上（多頭排列）' : '之下（空頭排列）'}。`);
    else if ((d > 0 && downTrend) || (d < 0 && upTrend)) {
      if (ranging) add(checks, 'info', `逆著均線方向${d > 0 ? '做多' : '做空'}，但當時屬於震盪行情（ER ${er.toFixed(2)}），短線來回操作還說得過去。`, 0);
      else add(checks, 'warn', `逆勢：下單時是${downTrend ? '空頭排列（價格 < EMA50 < EMA200）' : '多頭排列'}，你卻${d > 0 ? '做多' : '做空'}，等於在「接刀子」${d > 0 ? '' : '／逆勢放空'}。`);
    } else add(checks, 'info', '均線方向不明確（糾結）。', 0);
  }

  // 6) 追高殺低
  if (Number.isFinite(rsi)) {
    if (d > 0 && rsi >= 70) add(checks, 'warn', `下單時 RSI ${rsi.toFixed(0)}（超買區）還追多，容易買在短線高點。`);
    else if (d < 0 && rsi <= 30) add(checks, 'warn', `下單時 RSI ${rsi.toFixed(0)}（超賣區）還追空，容易空在短線低點。`);
    else if ((d > 0 && rsi <= 30) || (d < 0 && rsi >= 70)) add(checks, 'info', `在 RSI ${rsi.toFixed(0)} 的${d > 0 ? '超賣區抄底' : '超買區放空'}：屬於「賭反轉」，要搭配停損。`, 0);
  }

  // 7) 位置：買在近期高點／空在近期低點
  const hu = iv.hi20.upper[s - iv.off];
  const hl = iv.hi20.lower[s - iv.off];
  if (Number.isFinite(hu) && Number.isFinite(atrPct) && atrPct > 0) {
    if (d > 0 && (hu - close) / close < atrPct * 0.5) add(checks, 'info', '進場價接近最近 20 根的高點：突破就賺、假突破就容易被套。', 0);
    if (d < 0 && (close - hl) / close < atrPct * 0.5) add(checks, 'info', '進場價接近最近 20 根的低點：跌破就賺、假跌破就容易被軋。', 0);
  }

  // ---- 結果 ----
  const win = t.pnl > 0;
  const R = sl ? t.pnl / (t.notional * sl) : null;
  add(notes, win ? 'good' : 'bad', `結果：${win ? '獲利' : '虧損'} ${t.pnl.toFixed(2)}（對保證金 ${pct(t.pnl / t.margin)}${R !== null ? `，約 ${R >= 0 ? '+' : ''}${R.toFixed(1)}R` : ''}），出場原因：${{ tp: '停利', sl: '停損', liq: '強制平倉', time: '手動平倉', end: '資料結束', trail: '移動停損', be: '保本' }[t.reason] || t.reason}，持有 ${t.bars} 根。`);
  if (t.reason === 'liq') add(notes, 'bad', '被強制平倉：整筆保證金幾乎歸零。下次請降低槓桿，或把停損設在強平價之前。');
  if (!win && t.mfe >= Math.max(0.005, atrPct || 0)) add(notes, 'warn', `這筆曾經浮盈 ${pct(t.mfe)}，最後卻虧損出場：可以考慮停利、移動停損，或浮盈後把停損移到成本價。`);
  if (win && t.reason === 'tp' && t.mfe > tp * 2 && tp > 0) add(notes, 'info', `停利 ${pct(tp)} 後，這筆期間價格最多走到 ${pct(t.mfe)}——停利可能設得偏近（但這是事後才知道的）。`);
  const costs = t.fee + Math.max(0, -t.funding);
  if (Math.abs(t.gross) > 0 && costs > Math.abs(t.gross) * 0.5) add(notes, 'warn', `手續費與資金費（${costs.toFixed(2)}）佔了這筆價差損益的一半以上：短進短出時，成本是最大的敵人。`);

  // 事後：出場後（只看到目前播放到的地方）價格往哪走
  const end = Math.min(cursor, t.exitIdx + 20);
  if (end > t.exitIdx) {
    let best = 0;
    for (let j = t.exitIdx + 1; j <= end; j++) best = Math.max(best, d > 0 ? S.h[j] / t.exitPrice - 1 : 1 - S.l[j] / t.exitPrice);
    if (t.reason === 'sl' && best > Math.max(sl, 0.005)) add(notes, 'info', `（事後）停損後 ${end - t.exitIdx} 根內，價格又往你原本的方向走了 ${pct(best)}：停損可能偏近，也可能只是運氣——單一筆不要下定論。`);
  }

  // ---- 決策品質 × 結果 ----
  const score = checks.reduce((a, c) => a + (c.level === 'good' ? 1 : c.level === 'bad' ? -2 * (c.weight >= 2 ? 1 : 0.5) : c.level === 'warn' ? -1 : 0), 0);
  const quality = score >= 2 ? 'good' : score >= 0 ? 'ok' : 'poor';
  const quadrant = quality === 'poor'
    ? (win ? '這次賺錢比較像「運氣好」：決策本身有明顯問題（見下方），長期重複這樣做很容易出事。' : '決策有明顯問題，結果也虧損：先把下方標示的問題改掉。')
    : quality === 'good'
      ? (win ? '決策和結果都不錯：有計畫、有控管風險，照這樣做。' : '決策合理但結果虧損：這筆比較像正常的「運氣成本」，不代表做錯；好的決策也會有一定比例賠錢。')
      : (win ? '結果賺錢，決策普通：有幾點可以更好（見下方）。' : '結果虧損，決策普通：有幾點可以改善（見下方）。');
  return { quality, win, score, quadrant, checks, notes };
}

/** 整段模擬的總回顧：常見問題的次數與建議 */
export function reviewSession(trades, ctx) {
  if (!trades.length) return null;
  const rs = trades.map((t) => reviewTrade(t, ctx));
  const count = (pred) => rs.filter(pred).length;
  const has = (re) => rs.filter((r) => r.checks.concat(r.notes).some((c) => (c.level === 'bad' || c.level === 'warn') && re.test(c.text))).length;
  const n = rs.length;
  const issues = [
    { k: 'noSl', n: has(/沒有設停損/), text: '沒有設停損' },
    { k: 'tight', n: has(/容易被正常的來回跳動掃掉/), text: '停損比平均波動還近' },
    { k: 'liq', n: has(/強制平倉/), text: '槓桿太高（強平價比停損近或被強平）' },
    { k: 'risk', n: has(/單筆風險太大|偏高（常見建議/), text: '單筆風險超過資金 2%' },
    { k: 'counter', n: has(/逆勢/), text: '逆勢進場' },
    { k: 'chase', n: has(/追多|追空/), text: '在超買追多／超賣追空' },
    { k: 'giveback', n: has(/曾經浮盈/), text: '浮盈沒保住、最後虧損出場' },
    { k: 'cost', n: has(/成本是最大的敵人/), text: '成本吃掉大部分價差' },
  ].filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  return {
    n, wins: count((r) => r.win),
    goodDecisions: count((r) => r.quality === 'good'), poorDecisions: count((r) => r.quality === 'poor'),
    luckyWins: count((r) => r.win && r.quality === 'poor'), unluckyLosses: count((r) => !r.win && r.quality === 'good'),
    issues,
  };
}
