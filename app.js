(function(){
"use strict";

/* ============================== CONFIG ============================== */
const DEFAULTS = {
  capitalPerTrade: 200, tradePool: 5, targetPct: 2.0, stopPct: 0.9, trailPct: 1.2,
  maxHoldSec: 180, maxTradesDay: 1000, maxDailyLossUsd: 25, pollSec: 10,
  minVolumeUsd: 300000, trackPool: 12, usdInrRate: 95.2
};
let CFG = Object.assign({}, DEFAULTS);

const SYMBOL_BLACKLIST = new Set(["ISEKUSDT", "SKYAIUSDT"]);
const BLACKLIST = new Set(["USDCUSDT","BUSDUSDT","TUSDUSDT","USDTUSDT","DAIUSDT","FRAXUSDT","LUSDUSDT","USDDUSDT","FDUSDUSDT","EURUSDT","WBTCUSDT","STETHUSDT","WETHUSDT","WEETHUSDT", ...SYMBOL_BLACKLIST]);

// Puter serverless proxy: public market data + signed balance/order (keys baked in server-side).
const MEXC = "https://mexc-proxy.puter.work";

const STORAGE_KEY = "scalper247_final_v1";

/* ============================== STATE ============================== */
const S = {
  connected: false, running: false, liveMode: false,
  scanned: [], tracked: new Map(), selected: null,
  trades: [], sessionPnl: 0, sessionGrossLoss: 0,
  tradesToday: 0, wins: 0, riskHalted: false,
  lastScanTs: 0, totalFees: 0,
  sessionDay: new Date().toDateString(),
  aiConnected: true,
  aiLastDecision: null,
  aiLastReason: "",
  aiStopPct: 0.012,
  aiTargetPct: 0.025,
  aiMaxHoldSec: 150,
  aiTotalDecisions: 0,
  currentProvider: "Puter Gemini",
  startTime: Date.now(),
  errorCount: 0,
  totalApiCalls: 0,
  aiWins: 0,
  aiLosses: 0
};

/* ============================== PERSISTENCE ============================== */
let saveScheduled = false;
function scheduleSave(){ if(saveScheduled) return; saveScheduled = true; setTimeout(()=>{ saveScheduled=false; saveState(); }, 400); }
function saveState(){
  try{
    const positions = [];
    for(const [sym, rec] of S.tracked.entries()){
      if(rec.position) positions.push({symbol:sym, chgPct:rec.chgPct, score:rec.score, tradable:rec.tradable, lastPrice:rec.lastPrice, position:rec.position});
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      cfg:CFG, liveMode:S.liveMode, running:S.running, selected:S.selected,
      trades:S.trades.slice(0,200), sessionPnl:S.sessionPnl, sessionGrossLoss:S.sessionGrossLoss,
      tradesToday:S.tradesToday, wins:S.wins, aiWins:S.aiWins, aiLosses:S.aiLosses,
      aiTotalDecisions:S.aiTotalDecisions, totalFees:S.totalFees, riskHalted:S.riskHalted,
      sessionDay:S.sessionDay, uptimeSeconds:uptimeSeconds, positions, savedAt:Date.now()
    }));
  }catch(e){}
}
function loadState(){ try{ const raw = localStorage.getItem(STORAGE_KEY); return raw? JSON.parse(raw): null; }catch(e){ return null; } }

/* ============================== HELPERS ============================== */
function avg(a){ return a.length? a.reduce((x,y)=>x+y,0)/a.length : 0; }
function stdev(a){ if(!a.length) return 0; const m=avg(a); return Math.sqrt(avg(a.map(x=>(x-m)*(x-m)))); }
function sma(arr,p){ if(arr.length<p) return arr[arr.length-1]||0; return avg(arr.slice(-p)); }
function emaArr(arr,span){ if(!arr.length) return 0; const a=2/(span+1); let v=arr[0]; for(let i=1;i<arr.length;i++) v=a*arr[i]+(1-a)*v; return v; }
function rsiCalc(closes,p){
  if(closes.length<p+1) return 50;
  const slice=closes.slice(-(p+1)); let g=0,l=0;
  for(let i=1;i<slice.length;i++){ const d=slice[i]-slice[i-1]; if(d>0) g+=d; else l+=-d; }
  g/=p; l/=p;
  if(l<1e-10) return 100;
  return 100-100/(1+g/l);
}
function ret(closes,p){ const n=closes.length; return n>p ? (closes[n-1]-closes[n-1-p])/(closes[n-1-p]+1e-12) : 0; }

function computeIndicators(t){
  const c=t.closes, v=t.volumes;
  if(!c || c.length<21) return null;
  const last=c[c.length-1];
  const s5=sma(c,5), s10=sma(c,10), s20=sma(c,20);
  const e9=emaArr(c.slice(-30),9), e21=emaArr(c.slice(-40),21);
  const emaCross = e9/(e21+1e-12) - 1;
  const bstd = stdev(c.slice(-20));
  const bu = s20+2*bstd, bl = s20-2*bstd;
  const bbPct = (last-bl)/((bu-bl)+1e-12);
  const rsi14 = rsiCalc(c,14), rsi6 = rsiCalc(c,6);
  const e12 = emaArr(c.slice(-35),12), e26 = emaArr(c.slice(-45),26);
  const macd = e12-e26;
  const e12p = emaArr(c.slice(0,-1).slice(-35),12), e26p = emaArr(c.slice(0,-1).slice(-45),26);
  const macdPrev = e12p-e26p;
  const vm5 = avg(v.slice(-5))+1e-12;
  const volR5 = (v[v.length-1]||0)/vm5;
  const sma5prev = c.length>6 ? sma(c.slice(0,-1),5) : s5;
  const trend5 = (s5-sma5prev)/(s5+1e-12);
  const mom5 = ret(c,5);
  return {last, s5, s10, rsi14, rsi6, macd, macdPrev, emaCross, bbPct, trend5, mom5, volR5};
}

