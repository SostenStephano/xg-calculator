// ============================================================
// BetPawa-style Fixtures View
// - 5-day window: -2d … +2d (grouped by day)
// - League pills for all leagues in /predictions
// - Click league → 3 gameweek tabs (Last / Current / Next)
// - Click match → full detail view (all markets)
// - Green shading strictly follows top-5 consensus
// - No false shading when probabilities are missing
// ============================================================

import { subscribePredictions, subscribeResults, subscribeClosingOdds } from "./data-store.js";
import { computeStats, fmtDate, fmtTime } from "./lib.js";

let allPredictions = [];
let allResults = [];
let oddsByFixture = {};
let activeLeague = null;
let activeTab = "current";
let activeFixtureId = null;

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function toDate(k) {
  if (!k) return new Date(0);
  if (typeof k.toDate === "function") return k.toDate();
  return new Date(k);
}
function isValidXg(p) {
  return p && Number.isFinite(p.xgHome) && Number.isFinite(p.xgAway)
    && p.xgHome > 0.15 && p.xgAway > 0.15
    && p.xgHome < 4.5 && p.xgAway < 4.5;
}

// Day-grouping relative to now: -2d / -1d / today / +1d / +2d
function dayBucketLabel(kickoffDate) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const d = new Date(kickoffDate); d.setHours(0, 0, 0, 0);
  const diff = Math.round((d - today) / (24 * 3600 * 1000));
  if (diff === 0) return "Today";
  if (diff === -1) return "Yesterday";
  if (diff === 1) return "Tomorrow";
  if (diff === -2) return "2 days ago";
  if (diff === 2) return "In 2 days";
  return null;
}

function bucketByGameweek(matches) {
  const now = Date.now();
  const sorted = [...matches].sort((a, b) => toDate(a.kickoff) - toDate(b.kickoff));
  if (sorted.length === 0) return { last: [], current: [], next: [] };
  const start = now - 3.5 * 24 * 3600 * 1000;
  const end = now + 3.5 * 24 * 3600 * 1000;
  const last = [], current = [], next = [];
  for (const m of sorted) {
    const t = toDate(m.kickoff).getTime();
    if (t < start) last.push(m);
    else if (t <= end) current.push(m);
    else next.push(m);
  }
  return { last: last.slice(-40), current, next };
}

export function initBetPawaView() {
  subscribePredictions(p => { allPredictions = p; renderBetPawaView(); });
  subscribeResults(r => { allResults = r; renderBetPawaView(); });
  subscribeClosingOdds(o => { oddsByFixture = o; renderBetPawaView(); });
}

function renderBetPawaView() {
  const c = document.getElementById("bpView");
  if (!c) return;
  if (activeFixtureId) { c.innerHTML = renderMatchDetailView(activeFixtureId); attachMatchDetailEvents(); return; }
  if (activeLeague) { c.innerHTML = renderLeagueView(activeLeague); attachLeagueViewEvents(); return; }
  c.innerHTML = renderHomeView();
  attachHomeViewEvents();
}

// ---------- Top-5 consensus helpers ----------
function getTop5Scores(stats) { return (stats.top5 || []).map(s => ({ k: s.k, h: s.h, p: s.p })); }
function allTop5(top5, pred) { return top5 && top5.length > 0 && top5.every(s => pred(s.k, s.h)); }
function outcomeOf(k, h) { return k > h ? "home" : k < h ? "away" : "draw"; }
function top1x2(top5) {
  if (!top5 || top5.length === 0) return { home: false, draw: false, away: false };
  const o = outcomeOf(top5[0].k, top5[0].h);
  return { home: o === "home", draw: o === "draw", away: o === "away" };
}
function topDoubleChance(top5) {
  if (!top5 || top5.length === 0) return { "1X": false, "X2": false, "12": false };
  const o = outcomeOf(top5[0].k, top5[0].h);
  return { "1X": o === "home" || o === "draw", "X2": o === "away" || o === "draw", "12": o === "home" || o === "away" };
}

const isBTTSYes = (k, h) => k > 0 && h > 0;
const isBTTSNo = (k, h) => k === 0 || h === 0;
const overLine = l => (k, h) => (k + h) > l;
const underLine = l => (k, h) => (k + h) < l;
const homeCleanSheet = (k, h) => h === 0;
const homeNoCleanSheet = (k, h) => h > 0;
const awayCleanSheet = (k, h) => k === 0;
const awayNoCleanSheet = (k, h) => k > 0;