/* ============================== PUTER GEMINI ============================== */
async function callPuterGemini(prompt) {
  try {
    const startTime = Date.now();
    const response = await puter.ai.chat(prompt, { model: 'google/gemini-2.5-flash', temperature: 0.2 });
    S.totalApiCalls++;
    S.currentProvider = "Puter Gemini";
    document.getElementById('healthProvider').textContent = "Puter Gemini";
    document.getElementById('healthPing').textContent = (Date.now() - startTime) + 'ms';

    let content = '';
    if (typeof response === 'string') content = response;
    else content = (response && response.message && response.message.content) || (response && response.text) || String(response || '');
    if (Array.isArray(content)) content = content.map(c => c.text || '').join(' ');

    const match = content.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        return {
          signal: parsed.signal === 'buy' ? 'buy' : 'hold',
          confidence: Math.min(100, Math.max(0, parseFloat(parsed.confidence) || 55)),
          reason: parsed.reason || 'Gemini signal',
          stopPct: parsed.stopPct || 0.012,
          targetPct: parsed.targetPct || 0.025,
          maxHoldSec: parsed.maxHoldSec || 150
        };
      } catch(e) {}
    }
    const lower = content.toLowerCase();
    if (lower.includes('buy') && !lower.includes('not buy')) {
      return { signal: 'buy', confidence: 55, reason: content.slice(0, 80), stopPct: 0.012, targetPct: 0.025, maxHoldSec: 150 };
    }
    return { signal: 'hold', confidence: 50, reason: content.slice(0, 80), stopPct: 0.012, targetPct: 0.025, maxHoldSec: 150 };
  } catch(e) {
    console.error('Puter Gemini error:', e);
    S.errorCount++;
    document.getElementById('healthErrors').textContent = S.errorCount;
    return null;
  }
}

async function aiAnalyze(symbol, ind, rec) {
  const prompt = `Symbol: ${symbol}
Price: $${ind.last.toFixed(6)}
RSI(14): ${ind.rsi14.toFixed(1)}
RSI(6): ${ind.rsi6.toFixed(1)}
MACD: ${ind.macd.toFixed(4)}
EMA Cross: ${ind.emaCross.toFixed(4)}
BB Position: ${(ind.bbPct * 100).toFixed(0)}%
Trend (5m): ${(ind.trend5 * 100).toFixed(2)}%
Momentum (5m): ${(ind.mom5 * 100).toFixed(2)}%
24h Change: ${(rec.chgPct || 0).toFixed(2)}%

Based on these technical indicators, should I BUY or HOLD? Return JSON only:
{"signal":"buy" or "hold", "confidence":0-100, "reason":"brief reason", "stopPct":0.01-0.025, "targetPct":0.015-0.05, "maxHoldSec":60-300}`;

  let result = await callPuterGemini(prompt);
  if (result) {
    S.aiConnected = true;
    S.aiLastDecision = result.signal;
    S.aiLastReason = result.reason;
    S.aiTotalDecisions++;
    S.aiStopPct = result.stopPct || 0.012;
    S.aiTargetPct = result.targetPct || 0.025;
    S.aiMaxHoldSec = result.maxHoldSec || 150;

    updateAIStatusUI('ok', '✅ Puter Gemini active');
    document.getElementById('aiModelStatus').textContent = '🧠 Using: Puter Gemini 2.5 Flash';

    document.getElementById('sigAIDecision').textContent = result.signal.toUpperCase();
    document.getElementById('sigAIDecision').className = 'val ' + (result.signal === 'buy' ? 'buy' : '');
    document.getElementById('sigAIConfidence').textContent = Math.round(result.confidence) + '%';
    document.getElementById('sigAIStop').textContent = (result.stopPct * 100).toFixed(1) + '%';
    document.getElementById('sigAITakeProfit').textContent = (result.targetPct * 100).toFixed(1) + '%';
    document.getElementById('sigAIHold').textContent = result.maxHoldSec + 's';
    document.getElementById('sigRSI').textContent = ind.rsi14.toFixed(1);

    const box = document.getElementById('aiDecisionBox');
    const text = document.getElementById('aiDecisionText');
    const reason = document.getElementById('aiDecisionReason');
    box.style.display = 'block';
    text.textContent = result.signal.toUpperCase();
    text.className = 'decision ' + (result.signal === 'buy' ? 'buy' : 'hold');
    reason.textContent = result.reason || '—';

    return result;
  }

  // Technical fallback
  S.aiConnected = false;
  updateAIStatusUI('err', '⚠️ Gemini error — using technical fallback');
  let score = 0;
  if(ind.rsi14 < 70) score++;
  if(ind.rsi14 > 30) score++;
  if(ind.macd > 0) score++;
  if(ind.emaCross > -0.002) score++;
  if(ind.bbPct < 0.88) score++;
  if(ind.trend5 > -0.0005) score++;
  return {
    signal: score >= 4 ? 'buy' : 'hold',
    confidence: 50 + score * 5,
    reason: 'Technical fallback (Gemini unavailable)',
    stopPct: 0.012, targetPct: 0.025, maxHoldSec: 150
  };
}