const MULTISCORE_GROUPS = [
  { label: "1-0, 2-0 or 3-0", test: (k, h) => [[1,0],[2,0],[3,0]].some(([a,b]) => a===k && b===h) },
  { label: "0-1, 0-2 or 0-3", test: (k, h) => [[0,1],[0,2],[0,3]].some(([a,b]) => a===k && b===h) },
  { label: "2-1, 3-1 or 4-1", test: (k, h) => [[2,1],[3,1],[4,1]].some(([a,b]) => a===k && b===h) },
  { label: "1-2, 1-3 or 1-4", test: (k, h) => [[1,2],[1,3],[1,4]].some(([a,b]) => a===k && b===h) },
  { label: "1-1, 2-2 or 3-3", test: (k, h) => [[1,1],[2,2],[3,3]].some(([a,b]) => a===k && b===h) }
];

// ============================================================
// HOME VIEW — 5-day window grouped by day
// ============================================================
function renderHomeView() {
  const leagues = groupByLeague(allPredictions);
  const leagueList = Object.values(leagues).sort((a, b) => b.matches.length - a.matches.length);

  const leaguePillsHtml = leagueList.map(lg => `
    <button class="bp-league-pill" data-league="${escapeHtml(lg.name)}">
      <span class="bp-league-flag">⚽</span>
      <span class="bp-league-name">${escapeHtml(lg.name)}</span>
      <span class="bp-league-count">${lg.matches.length}</span>
    </button>
  `).join("");

  const windowed = allPredictions
    .filter(p => dayBucketLabel(toDate(p.kickoff)) != null)
    .sort((a, b) => toDate(a.kickoff) - toDate(b.kickoff));

  const buckets = { "2 days ago": [], "Yesterday": [], "Today": [], "Tomorrow": [], "In 2 days": [] };
  for (const p of windowed) {
    const lbl = dayBucketLabel(toDate(p.kickoff));
    if (lbl) buckets[lbl].push(p);
  }

  let matchesHtml = "";
  for (const label of ["2 days ago", "Yesterday", "Today", "Tomorrow", "In 2 days"]) {
    const list = buckets[label];
    if (list.length === 0) continue;
    matchesHtml += `
      <div class="bp-day-header">${label} · ${list.length} match${list.length === 1 ? "" : "es"}</div>
      ${list.map(p => renderMatchCard(p)).join("")}
    `;
  }
  if (!matchesHtml) matchesHtml = '<div class="empty-msg">No matches in the -2d to +2d window</div>';

  return `
    <div class="bp-header">
      <div class="bp-header-title">⚽ Football · 5-day window</div>
      <div class="bp-header-count">${allPredictions.length} ></div>
    </div>
    <div class="bp-league-scroll">${leaguePillsHtml}</div>
    <div class="bp-matches-list">${matchesHtml}</div>
  `;
}

function attachHomeViewEvents() {
  document.querySelectorAll(".bp-league-pill").forEach(btn => {
    btn.addEventListener("click", () => {
      activeLeague = btn.dataset.league;
      activeTab = "current";
      activeFixtureId = null;
      renderBetPawaView();
    });
  });
  document.querySelectorAll(".bp-match-card").forEach(card => {
    card.addEventListener("click", () => {
      if (card.dataset.fid) { activeFixtureId = card.dataset.fid; renderBetPawaView(); }
    });
  });
}

// ============================================================
// LEAGUE VIEW — 3 tabs
// ============================================================
function renderLeagueView(leagueName) {
  const leagueMatches = allPredictions.filter(p => p.leagueName === leagueName);
  const buckets = bucketByGameweek(leagueMatches);
  const tab = activeTab;
  let list = buckets[tab] || [];

  if (tab === "last") {
    const resForLeague = allResults.filter(r => r.leagueName === leagueName);
    list = resForLeague.map(r => ({ ...r, _isResult: true }));
  }

  const matchesHtml = list.length
    ? list.map(m => m._isResult ? renderGradedResultCard(m) : renderMatchCard(m)).join("")
    : '<div class="empty-msg">No matches in this gameweek</div>';

  return `
    <div class="bp-league-header">
      <button class="bp-back-btn" id="bpBackHome">← Back</button>
      <div class="bp-league-title">${escapeHtml(leagueName)}</div>
    </div>
    <div class="bp-tabs">
      <button class="bp-tab ${tab === "last" ? "active" : ""}" data-tab="last">Last Gameweek</button>
      <button class="bp-tab ${tab === "current" ? "active" : ""}" data-tab="current">Current Gameweek</button>
      <button class="bp-tab ${tab === "next" ? "active" : ""}" data-tab="next">Next Gameweek</button>
    </div>
    <div class="bp-matches-list">${matchesHtml}</div>
  `;
}