/* ============================== NETWORK ============================== */
async function fetchTicker24hr(){
  const r = await fetch(MEXC+"/api/v3/ticker/24hr");
  if(!r.ok) throw new Error("ticker "+r.status);
  return r.json();
}
async function fetchKlines(symbol, limit){
  const r = await fetch(`${MEXC}/api/v3/klines?symbol=${symbol}&interval=1m&limit=${limit||60}`);
  if(!r.ok) throw new Error("klines "+r.status);
  return r.json();
}
function parseKlines(raw){
  const opens=[],highs=[],lows=[],closes=[],volumes=[];
  for(const c of raw){ opens.push(+c[1]); highs.push(+c[2]); lows.push(+c[3]); closes.push(+c[4]); volumes.push(+c[5]); }
  return {opens,highs,lows,closes,volumes};
}
function markConn(ok){
  S.connected = ok;
  document.getElementById("connDot").className = "dot " + (ok?"live":"err");
  document.getElementById("connLabel").textContent = ok ? "MEXC connected" : "connection error";
}
function updateAIStatusUI(status, msg) {
  const el = document.getElementById('aiConnectionStatus');
  if (!el) return;
  el.className = 'ai-status-msg ' + (status === 'ok' ? 'ok' : status === 'gemini' ? 'gemini' : status === 'err' ? 'err' : 'warn');
  el.textContent = msg;
  const dot = document.getElementById('aiDot');
  const label = document.getElementById('aiLabel');
  if (status === 'ok' || status === 'gemini') { dot.className = 'dot gemini'; label.textContent = 'Gemini: active'; }
  else { dot.className = 'dot warn'; label.textContent = 'Gemini: fallback'; }
}

/* ============================== SCANNER ============================== */
function maxCandleRangePct(kl){
  let maxRange=0;
  for(const c of kl){ const h=+c[2], l=+c[3]; if(l>0) maxRange=Math.max(maxRange, (h-l)/l*100); }
  return maxRange;
}
async function scoreSymbol(sym, ticker){
  try{
    const kl = await fetchKlines(sym, 30);
    if(!Array.isArray(kl) || kl.length<5) return 0;
    if(maxCandleRangePct(kl) > 4) return 0;
    let volSum=0,n=0;
    for(const c of kl){ const h=+c[2], l=+c[3]; if(l>0){ volSum += (h-l)/l*100; n++; } }
    const rv = n? volSum/n : 0;
    if(rv < 0.1) return 0;
    const vol = +ticker.quoteVolume||0;
    const chg = +ticker.priceChangePercent||0;
    const mf = chg>5?1.6 : chg>2?1.3 : chg>0?1.0 : 0.75;
    const volScore = Math.min(vol/5000000,1)*100;
    return (rv*0.6 + volScore*0.25 + Math.min(rv*2,15)*0.15) * mf;
  }catch(e){ return 0; }
}
async function runScan(){
  const statusEl = document.getElementById("scanStatus");
  statusEl.textContent = "scanning…";
  try{
    const tickers = await fetchTicker24hr();
    if(!Array.isArray(tickers) || !tickers.length) throw new Error("empty ticker list");
    markConn(true);
    const candidates = tickers.filter(t=>{
      const sym = t.symbol||"";
      const qv = +t.quoteVolume||0, px = +t.lastPrice||0;
      return sym.endsWith("USDT") && !BLACKLIST.has(sym) && qv>=CFG.minVolumeUsd && px>0.0000001 && px<50;
    }).sort((a,b)=> (+b.quoteVolume) - (+a.quoteVolume)).slice(0, 40);

    const scored = [];
    for(const t of candidates){
      const sc = await scoreSymbol(t.symbol, t);
      scored.push({symbol:t.symbol, score:sc, chg:+t.priceChangePercent||0, price:+t.lastPrice||0});
      await new Promise(r=>setTimeout(r,40));
    }
    scored.sort((a,b)=>b.score-a.score);
    S.scanned = scored.filter(s=>s.score>0);
    S.lastScanTs = Date.now();

    const trackList = S.scanned.slice(0, CFG.trackPool);
    const tradableSet = new Set(trackList.slice(0, CFG.tradePool).map(s=>s.symbol));
    const trackSet = new Set(trackList.map(s=>s.symbol));

    for(const [sym, rec] of Array.from(S.tracked.entries())){
      if(!trackSet.has(sym) && !rec.position){
        S.tracked.delete(sym);
        if(S.selected === sym) S.selected = null;
      }
    }
    for(const s of trackList){
      if(!S.tracked.has(s.symbol)){
        S.tracked.set(s.symbol, {closes:[],highs:[],lows:[],opens:[],volumes:[],lastPrice:s.price,chgPct:s.chg,position:null,lastSignalTs:0,cooldownUntil:0,tradable:tradableSet.has(s.symbol),score:s.score,consecLosses:0,netPnl:0});
      }else{
        const rec = S.tracked.get(s.symbol);
        rec.tradable = tradableSet.has(s.symbol);
        rec.score = s.score;
        rec.chgPct = s.chg;
      }
    }
    if(!S.selected && trackList.length) S.selected = trackList[0].symbol;
    statusEl.textContent = "last scan " + new Date().toLocaleTimeString();
    renderPairList();
  }catch(e){
    markConn(false);
    statusEl.textContent = "scan failed — retrying";
  }
}

/* ============================== ENGINE ============================== */
let pollTimer = null, guardTimer = null, uptimeTimer = null;
const GUARD_INTERVAL_MS = 2000;
let tickInFlight = false;
let uptimeSeconds = 0;

async function guardTick(){
  if(!S.running) return;
  const open = Array.from(S.tracked.entries()).filter(([,rec]) => rec.position);
  if(!open.length) return;
  const results = await Promise.allSettled(open.map(([sym]) =>
    fetch(MEXC + "/api/v3/ticker/price?symbol=" + sym).then(r=>r.json())
  ));
  let touched = false;
  for(let i=0;i<open.length;i++){
    const [sym, rec] = open[i];
    const res = results[i];
    if(res.status !== "fulfilled" || !res.value || !res.value.price) continue;
    const price = parseFloat(res.value.price);
    if(!price || !rec.position) continue;
    rec.lastPrice = price;
    const ind = {last: price};
    const reason = checkExit(rec, ind);
    if(reason){ await closePosition(sym, rec, ind, reason); touched = true; }
  }
  if(touched) renderAll();
}