function attachLeagueViewEvents() {
  const back = document.getElementById("bpBackHome");
  if (back) back.addEventListener("click", () => { activeLeague = null; activeFixtureId = null; renderBetPawaView(); });
  document.querySelectorAll(".bp-tab").forEach(btn => {
    btn.addEventListener("click", () => { activeTab = btn.dataset.tab; renderBetPawaView(); });
  });
  document.querySelectorAll(".bp-match-card").forEach(card => {
    card.addEventListener("click", () => {
      if (card.dataset.fid) { activeFixtureId = card.dataset.fid; renderBetPawaView(); }
    });
  });
}

// ============================================================
// Graded result card
// ============================================================
function renderGradedResultCard(r) {
  const kickoff = toDate(r.kickoff);
  const day = kickoff.toLocaleDateString("en-GB", { weekday: "short" });
  const dateStr = `${kickoff.getDate()}/${kickoff.getMonth() + 1}`;
  const timeStr = fmtTime(kickoff);
  const finalH = r.homeGoals, finalA = r.awayGoals;
  const finalScore = `${finalH}-${finalA}`;
  const predScore = r.predictedScore || null;
  const predHomeProb = r.predictedHomeProb ?? null;
  const predDrawProb = r.predictedDrawProb ?? null;
  const predAwayProb = r.predictedAwayProb ?? null;
  const actualOutcome = finalH > finalA ? "home" : finalH < finalA ? "away" : "draw";
  let predictedOutcome = r.predictedOutcome || null;
  if (!predictedOutcome && predScore) {
    const [ph, pa] = predScore.split("-").map(Number);
    predictedOutcome = ph > pa ? "home" : ph < pa ? "away" : "draw";
  }
  const exactMatch = predScore && predScore === finalScore;
  const outcomeMatch = predictedOutcome && predictedOutcome === actualOutcome;

  let finalCls = "bp-final-score", predCls = "bp-pred-score", markHtml = "";
  if (exactMatch) { finalCls += " match-exact"; predCls += " match-exact"; markHtml = '<span class="bp-mark bp-mark-ok">✓</span>'; }
  else if (outcomeMatch) { finalCls += " match-outcome"; predCls += " match-outcome-neutral"; markHtml = '<span class="bp-mark bp-mark-ok">✓</span>'; }
  else if (predScore) { finalCls += " match-miss"; markHtml = '<span class="bp-mark bp-mark-miss">✗</span>'; }

  return `
    <div class="bp-match-card bp-result-card">
      <div class="bp-match-time">${timeStr} ${day} ${dateStr} · FT ${markHtml}</div>
      <div class="bp-match-teams">
        <div class="bp-match-team">${escapeHtml(r.homeTeam || "")}</div>
        <div class="${finalCls}">${finalH} – ${finalA}</div>
        <div class="bp-match-team">${escapeHtml(r.awayTeam || "")}</div>
      </div>
      <div class="bp-pred-line">
        <span class="bp-pred-label">Predicted:</span>
        ${predScore ? `<span class="${predCls}">${predScore}</span>` : '<span class="bp-pred-empty">—</span>'}
        ${predHomeProb != null ? `<span class="bp-pred-probs">H/D/A ${(predHomeProb * 100).toFixed(0)}/${(predDrawProb * 100).toFixed(0)}/${(predAwayProb * 100).toFixed(0)}</span>` : ""}
      </div>
    </div>
  `;
}