/* ============ EXIT LOGIC (as tested) ============ */
function checkExit(rec, ind){
  const pos = rec.position;
  if(!pos) return null;
  const price = ind.last;
  if(price > pos.highest) pos.highest = price;

  const profitPct = (price - pos.entry) / pos.entry;
  const profitInr = profitPct * pos.entry * pos.qty * CFG.usdInrRate;

  if(profitInr >= 10) {
    const trailPrice = pos.highest * (1 - 0.012);
    if(price <= trailPrice || profitInr >= 350) return "ZERO LOSS Profit Lock";
  }
  if(profitInr >= 50) return "Fast Scalp Profit";
  if(pos.aiConfidence && pos.aiConfidence >= 55 && pos.aiReason && pos.aiReason.toLowerCase().includes("oversold")) return null;
  return null;
}

async function openPosition(symbol, rec, ind){
  if(rec.opening || rec.position) return;
  rec.opening = true;
  try{ return await _openPositionInner(symbol, rec, ind); }
  finally{ rec.opening = false; }
}
async function fetchLivePrice(symbol){
  const r = await fetch(MEXC + "/api/v3/ticker/price?symbol=" + symbol);
  if(!r.ok) throw new Error("ticker/price " + r.status);
  const j = await r.json();
  return parseFloat(j.price);
}
async function _openPositionInner(symbol, rec, ind){
  const aiDecision = await aiAnalyze(symbol, ind, rec);
  if (aiDecision.signal !== 'buy' || aiDecision.confidence < 55) {
    document.getElementById('sigAIDecision').textContent = aiDecision.signal === 'buy' ? 'REJECTED' : 'HOLD';
    return;
  }
  if(S.liveMode){
    try{
      const {price, qty} = await placeLiveOrder(symbol, "BUY", {quoteOrderQty: CFG.capitalPerTrade});
      if(!price || !qty){ logTrade(symbol, "ERROR", ind.last, null, "Live BUY failed"); return; }
      rec.position = { entry:price, highest:price, qty, entryTime:Date.now(), symbol, live:true, aiConfidence: aiDecision.confidence, aiReason: aiDecision.reason };
    }catch(e){
      logTrade(symbol, "ERROR", ind.last, null, "Live BUY failed: " + e.message);
      rec.cooldownUntil = Date.now() + 5000;
      return;
    }
  }else{
    let base = ind.last;
    try{ base = await fetchLivePrice(symbol) || ind.last; }catch(e){}
    const price = base * 1.0002;
    const qty = CFG.capitalPerTrade / price;
    rec.position = { entry:price, highest:price, qty, entryTime:Date.now(), symbol, live:false, aiConfidence: aiDecision.confidence, aiReason: aiDecision.reason };
  }
  rec.lastSignalTs = Date.now();
  rec.cooldownUntil = Date.now() + 2000;
  S.tradesToday++;
  logTrade(symbol, "BUY", rec.position.entry, null, aiDecision.reason + ` (${Math.round(aiDecision.confidence)}%)`);
  renderAll();
}

async function closePosition(symbol, rec, ind, reason){
  if(rec.closing) return;
  rec.closing = true;
  try{ return await _closePositionInner(symbol, rec, ind, reason); }
  finally{ rec.closing = false; }
}
async function _closePositionInner(symbol, rec, ind, reason){
  const pos = rec.position;
  let exitPrice;
  const urgent = (reason.includes("Stop") || reason.includes("Loss"));

  if(S.liveMode && pos.live){
    try{
      const {price, qty} = await placeLiveOrder(symbol, "SELL", {quantity: pos.qty, forceTaker: urgent});
      if(!price || !qty){ logTrade(symbol, "ERROR", ind.last, null, "Live SELL failed"); rec.cooldownUntil = Date.now() + 5000; return; }
      exitPrice = price;
    }catch(e){
      logTrade(symbol, "ERROR", ind.last, null, "Live SELL failed: " + e.message);
      rec.cooldownUntil = Date.now() + 5000;
      return;
    }
  }else{
    exitPrice = ind.last;
  }

  const gross = (exitPrice - pos.entry) * pos.qty;
  const fees = Math.abs(gross) * 0.0005;
  const net = gross - fees;
  S.sessionPnl += net;
  if(net < 0) S.sessionGrossLoss += Math.abs(net);
  S.totalFees += fees;
  rec.netPnl = (rec.netPnl||0) + net;

  if(net>0){ S.wins++; S.aiWins++; rec.consecLosses = 0; }
  else { S.aiLosses++; rec.consecLosses = (rec.consecLosses||0) + 1; }

  rec.position = null;
  rec.cooldownUntil = Date.now() + 3000;
  logTrade(symbol, "SELL", exitPrice, net, reason + (pos.aiReason ? ` · ${pos.aiReason}` : ''));

  if(S.sessionGrossLoss >= CFG.maxDailyLossUsd || S.tradesToday >= CFG.maxTradesDay){
    S.riskHalted = true;
    document.getElementById("riskFlag").style.display = "block";
    document.getElementById("engineLabel").textContent = "Halted — daily limit";
  }
  renderAll();
}

function logTrade(symbol, side, price, pnl, reason){
  S.trades.unshift({ts:Date.now(), symbol, side, price, pnl, reason});
  if(S.trades.length>500) S.trades.length=500;
  renderLog(); renderStats(); scheduleSave();
}