// ============================================================
// Upcoming match card — FIXED: no false green shading
// ============================================================
function renderMatchCard(p) {
  const kickoff = toDate(p.kickoff);
  const day = kickoff.toLocaleDateString("en-GB", { weekday: "short" });
  const dateStr = `${kickoff.getDate()}/${kickoff.getMonth() + 1}`;
  const timeStr = fmtTime(kickoff);
  const odds = oddsByFixture[p.id];
  const o = odds?.odds;

  const stats = isValidXg(p) ? computeStats(p.xgHome, p.xgAway) : null;
  const top5 = stats ? getTop5Scores(stats) : [];

  // ---- FIXED SHADING: only shade if there are real probabilities ----
  const hasProbs = (p.probHome || 0) + (p.probDraw || 0) + (p.probAway || 0) > 0;
  const shade = stats
    ? top1x2(top5)
    : (hasProbs ? {
        home: p.probHome >= p.probDraw && p.probHome >= p.probAway,
        draw: p.probDraw > p.probHome && p.probDraw >= p.probAway,
        away: p.probAway > p.probHome && p.probAway > p.probDraw
      } : { home: false, draw: false, away: false });

  const box = (label, value, on) => `
    <div class="bp-odd-btn ${on ? "fav" : ""}">
      <span class="bp-odd-label">${label}</span>
      <span class="bp-odd-val">${value}</span>
    </div>`;

  return `
    <div class="bp-match-card" data-fid="${p.id}">
      <div class="bp-match-time">${timeStr} ${day} ${dateStr}</div>
      <div class="bp-match-teams">
        <div class="bp-match-team">${escapeHtml(p.homeTeam)}</div>
        <div class="bp-match-team">${escapeHtml(p.awayTeam)}</div>
      </div>
      <div class="bp-odds-row">
        ${box("1", o ? o.home.toFixed(2) : "—", shade.home)}
        ${box("X", o ? o.draw.toFixed(2) : "—", shade.draw)}
        ${box("2", o ? o.away.toFixed(2) : "—", shade.away)}
      </div>
    </div>`;
}