async function tick(){
  if(!S.running || tickInFlight) return;
  tickInFlight = true;
  try{ await _tickInner(); }
  catch(e){ console.error('Tick error:', e); S.errorCount++; }
  finally{ tickInFlight = false; }
}
async function _tickInner(){
  if(Date.now() - S.lastScanTs > 300*1000) runScan();
  const symbols = Array.from(S.tracked.keys());
  const results = await Promise.allSettled(symbols.map(sym=>fetchKlines(sym,60).then(k=>[sym,k])));
  let anyOk=false;
  for(const r of results){
    if(r.status!=="fulfilled") continue;
    anyOk=true;
    const [sym, raw] = r.value;
    const rec = S.tracked.get(sym);
    if(!rec) continue;
    const parsed = parseKlines(raw);
    Object.assign(rec, parsed);
    rec.lastPrice = parsed.closes[parsed.closes.length-1];
    const ind = computeIndicators(rec);
    if(!ind) continue;
    rec.lastIndicators = ind;
    if(rec.position){
      const reason = checkExit(rec, ind);
      if(reason) await closePosition(sym, rec, ind, reason);
    } else {
      const openPositionCount = Array.from(S.tracked.values()).filter(r=>r.position).length;
      if(!S.riskHalted && rec.tradable && openPositionCount < CFG.tradePool && Date.now() > rec.cooldownUntil && S.tradesToday < CFG.maxTradesDay){
        if(Date.now() - rec.lastSignalTs > 15000) await openPosition(sym, rec, ind);
      }
    }
  }
  markConn(anyOk);
  renderAll();
  updateEngineLabel();
  updateHealthMonitor();
}

function updateHealthMonitor() {
  document.getElementById('healthApiCalls').textContent = S.totalApiCalls;
  document.getElementById('healthErrors').textContent = S.errorCount;
}
function updateEngineLabel(){
  if(!S.running) return;
  document.getElementById("engineLabel").textContent = S.aiConnected ? "🧠 Gemini active" : "⚠️ Fallback mode";
  document.getElementById("engineDot").className = "dot " + (S.aiConnected ? 'gemini' : 'warn');
}

function startEngine(){
  if(S.riskHalted){ S.riskHalted=false; document.getElementById("riskFlag").style.display="none"; }
  S.running = true;
  document.getElementById("btnStart").disabled = true;
  document.getElementById("btnStop").disabled = false;
  document.getElementById("engineDot").className = "dot gemini";
  document.getElementById("engineLabel").textContent = "Starting…";
  tick();
  pollTimer = setInterval(tick, Math.max(5,CFG.pollSec)*1000);
  guardTimer = setInterval(guardTick, GUARD_INTERVAL_MS);
  uptimeTimer = setInterval(() => {
    uptimeSeconds++;
    const hrs = String(Math.floor(uptimeSeconds / 3600)).padStart(2,'0');
    const mins = String(Math.floor((uptimeSeconds % 3600) / 60)).padStart(2,'0');
    const secs = String(uptimeSeconds % 60).padStart(2,'0');
    document.getElementById('uptimeDisplay').textContent = `${hrs}:${mins}:${secs}`;
    if(uptimeSeconds % 5 === 0) scheduleSave();
  }, 1000);
  scheduleSave();
}
function stopEngine(){
  S.running = false;
  if(pollTimer) clearInterval(pollTimer);
  if(guardTimer) clearInterval(guardTimer);
  if(uptimeTimer) clearInterval(uptimeTimer);
  document.getElementById("btnStart").disabled = false;
  document.getElementById("btnStop").disabled = true;
  document.getElementById("engineDot").className = "dot";
  document.getElementById("engineLabel").textContent = S.riskHalted ? "Halted" : "Engine idle";
  scheduleSave();
}
function resetSession(){
  stopEngine();
  S.trades=[]; S.sessionPnl=0; S.sessionGrossLoss=0; S.tradesToday=0; S.wins=0; S.riskHalted=false; S.totalFees=0;
  S.aiWins=0; S.aiLosses=0; S.aiTotalDecisions=0;
  S.sessionDay=new Date().toDateString();
  uptimeSeconds=0; document.getElementById('uptimeDisplay').textContent='00:00:00';
  for(const rec of S.tracked.values()){ rec.position=null; rec.consecLosses=0; rec.netPnl=0; }
  document.getElementById("riskFlag").style.display="none";
  try{ localStorage.removeItem(STORAGE_KEY); }catch(e){}
  renderAll();
}

/* ============================== RENDER ============================== */
function fmtInr(usdAmount){ const inr = (usdAmount||0) * (CFG.usdInrRate||95.2); return (inr<0?"-₹":"₹") + Math.abs(inr).toFixed(2); }
function fmtPct(n){ return (n>=0?"+":"") + n.toFixed(2) + "%"; }

function renderPairList(){
  const el = document.getElementById("pairList");
  const list = Array.from(S.tracked.entries());
  document.getElementById("scanCount").textContent = list.length + " tracked";
  if(!list.length){ el.innerHTML = '<div class="empty-hint">No pairs tracked yet.</div>'; return; }
  const maxScore = Math.max(...list.map(([,r])=>r.score||1),1);
  el.innerHTML = list.map(([sym,rec])=>{
    const pct = Math.max(4,((rec.score||0)/maxScore)*100);
    return `<div class="pair-row ${sym===S.selected?'selected':''}" data-sym="${sym}">
      <span class="trading-flag ${rec.tradable?'on':''}"></span>
      <span class="sym mono">${sym.replace('USDT','')}</span>
      <span class="score-bar"><i style="width:${pct}%"></i></span>
      <span class="chg mono ${rec.chgPct>=0?'up':'down'}">${fmtPct(rec.chgPct||0)}</span>
    </div>`;
  }).join("");
  el.querySelectorAll(".pair-row").forEach(row=>{
    row.addEventListener("click",()=>{ S.selected = row.dataset.sym; renderPairList(); renderChart(); });
  });
}

function renderChart(){
  const sym = S.selected;
  const canvas = document.getElementById("priceChart");
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio||1;
  const w = canvas.clientWidth, h = canvas.clientHeight||180;
  canvas.width = w*dpr; canvas.height = h*dpr;
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,w,h);

  document.getElementById("chartSymName").textContent = sym ? sym.replace("USDT","/USDT") : "—";
  if(!sym || !S.tracked.has(sym)){ document.getElementById("chartPrice").textContent="$0.00"; return; }
  const rec = S.tracked.get(sym);
  const closes = rec.closes;
  if(!closes || closes.length<2){
    document.getElementById("chartPrice").textContent = rec.lastPrice ? "$"+rec.lastPrice.toFixed(6) : "$0.00";
    return;
  }
  const last = closes[closes.length-1];
  const first = closes[0];
  const chg = (last-first)/first*100;
  document.getElementById("chartPrice").textContent = "$"+(last<1?last.toFixed(6):last.toFixed(2));
  const chgEl = document.getElementById("chartChg");
  chgEl.textContent = fmtPct(chg);
  chgEl.className = "chg mono " + (chg>=0?"up":"down");

  const min = Math.min(...closes), max = Math.max(...closes);
  const pad = (max-min)*0.1 || max*0.001 || 1;
  const lo = min-pad, hi = max+pad;
  const stepX = w/(closes.length-1);
  const up = chg>=0;
  ctx.strokeStyle = up ? "#35D68C" : "#FF5C6C";
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  closes.forEach((c,i)=>{
    const x = i*stepX;
    const y = h - ((c-lo)/(hi-lo))*h;
    if(i===0) ctx.moveTo(x,y); else ctx.lineTo(x,y);
  });
  ctx.stroke();
  const grad = ctx.createLinearGradient(0,0,0,h);
  grad.addColorStop(0, up? "rgba(53,214,140,0.18)":"rgba(255,92,108,0.18)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.lineTo(w,h); ctx.lineTo(0,h); ctx.closePath();
  ctx.fillStyle = grad; ctx.fill();

  if(rec.position){
    const y = h - ((rec.position.entry-lo)/(hi-lo))*h;
    ctx.strokeStyle = "#E8A33D"; ctx.setLineDash([4,4]); ctx.lineWidth=1;
    ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(w,y); ctx.stroke(); ctx.setLineDash([]);
  }
}

function renderPositions(){
  const rows = [];
  for(const [sym,rec] of S.tracked.entries()){
    if(!rec.position) continue;
    const pos = rec.position;
    const now = rec.lastPrice || pos.entry;
    const pnl = (now-pos.entry)*pos.qty;
    const held = Math.round((Date.now()-pos.entryTime)/1000);
    const sellBtn = `<button type="button" class="sell-btn" data-manual-sell="${sym}">Sell</button>`;
    rows.push(`<tr><td class="mono">${sym.replace("USDT","")}${pos.live?' 🔴':''}</td><td class="mono">${pos.entry<1?pos.entry.toFixed(6):pos.entry.toFixed(2)}</td><td class="mono">${now<1?now.toFixed(6):now.toFixed(2)}</td><td class="mono">${pos.qty.toFixed(4)}</td><td class="mono" style="color:${pnl>=0?'var(--buy)':'var(--sell)'}">${fmtInr(pnl)}</td><td class="mono">${held}s</td><td>${sellBtn}</td></tr>`);
  }
  document.getElementById("posCount").textContent = rows.length + " open";
  document.getElementById("positionsBody").innerHTML = rows.length ? rows.join("") : '<tr><td colspan="7" style="color:var(--text-faint);padding:16px 8px;">No open positions</td></tr>';
  document.querySelectorAll('[data-manual-sell]').forEach(btn=>{
    btn.addEventListener('click', ()=> manualClosePosition(btn.dataset.manualSell));
  });
}

function renderLog(){
  const rows = S.trades.slice(0,60).map(t=>{
    const time = new Date(t.ts).toLocaleTimeString();
    const pxTxt = t.price<1 ? t.price.toFixed(6) : t.price.toFixed(2);
    const pnlTxt = t.pnl==null ? "—" : `<span style="color:${t.pnl>=0?'var(--buy)':'var(--sell)'}">${fmtInr(t.pnl)}</span>`;
    const reasonShort = (t.reason||'').slice(0,40);
    return `<tr><td class="mono" style="color:var(--text-faint);">${time}</td><td class="mono">${t.symbol.replace("USDT","")}</td><td><span class="side-tag ${t.side==='BUY'?'buy':(t.side==='ERROR'?'error':'sell')}">${t.side}</span></td><td class="mono">${pxTxt}</td><td class="mono">${pnlTxt}</td><td style="font-size:10px;color:var(--text-dim);max-width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${reasonShort}</td></tr>`;
  }).join("");
  document.getElementById("logBody").innerHTML = rows || '<tr><td colspan="6" style="color:var(--text-faint);padding:16px 8px;">No trades yet</td></tr>';
}

function renderStats(){
  const pnlEl = document.getElementById("statPnl");
  pnlEl.textContent = fmtInr(S.sessionPnl);
  pnlEl.className = "val " + (S.sessionPnl>=0?"pos":"neg");
  const closedTrades = S.trades.filter(t=>t.pnl!=null).length;
  const winRate = closedTrades ? (S.wins/closedTrades*100) : 0;
  document.getElementById("statWinRate").textContent = winRate.toFixed(0)+"%";
  document.getElementById("statTrades").textContent = S.tradesToday+" / "+CFG.maxTradesDay;
  document.getElementById("statFees").textContent = fmtInr(S.totalFees||0);
  const aiAcc = S.aiWins + S.aiLosses > 0 ? (S.aiWins/(S.aiWins+S.aiLosses)*100) : null;
  document.getElementById("statAIAccuracy").textContent = aiAcc !== null ? aiAcc.toFixed(0)+"%" : "—";
}