// ============================================================
// MATCH DETAIL VIEW
// ============================================================
function renderMatchDetailView(fixtureId) {
  const p = allPredictions.find(x => x.id === fixtureId);
  if (!p) return '<div class="empty-msg">Match not found</div>';
  const kickoff = toDate(p.kickoff);
  const oddsDoc = oddsByFixture[p.id];
  const stats = isValidXg(p) ? computeStats(p.xgHome, p.xgAway) : null;
  const top5 = stats ? getTop5Scores(stats) : [];
  const shade1x2 = stats ? top1x2(top5) : { home: false, draw: false, away: false };
  const shadeDC = stats ? topDoubleChance(top5) : { "1X": false, "X2": false, "12": false };
  const pH = stats ? stats.pH : (p.probHome || 0);
  const pD = stats ? stats.pD : (p.probDraw || 0);
  const pA = stats ? stats.pA : (p.probAway || 0);
  const topScore = top5[0];
  const topScoreLabel = topScore ? `${topScore.k}-${topScore.h}` : "—";

  const winBarHtml = `
    <div class="bp-win-prob">
      <div class="bp-win-title">MODEL WIN PROBABILITY</div>
      <div class="bp-win-bar-row">
        <div class="bp-win-pct home">${(pH * 100).toFixed(0)}%</div>
        <div class="bp-win-pct draw">${(pD * 100).toFixed(0)}%<br><small>DRAW</small></div>
        <div class="bp-win-pct away">${(pA * 100).toFixed(0)}%</div>
      </div>
      <div class="bp-win-bar">
        <div class="bp-win-seg home" style="width:${pH * 100}%"></div>
        <div class="bp-win-seg draw" style="width:${pD * 100}%"></div>
        <div class="bp-win-seg away" style="width:${pA * 100}%"></div>
      </div>
      <div class="bp-model-pick-line">Most likely score: <b>${topScoreLabel}</b></div>
    </div>`;

  const show = v => (v != null && Number.isFinite(v)) ? v.toFixed(2) : "—";
  const probOdd = pr => (1 / Math.max(pr, 0.001)).toFixed(2);
  const o = oddsDoc?.odds;

  const odds1x2Html = `
    <div class="bp-section">
      <div class="bp-section-title">∧ 1X2 | Full Time <span class="bp-model-hint">green = #1 scoreline outcome</span></div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${shade1x2.home ? "fav" : ""}"><span class="bp-odd-label">1</span><span class="bp-odd-val">${o ? show(o.home) : probOdd(pH)}</span></div>
        <div class="bp-odd-btn ${shade1x2.draw ? "fav" : ""}"><span class="bp-odd-label">X</span><span class="bp-odd-val">${o ? show(o.draw) : probOdd(pD)}</span></div>
        <div class="bp-odd-btn ${shade1x2.away ? "fav" : ""}"><span class="bp-odd-label">2</span><span class="bp-odd-val">${o ? show(o.away) : probOdd(pA)}</span></div>
      </div>
    </div>`;

  const dc = oddsDoc?.doubleChance;
  const p1X = pH + pD, pX2 = pD + pA, p12 = pH + pA;
  const dcHtml = `
    <div class="bp-section">
      <div class="bp-section-title">∧ Double Chance | Full Time <span class="bp-model-hint">green = covers #1 score</span></div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${shadeDC["1X"] ? "fav" : ""}"><span class="bp-odd-label">1X</span><span class="bp-odd-val">${dc && dc["1X"] ? dc["1X"].toFixed(2) : probOdd(p1X)}</span></div>
        <div class="bp-odd-btn ${shadeDC["X2"] ? "fav" : ""}"><span class="bp-odd-label">X2</span><span class="bp-odd-val">${dc && dc["X2"] ? dc["X2"].toFixed(2) : probOdd(pX2)}</span></div>
        <div class="bp-odd-btn ${shadeDC["12"] ? "fav" : ""}"><span class="bp-odd-label">12</span><span class="bp-odd-val">${dc && dc["12"] ? dc["12"].toFixed(2) : probOdd(p12)}</span></div>
      </div>
    </div>`;

  let bttsHtml = "";
  if (stats) {
    const yesP = stats.pBTTS_yes, noP = 1 - yesP;
    const bttsYes = allTop5(top5, isBTTSYes);
    const bttsNo = allTop5(top5, isBTTSNo);
    const b = oddsDoc?.btts;
    bttsHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Both Teams To Score | Full Time <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${bttsYes ? "fav" : ""}"><span class="bp-odd-label">Yes</span><span class="bp-odd-val">${b && (b.Yes ?? b.yes) ? (b.Yes ?? b.yes).toFixed(2) : probOdd(yesP)}</span></div>
          <div class="bp-odd-btn ${bttsNo ? "fav" : ""}"><span class="bp-odd-label">No</span><span class="bp-odd-val">${b && (b.No ?? b.no) ? (b.No ?? b.no).toFixed(2) : probOdd(noP)}</span></div>
        </div>
      </div>`;
  }

  let ouHtml = "";
  if (stats) {
    const totals = oddsDoc?.totals || {};
    const pO05 = 1 - (stats.matrix[0]?.[0] || 0);
    const probFor = { 0.5: pO05, 1.5: stats.pO15, 2.5: stats.pO25, 3.5: stats.pO35, 4.5: stats.pO45 };
    const rows = [0.5, 1.5, 2.5, 3.5, 4.5].map(line => {
      const overP = probFor[line], underP = 1 - overP;
      const bookLine = totals[String(line)] || totals[line];
      const overOdd = bookLine?.over ? bookLine.over.toFixed(2) : probOdd(overP);
      const underOdd = bookLine?.under ? bookLine.under.toFixed(2) : probOdd(underP);
      const overOn = allTop5(top5, overLine(line));
      const underOn = allTop5(top5, underLine(line));
      return `
        <div class="bp-odd-btn ${overOn ? "fav" : ""}"><span class="bp-odd-label">Over ${line}</span><span class="bp-odd-val">${overOdd}</span></div>
        <div class="bp-odd-btn ${underOn ? "fav" : ""}"><span class="bp-odd-label">Under ${line}</span><span class="bp-odd-val">${underOdd}</span></div>`;
    }).join("");
    ouHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Over/Under | Full Time <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-ou-grid">${rows}</div>
      </div>`;
  }

  let cleanSheetHtml = "";
  if (stats) {
    let pHomeCS = 0, pAwayCS = 0;
    const mg = stats.maxGoals;
    for (let k = 0; k <= mg; k++) { pHomeCS += stats.matrix[k][0] || 0; pAwayCS += stats.matrix[0][k] || 0; }
    const pHomeCSNo = 1 - pHomeCS, pAwayCSNo = 1 - pAwayCS;
    const homeCSOn = allTop5(top5, homeCleanSheet);
    const homeCSNoOn = allTop5(top5, homeNoCleanSheet);
    const awayCSOn = allTop5(top5, awayCleanSheet);
    const awayCSNoOn = allTop5(top5, awayNoCleanSheet);
    cleanSheetHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.homeTeam)} <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${homeCSOn ? "fav" : ""}"><span class="bp-odd-label">Yes</span><span class="bp-odd-val">${probOdd(pHomeCS)}</span></div>
          <div class="bp-odd-btn ${homeCSNoOn ? "fav" : ""}"><span class="bp-odd-label">No</span><span class="bp-odd-val">${probOdd(pHomeCSNo)}</span></div>
        </div>
      </div>
      <div class="bp-section">
        <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.awayTeam)} <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${awayCSOn ? "fav" : ""}"><span class="bp-odd-label">Yes</span><span class="bp-odd-val">${probOdd(pAwayCS)}</span></div>
          <div class="bp-odd-btn ${awayCSNoOn ? "fav" : ""}"><span class="bp-odd-label">No</span><span class="bp-odd-val">${probOdd(pAwayCSNo)}</span></div>
        </div>
      </div>`;
  }

  let correctScoresHtml = "";
  if (stats) {
    const allScores = [];
    const mg = stats.maxGoals;
    for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) allScores.push({ k, h, p: stats.matrix[k][h] });
    allScores.sort((a, b) => b.p - a.p);
    const topList = allScores.slice(0, 5);
    const topKey = `${topList[0].k}-${topList[0].h}`;
    const extraScores = allScores.slice(5, 15);
    const csBook = oddsDoc?.correctScore || {};
    const cardFor = (s, cls) => {
      const key = `${s.k}-${s.h}`;
      const bookOdd = csBook[key] ?? csBook[`${s.h}-${s.k}`];
      const oddVal = bookOdd != null && Number.isFinite(bookOdd) ? bookOdd.toFixed(2) : (1 / Math.max(s.p, 0.001)).toFixed(2);
      return `<div class="bp-odd-btn ${cls}"><span class="bp-odd-label">${s.k}-${s.h}</span><span class="bp-odd-val">${oddVal}</span></div>`;
    };
    correctScoresHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Correct Score | Full Time <span class="bp-model-hint">green = top 5 · bright = #1</span></div>
        <div class="bp-score-grid">
          ${topList.map(s => cardFor(s, s.k + "-" + s.h === topKey ? "fav top-score" : "fav")).join("")}
          ${extraScores.map(s => cardFor(s, "")).join("")}
        </div>
      </div>`;
  }

  let multiscoresHtml = "";
  if (stats) {
    const groupProbs = MULTISCORE_GROUPS.map(g => {
      let p = 0;
      const mg = stats.maxGoals;
      for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) if (g.test(k, h)) p += stats.matrix[k][h];
      return { ...g, p };
    });
    multiscoresHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Multiscores | Full Time <span class="bp-model-hint">green = all top 5 inside group</span></div>
        <div class="bp-score-grid">
          ${groupProbs.map(g => {
            const inside = allTop5(top5, g.test);
            return `<div class="bp-odd-btn ${inside ? "fav" : ""}"><span class="bp-odd-label">${g.label}</span><span class="bp-odd-val">${probOdd(g.p)}</span></div>`;
          }).join("")}
        </div>
      </div>`;
  }

  return `
    <div class="bp-match-detail">
      <div class="bp-detail-top">
        <button class="bp-back-btn" id="bpDetailBack">← Back</button>
        <div class="bp-detail-kickoff">${fmtTime(kickoff)} ${fmtDate(kickoff)}</div>
      </div>
      <div class="bp-detail-teams">
        <div class="bp-detail-team home">${escapeHtml(p.homeTeam)}</div>
        <div class="bp-detail-team away">${escapeHtml(p.awayTeam)}</div>
        <div class="bp-detail-league">${escapeHtml(p.leagueName)}</div>
      </div>
      ${winBarHtml}
      ${odds1x2Html}
      ${dcHtml}
      ${bttsHtml}
      ${ouHtml}
      ${cleanSheetHtml}
      ${correctScoresHtml}
      ${multiscoresHtml}
    </div>`;
}

function attachMatchDetailEvents() {
  const back = document.getElementById("bpDetailBack");
  if (back) back.addEventListener("click", () => { activeFixtureId = null; renderBetPawaView(); });
}

function groupByLeague(predictions) {
  const groups = {};
  for (const p of predictions) {
    if (!p.leagueName) continue;
    if (!groups[p.leagueName]) groups[p.leagueName] = { name: p.leagueName, matches: [] };
    groups[p.leagueName].matches.push(p);
  }
  return groups;
}

function boot() { initBetPawaView(); }
if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
}