function renderAll(){
  try{
    renderPairList();
    renderChart();
    renderPositions();
    renderLog();
    renderStats();
    updateHealthMonitor();
  }catch(e){ console.warn('renderAll error:', e); }
}

/* ============================== BALANCE ============================== */
async function refreshBalance(){
  const statusEl = document.getElementById("balanceStatus");
  const listEl = document.getElementById("balanceList");
  statusEl.textContent = "Checking…";
  try{
    const r = await fetch(MEXC + "/account/balance");
    const data = await r.json();
    if(!r.ok || data.error){
      statusEl.innerHTML = `❌ Couldn't fetch: ${data.error || r.statusText}`;
      listEl.innerHTML = "";
      return;
    }
    const rate = CFG.usdInrRate || 95.2;
    if(!data.balances || !data.balances.length){
      statusEl.textContent = "✓ Connected — no non-zero balances found";
      listEl.innerHTML = "";
      return;
    }
    statusEl.textContent = `✓ Connected · trading ${data.canTrade ? "enabled" : "disabled"}`;
    listEl.innerHTML = data.balances.map(b=>{
      const free = parseFloat(b.free)||0, locked = parseFloat(b.locked)||0;
      const total = free + locked;
      const inrNote = b.asset==="USDT" ? ` <span style="color:var(--text-faint);font-size:11px;">(≈₹${(total*rate).toFixed(2)})</span>` : "";
      return `<div class="balance-row"><span class="asset">${b.asset}</span><span class="amount">${total<1?total.toFixed(6):total.toFixed(2)}${inrNote}${locked>0?` <span style="color:var(--text-faint);font-size:11px;">(${locked.toFixed(4)} locked)</span>`:""}</span></div>`;
    }).join("");
  }catch(e){
    statusEl.textContent = "❌ Balance request failed: " + e.message;
    listEl.innerHTML = "";
  }
}

/* ============================== LIVE ORDER ============================== */
async function placeLiveOrder(symbol, side, {quoteOrderQty, quantity, forceTaker} = {}){
  const r = await fetch(MEXC + "/account/order", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({symbol, side, quoteOrderQty, quantity, forceTaker: !!forceTaker})
  });
  const data = await r.json();
  if(!r.ok || data.error){
    throw new Error((data.error || "order failed") + (data.detail ? ": " + String(JSON.stringify(data.detail)).slice(0,200) : ""));
  }
  const executedQty = parseFloat(data.executedQty || quantity || 0);
  const cumQuote = parseFloat(data.cummulativeQuoteQty || 0);
  const avgPrice = executedQty>0 && cumQuote>0 ? cumQuote/executedQty : null;
  return {price: avgPrice, qty: executedQty, raw: data};
}

/* ============================== UI WIRING ============================== */
function updateClock(){ document.getElementById("clock").textContent = new Date().toLocaleTimeString(); }
setInterval(updateClock,1000); updateClock();

document.getElementById("btnRescan").addEventListener("click", runScan);

document.getElementById("btnAddPair").addEventListener("click", addPairFromInput);
document.getElementById("customSymbol").addEventListener("keydown", e=>{ if(e.key==="Enter") addPairFromInput(); });
function addPairFromInput(){
  const input = document.getElementById("customSymbol");
  let sym = input.value.trim().toUpperCase();
  if(!sym) return;
  if(!sym.endsWith("USDT")) sym += "USDT";
  if(!S.tracked.has(sym)){
    S.tracked.set(sym, {closes:[],highs:[],lows:[],opens:[],volumes:[],lastPrice:0,chgPct:0,position:null,lastSignalTs:0,cooldownUntil:0,tradable:true,score:0,consecLosses:0,netPnl:0});
  }
  S.selected = sym;
  input.value = "";
  renderPairList(); renderChart();
}

document.getElementById("btnStart").addEventListener("click", startEngine);
document.getElementById("btnStop").addEventListener("click", stopEngine);
document.getElementById("btnReset").addEventListener("click", ()=>{ if(confirm("Reset session?")) resetSession(); });

document.getElementById("btnResume").addEventListener("click", ()=>{
  if(!confirm("Clear loss cap and resume?")) return;
  S.riskHalted = false; S.sessionGrossLoss = 0;
  document.getElementById("riskFlag").style.display = "none";
  renderAll();
});

document.getElementById("btnSaveCfg").addEventListener("click", ()=>{
  CFG.capitalPerTrade = +document.getElementById("cfgCapital").value || DEFAULTS.capitalPerTrade;
  CFG.tradePool = +document.getElementById("cfgTradePool").value || DEFAULTS.tradePool;
  const list = Array.from(S.tracked.entries()).sort((a,b)=>(b[1].score||0)-(a[1].score||0));
  list.forEach(([sym,rec],i)=>{ rec.tradable = i<CFG.tradePool; });
  renderPairList(); renderStats(); scheduleSave();
  if(S.running){ clearInterval(pollTimer); pollTimer = setInterval(tick, Math.max(5,CFG.pollSec)*1000); }
});

document.getElementById("btnExport").addEventListener("click", ()=>{
  const rows = [["time","symbol","side","price","pnl","reason"]];
  S.trades.forEach(t=> rows.push([new Date(t.ts).toISOString(), t.symbol, t.side, t.price, t.pnl==null?"":t.pnl, '"'+(t.reason||"").replace(/"/g,"'")+'"']));
  const csv = rows.map(r=>r.join(",")).join("\n");
  const blob = new Blob([csv],{type:"text/csv"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "ai-scalper-trades.csv";
  a.click();
  URL.revokeObjectURL(a.href);
});

document.getElementById("btnRefreshBalance").addEventListener("click", refreshBalance);

document.getElementById("btnLive").addEventListener("click", ()=>{
  if(S.liveMode) return;
  document.getElementById("liveConfirmInput").value = "";
  document.getElementById("liveArmError").style.display = "none";
  document.getElementById("liveModal").classList.add("open");
});
document.getElementById("closeLiveModal").addEventListener("click", ()=> document.getElementById("liveModal").classList.remove("open"));
document.getElementById("liveModal").addEventListener("click",(e)=>{ if(e.target.id==="liveModal") document.getElementById("liveModal").classList.remove("open"); });
document.getElementById("confirmLiveArm").addEventListener("click", async ()=>{
  const val = document.getElementById("liveConfirmInput").value.trim();
  const errEl = document.getElementById("liveArmError");
  if(val !== "LIVE"){ errEl.textContent = "Type LIVE exactly (all caps) to confirm."; errEl.style.display = "block"; return; }
  errEl.style.display = "none";
  try{
    const r = await fetch(MEXC + "/account/balance");
    const data = await r.json();
    if(!r.ok || data.error){ errEl.textContent = "Balance check failed: " + (data.error||r.status); errEl.style.display = "block"; return; }
  }catch(e){ errEl.textContent = "Can't reach the trading proxy — " + e.message; errEl.style.display = "block"; return; }
  setLiveMode(true);
  document.getElementById("liveModal").classList.remove("open");
});
document.getElementById("btnDemo").addEventListener("click", ()=> setLiveMode(false));

function setLiveMode(on){
  S.liveMode = on;
  document.getElementById("btnLive").classList.toggle("live-armed", on);
  document.getElementById("btnLive").textContent = on ? "LIVE 🔴" : "LIVE 🔒";
  document.getElementById("btnDemo").classList.toggle("active", !on);
  const banner = document.querySelector(".banner");
  if(banner){
    banner.style.borderColor = on ? "rgba(255,92,108,.4)" : "";
    banner.innerHTML = on
      ? "🔴 <span><b>LIVE mode armed.</b> The engine places real MEXC orders — real money, no dry run.</span>"
      : "🧠 <b>Puter Gemini 2.5 Flash</b> · unlimited, free, no API key — every signal is AI-powered.";
  }
  scheduleSave();
}

function manualClosePosition(sym){
  const rec = S.tracked.get(sym);
  if(!rec || !rec.position || rec.closing) return;
  const btn = document.querySelector(`button[data-manual-sell="${sym}"]`);
  if(btn){ btn.disabled = true; btn.style.opacity = "0.5"; }
  const ind = {last: rec.lastPrice || rec.position.entry};
  closePosition(sym, rec, ind, "Manual close");
}

window.addEventListener("resize", ()=>{ if(S.selected) renderChart(); });
window.addEventListener("beforeunload", saveState);
document.addEventListener("visibilitychange", ()=>{ if(document.hidden) saveState(); });

/* ============================== RESTORE ============================== */
function restoreState(){
  const snap = loadState();
  if(!snap) return false;
  if(snap.cfg){
    CFG = Object.assign({}, DEFAULTS, snap.cfg);
    document.getElementById("cfgCapital").value = CFG.capitalPerTrade;
    document.getElementById("cfgTradePool").value = CFG.tradePool;
  }
  S.trades = snap.trades || [];
  S.sessionPnl = snap.sessionPnl || 0;
  S.sessionGrossLoss = snap.sessionGrossLoss || 0;
  S.tradesToday = snap.tradesToday || 0;
  S.wins = snap.wins || 0;
  S.aiWins = snap.aiWins || 0;
  S.aiLosses = snap.aiLosses || 0;
  S.aiTotalDecisions = snap.aiTotalDecisions || 0;
  S.totalFees = snap.totalFees || 0;
  S.riskHalted = !!snap.riskHalted;
  S.sessionDay = snap.sessionDay || new Date().toDateString();
  S.selected = snap.selected || null;
  uptimeSeconds = snap.uptimeSeconds || 0;

  if(snap.positions && snap.positions.length){
    for(const p of snap.positions){
      S.tracked.set(p.symbol, {closes:[],highs:[],lows:[],opens:[],volumes:[],lastPrice:p.lastPrice||(p.position&&p.position.entry)||0,chgPct:p.chgPct||0,score:p.score||0,tradable:p.tradable!==false,position:p.position,lastSignalTs:0,cooldownUntil:0,consecLosses:0,netPnl:0});
    }
  }
  if(snap.liveMode) setLiveMode(true);
  const hrs = String(Math.floor(uptimeSeconds/3600)).padStart(2,'0');
  const mins = String(Math.floor((uptimeSeconds%3600)/60)).padStart(2,'0');
  const secs = String(uptimeSeconds%60).padStart(2,'0');
  document.getElementById('uptimeDisplay').textContent = `${hrs}:${mins}:${secs}`;
  if(S.riskHalted) document.getElementById("riskFlag").style.display = "block";
  return !!snap.running;
}

/* ============================== INIT ============================== */
(async function init(){
  const wasRunning = restoreState();
  renderLog(); renderStats();
  updateAIStatusUI('ok', '✅ Puter Gemini ready (unlimited)');
  document.getElementById('aiModelStatus').textContent = '🧠 Using: Puter Gemini 2.5 Flash';
  S.aiConnected = true;
  document.getElementById('healthProvider').textContent = "Puter Gemini";

  refreshBalance().catch(()=>{});
  await runScan();
  renderAll();

  if(wasRunning){ startEngine(); console.log('Engine auto-resumed after refresh.'); }
  console.log('✅ SCALPER 24/7 ·', S.tracked.size, 'pairs ·', (S.liveMode?'LIVE':'DEMO'), 'mode');
})();

})();