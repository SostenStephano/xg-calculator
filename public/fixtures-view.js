// ============================================================
// BetPawa-style Fixtures View
// - 1X2 shaded on #1 most likely scoreline outcome only
// - Double Chance shaded on options covering #1 scoreline
// - BTTS / O/U / Clean Sheet / Multiscores shaded when all top 5 agree
// - Last Gameweek shows Predicted Score vs Final Score with ✓ / ✗
// ============================================================

import { subscribePredictions, subscribeResults, subscribeClosingOdds } from "./data-store.js";
import { computeStats, fmtDate, fmtTime } from "./lib.js";

let allPredictions = [];
let allResults = [];
let oddsByFixture = {};
let activeLeague = null;
let activeTab = "next";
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

function bucketByGameweek(matches) {
  const now = Date.now();
  const sorted = [...matches].sort((a, b) => toDate(a.kickoff) - toDate(b.kickoff));
  if (sorted.length === 0) return { last: [], current: [], next: [] };

  const currentStart = now - 3.5 * 24 * 3600 * 1000;
  const currentEnd = now + 3.5 * 24 * 3600 * 1000;
  const last = [], current = [], next = [];

  for (const m of sorted) {
    const t = toDate(m.kickoff).getTime();
    if (t < currentStart) last.push(m);
    else if (t <= currentEnd) current.push(m);
    else next.push(m);
  }
  return { last: last.slice(-40), current, next };
}

export function initBetPawaView() {
  subscribePredictions(preds => { allPredictions = preds; renderBetPawaView(); });
  subscribeResults(res => { allResults = res; renderBetPawaView(); });
  subscribeClosingOdds(odds => { oddsByFixture = odds; renderBetPawaView(); });
}

function renderBetPawaView() {
  const container = document.getElementById("bpView");
  if (!container) return;

  if (activeFixtureId) {
    container.innerHTML = renderMatchDetailView(activeFixtureId);
    attachMatchDetailEvents();
    return;
  }
  if (activeLeague) {
    container.innerHTML = renderLeagueView(activeLeague);
    attachLeagueViewEvents();
    return;
  }
  container.innerHTML = renderHomeView();
  attachHomeViewEvents();
}

function getTop5Scores(stats) {
  return (stats.top5 || []).map(s => ({ k: s.k, h: s.h, p: s.p }));
}

function allTop5(top5, pred) {
  if (!top5 || top5.length === 0) return false;
  return top5.every(s => pred(s.k, s.h));
}

function outcomeOf(k, h) {
  if (k > h) return "home";
  if (k < h) return "away";
  return "draw";
}

function top1x2(top5) {
  if (!top5 || top5.length === 0) return { home: false, draw: false, away: false };
  const o = outcomeOf(top5[0].k, top5[0].h);
  return { home: o === "home", draw: o === "draw", away: o === "away" };
}

function topDoubleChance(top5) {
  if (!top5 || top5.length === 0) return { "1X": false, "X2": false, "12": false };
  const o = outcomeOf(top5[0].k, top5[0].h);
  return {
    "1X": o === "home" || o === "draw",
    "X2": o === "away" || o === "draw",
    "12": o === "home" || o === "away",
  };
}

const isBTTSYes = (k, h) => k > 0 && h > 0;
const isBTTSNo  = (k, h) => k === 0 || h === 0;
const overLine  = (line) => (k, h) => (k + h) > line;
const underLine = (line) => (k, h) => (k + h) < line;
const homeCleanSheet   = (k, h) => h === 0;
const homeNoCleanSheet = (k, h) => h > 0;
const awayCleanSheet   = (k, h) => k === 0;
const awayNoCleanSheet = (k, h) => k > 0;

const MULTISCORE_GROUPS = [
  { label: "1-0, 2-0 or 3-0", test: (k, h) => [[1,0],[2,0],[3,0]].some(([a,b]) => a===k && b===h) },
  { label: "0-1, 0-2 or 0-3", test: (k, h) => [[0,1],[0,2],[0,3]].some(([a,b]) => a===k && b===h) },
  { label: "2-1, 3-1 or 4-1", test: (k, h) => [[2,1],[3,1],[4,1]].some(([a,b]) => a===k && b===h) },
  { label: "1-2, 1-3 or 1-4", test: (k, h) => [[1,2],[1,3],[1,4]].some(([a,b]) => a===k && b===h) },
  { label: "1-1, 2-2 or 3-3", test: (k, h) => [[1,1],[2,2],[3,3]].some(([a,b]) => a===k && b===h) },
];

// ---------- Home view ----------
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

  const upcoming = allPredictions
    .filter(p => toDate(p.kickoff).getTime() >= Date.now() - 2 * 3600 * 1000)
    .sort((a, b) => toDate(a.kickoff) - toDate(b.kickoff))
    .slice(0, 40);

  const matchesHtml = upcoming.map(p => renderMatchCard(p)).join("")
    || '<div class="empty-msg">No upcoming matches</div>';

  return `
    <div class="bp-header">
      <div class="bp-header-title">⚽ Football</div>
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
      activeTab = "next";
      activeFixtureId = null;
      renderBetPawaView();
    });
  });
  document.querySelectorAll(".bp-match-card").forEach(card => {
    card.addEventListener("click", () => {
      activeFixtureId = card.dataset.fid;
      renderBetPawaView();
    });
  });
}

// ---------- League view ----------
function renderLeagueView(leagueName) {
  const leagueMatches = allPredictions.filter(p => p.leagueName === leagueName);
  const buckets = bucketByGameweek(leagueMatches);
  const tab = activeTab;
  let list = buckets[tab] || [];

  if (tab === "last") {
    // Combine results with stored predictions for grading comparison
    const resForLeague = allResults.filter(r => r.leagueName === leagueName);
    const predsById = {};
    allPredictions.forEach(p => { predsById[p.id] = p; });

    if (resForLeague.length > 0) {
      list = resForLeague.map(r => {
        const pred = predsById[r.id] || null;
        return { ...r, _isResult: true, _prediction: pred };
      });
    } else {
      // Fallback: predictions whose kickoff is in the past
      const now = Date.now();
      list = leagueMatches
        .filter(p => toDate(p.kickoff).getTime() < now - 2 * 3600 * 1000)
        .map(p => ({ ...p, _isResult: true, _prediction: p }));
    }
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
  if (back) back.addEventListener("click", () => {
    activeLeague = null; activeFixtureId = null; renderBetPawaView();
  });
  document.querySelectorAll(".bp-tab").forEach(btn => {
    btn.addEventListener("click", () => { activeTab = btn.dataset.tab; renderBetPawaView(); });
  });
  document.querySelectorAll(".bp-match-card").forEach(card => {
    card.addEventListener("click", () => {
      if (card.dataset.fid) {
        activeFixtureId = card.dataset.fid;
        renderBetPawaView();
      }
    });
  });
}

// ============================================================
// GRADED RESULT CARD (Last Gameweek & Results-style display)
// Shows Predicted Score vs Final Score with ✓ / ✗ marks
// ============================================================
function renderGradedResultCard(r) {
  const pred = r._prediction || null;
  const kickoff = toDate(r.kickoff || pred?.kickoff);
  const day = kickoff.toLocaleDateString("en-GB", { weekday: "short" });
  const dateStr = `${kickoff.getDate()}/${kickoff.getMonth() + 1}`;
  const timeStr = fmtTime(kickoff);

  const finalH = r.homeGoals;
  const finalA = r.awayGoals;
  const finalScore = `${finalH}-${finalA}`;

  // Determine predicted score if we have the stored prediction
  let predScore = null;
  let predHomeProb = null, predDrawProb = null, predAwayProb = null;
  if (pred) {
    if (pred.topScoreline) predScore = pred.topScoreline;
    else if (isValidXg(pred)) {
      const st = computeStats(pred.xgHome, pred.xgAway);
      predScore = `${st.top5[0].k}-${st.top5[0].h}`;
    }
    predHomeProb = pred.probHome;
    predDrawProb = pred.probDraw;
    predAwayProb = pred.probAway;
  }

  // Compare
  const actualOutcome = finalH > finalA ? "home" : finalH < finalA ? "away" : "draw";
  let predictedOutcome = null;
  if (predScore) {
    const [ph, pa] = predScore.split("-").map(Number);
    predictedOutcome = ph > pa ? "home" : ph < pa ? "away" : "draw";
  } else if (predHomeProb != null) {
    if (predHomeProb >= predDrawProb && predHomeProb >= predAwayProb) predictedOutcome = "home";
    else if (predAwayProb >= predDrawProb) predictedOutcome = "away";
    else predictedOutcome = "draw";
  }

  const exactMatch = predScore && predScore === finalScore;
  const outcomeMatch = predictedOutcome && predictedOutcome === actualOutcome;

  // Visual classes
  let finalScoreClass = "bp-final-score";
  let predScoreClass = "bp-pred-score";
  let markHtml = "";

  if (exactMatch) {
    finalScoreClass += " match-exact";
    predScoreClass += " match-exact";
    markHtml = '<span class="bp-mark bp-mark-ok">✓</span>';
  } else if (outcomeMatch) {
    finalScoreClass += " match-outcome";
    predScoreClass += " match-outcome-neutral";
    markHtml = '<span class="bp-mark bp-mark-ok">✓</span>';
  } else if (predScore) {
    finalScoreClass += " match-miss";
    markHtml = '<span class="bp-mark bp-mark-miss">✗</span>';
  }

  const predScoreDisplay = predScore
    ? `<span class="${predScoreClass}">${predScore}</span>`
    : `<span class="bp-pred-empty">—</span>`;

  return `
    <div class="bp-match-card bp-result-card" data-fid="${r.id || ""}">
      <div class="bp-match-time">
        ${timeStr} ${day} ${dateStr} · FT
        ${markHtml}
      </div>
      <div class="bp-match-teams">
        <div class="bp-match-team">${escapeHtml(r.homeTeam || "")}</div>
        <div class="bp-final-score ${finalScoreClass}">${finalH} – ${finalA}</div>
        <div class="bp-match-team">${escapeHtml(r.awayTeam || "")}</div>
      </div>
      <div class="bp-pred-line">
        <span class="bp-pred-label">Predicted:</span>
        ${predScoreDisplay}
        ${predHomeProb != null ? `
          <span class="bp-pred-probs">
            H/D/A ${(predHomeProb * 100).toFixed(0)}/${(predDrawProb * 100).toFixed(0)}/${(predAwayProb * 100).toFixed(0)}
          </span>
        ` : ""}
      </div>
    </div>
  `;
}

// ---------- Match card (upcoming list) ----------
function renderMatchCard(p) {
  const kickoff = toDate(p.kickoff);
  const day = kickoff.toLocaleDateString("en-GB", { weekday: "short" });
  const dateStr = `${kickoff.getDate()}/${kickoff.getMonth() + 1}`;
  const timeStr = fmtTime(kickoff);

  const odds = oddsByFixture[p.id];
  const o = odds?.odds;

  const stats = isValidXg(p) ? computeStats(p.xgHome, p.xgAway) : null;
  const top5 = stats ? getTop5Scores(stats) : [];
  const shade = stats ? top1x2(top5) : {
    home: p.probHome >= p.probDraw && p.probHome >= p.probAway,
    draw: p.probDraw > p.probHome && p.probDraw >= p.probAway,
    away: p.probAway > p.probHome && p.probAway > p.probDraw,
  };

  const box = (label, value, on) => `
    <div class="bp-odd-btn ${on ? "fav" : ""}">
      <span class="bp-odd-label">${label}</span>
      <span class="bp-odd-val">${value}</span>
    </div>
  `;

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
    </div>
  `;
}

// ---------- Match detail view ----------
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
    </div>
  `;

  const show = (v) => (v != null && Number.isFinite(v)) ? v.toFixed(2) : "—";
  const probOdd = (pr) => (1 / Math.max(pr, 0.001)).toFixed(2);

  const o = oddsDoc?.odds;
  const odds1x2Html = `
    <div class="bp-section">
      <div class="bp-section-title">∧ 1X2 | Full Time <span class="bp-model-hint">green = #1 scoreline outcome</span></div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${shade1x2.home ? "fav" : ""}">
          <span class="bp-odd-label">1</span>
          <span class="bp-odd-val">${o ? show(o.home) : probOdd(pH)}</span>
        </div>
        <div class="bp-odd-btn ${shade1x2.draw ? "fav" : ""}">
          <span class="bp-odd-label">X</span>
          <span class="bp-odd-val">${o ? show(o.draw) : probOdd(pD)}</span>
        </div>
        <div class="bp-odd-btn ${shade1x2.away ? "fav" : ""}">
          <span class="bp-odd-label">2</span>
          <span class="bp-odd-val">${o ? show(o.away) : probOdd(pA)}</span>
        </div>
      </div>
    </div>
  `;

  const dc = oddsDoc?.doubleChance;
  const p1X = pH + pD, pX2 = pD + pA, p12 = pH + pA;
  const dcHtml = `
    <div class="bp-section">
      <div class="bp-section-title">∧ Double Chance | Full Time <span class="bp-model-hint">green = covers #1 score</span></div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${shadeDC["1X"] ? "fav" : ""}">
          <span class="bp-odd-label">1X</span>
          <span class="bp-odd-val">${dc && dc["1X"] ? dc["1X"].toFixed(2) : probOdd(p1X)}</span>
        </div>
        <div class="bp-odd-btn ${shadeDC["X2"] ? "fav" : ""}">
          <span class="bp-odd-label">X2</span>
          <span class="bp-odd-val">${dc && dc["X2"] ? dc["X2"].toFixed(2) : probOdd(pX2)}</span>
        </div>
        <div class="bp-odd-btn ${shadeDC["12"] ? "fav" : ""}">
          <span class="bp-odd-label">12</span>
          <span class="bp-odd-val">${dc && dc["12"] ? dc["12"].toFixed(2) : probOdd(p12)}</span>
        </div>
      </div>
    </div>
  `;

  let bttsHtml = "";
  if (stats) {
    const yesP = stats.pBTTS_yes;
    const noP = 1 - yesP;
    const bttsYes = allTop5(top5, isBTTSYes);
    const bttsNo = allTop5(top5, isBTTSNo);
    const b = oddsDoc?.btts;
    bttsHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Both Teams To Score | Full Time <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${bttsYes ? "fav" : ""}">
            <span class="bp-odd-label">Yes</span>
            <span class="bp-odd-val">${b && (b.Yes ?? b.yes) ? (b.Yes ?? b.yes).toFixed(2) : probOdd(yesP)}</span>
          </div>
          <div class="bp-odd-btn ${bttsNo ? "fav" : ""}">
            <span class="bp-odd-label">No</span>
            <span class="bp-odd-val">${b && (b.No ?? b.no) ? (b.No ?? b.no).toFixed(2) : probOdd(noP)}</span>
          </div>
        </div>
      </div>
    `;
  }

  let ouHtml = "";
  if (stats) {
    const totals = oddsDoc?.totals || {};
    const lineDefs = [0.5, 1.5, 2.5, 3.5, 4.5];
    const pO05 = 1 - (stats.matrix[0]?.[0] || 0);
    const probFor = { 0.5: pO05, 1.5: stats.pO15, 2.5: stats.pO25, 3.5: stats.pO35, 4.5: stats.pO45 };

    const rows = lineDefs.map(line => {
      const overP = probFor[line];
      const underP = 1 - overP;
      const bookLine = totals[String(line)] || totals[line];
      const overOdd = bookLine?.over ? bookLine.over.toFixed(2) : probOdd(overP);
      const underOdd = bookLine?.under ? bookLine.under.toFixed(2) : probOdd(underP);
      const overOn = allTop5(top5, overLine(line));
      const underOn = allTop5(top5, underLine(line));
      return `
        <div class="bp-odd-btn ${overOn ? "fav" : ""}">
          <span class="bp-odd-label">Over ${line}</span>
          <span class="bp-odd-val">${overOdd}</span>
        </div>
        <div class="bp-odd-btn ${underOn ? "fav" : ""}">
          <span class="bp-odd-label">Under ${line}</span>
          <span class="bp-odd-val">${underOdd}</span>
        </div>
      `;
    }).join("");

    ouHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Over/Under | Full Time <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-ou-grid">${rows}</div>
      </div>
    `;
  }

  let cleanSheetHtml = "";
  if (stats) {
    let pHomeCS = 0, pAwayCS = 0;
    const mg = stats.maxGoals;
    for (let k = 0; k <= mg; k++) {
      pHomeCS += stats.matrix[k][0] || 0;
      pAwayCS += stats.matrix[0][k] || 0;
    }
    const pHomeCSNo = 1 - pHomeCS;
    const pAwayCSNo = 1 - pAwayCS;

    const homeCSOn = allTop5(top5, homeCleanSheet);
    const homeCSNoOn = allTop5(top5, homeNoCleanSheet);
    const awayCSOn = allTop5(top5, awayCleanSheet);
    const awayCSNoOn = allTop5(top5, awayNoCleanSheet);

    cleanSheetHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.homeTeam)} | Full Time <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${homeCSOn ? "fav" : ""}">
            <span class="bp-odd-label">Yes</span>
            <span class="bp-odd-val">${probOdd(pHomeCS)}</span>
          </div>
          <div class="bp-odd-btn ${homeCSNoOn ? "fav" : ""}">
            <span class="bp-odd-label">No</span>
            <span class="bp-odd-val">${probOdd(pHomeCSNo)}</span>
          </div>
        </div>
      </div>
      <div class="bp-section">
        <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.awayTeam)} | Full Time <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${awayCSOn ? "fav" : ""}">
            <span class="bp-odd-label">Yes</span>
            <span class="bp-odd-val">${probOdd(pAwayCS)}</span>
          </div>
          <div class="bp-odd-btn ${awayCSNoOn ? "fav" : ""}">
            <span class="bp-odd-label">No</span>
            <span class="bp-odd-val">${probOdd(pAwayCSNo)}</span>
          </div>
        </div>
      </div>
    `;
  }

  let correctScoresHtml = "";
  if (stats) {
    const allScores = [];
    const mg = stats.maxGoals;
    for (let k = 0; k <= mg; k++) {
      for (let h = 0; h <= mg; h++) {
        allScores.push({ k, h, p: stats.matrix[k][h] });
      }
    }
    allScores.sort((a, b) => b.p - a.p);
    const topList = allScores.slice(0, 5);
    const topKey = `${topList[0].k}-${topList[0].h}`;
    const extraScores = allScores.slice(5, 15);
    const csBook = oddsDoc?.correctScore || {};

    const cardFor = (s, extraClass) => {
      const key = `${s.k}-${s.h}`;
      const bookOdd = csBook[key] ?? csBook[`${s.h}-${s.k}`];
      const oddVal = bookOdd != null && Number.isFinite(bookOdd)
        ? bookOdd.toFixed(2)
        : (1 / Math.max(s.p, 0.001)).toFixed(2);
      return `
        <div class="bp-odd-btn ${extraClass}">
          <span class="bp-odd-label">${s.k}-${s.h}</span>
          <span class="bp-odd-val">${oddVal}</span>
        </div>
      `;
    };

    correctScoresHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Correct Score | Full Time <span class="bp-model-hint">green = top 5 · bright = #1</span></div>
        <div class="bp-score-grid">
          ${topList.map(s => cardFor(s, s.k + "-" + s.h === topKey ? "fav top-score" : "fav")).join("")}
          ${extraScores.map(s => cardFor(s, "")).join("")}
        </div>
      </div>
    `;
  }

  let multiscoresHtml = "";
  if (stats) {
    const groupProbs = MULTISCORE_GROUPS.map(g => {
      let p = 0;
      const mg = stats.maxGoals;
      for (let k = 0; k <= mg; k++) {
        for (let h = 0; h <= mg; h++) {
          if (g.test(k, h)) p += stats.matrix[k][h];
        }
      }
      return { ...g, p };
    });

    multiscoresHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Multiscores | Full Time <span class="bp-model-hint">green = all top 5 inside group</span></div>
        <div class="bp-score-grid">
          ${groupProbs.map(g => {
            const inside = allTop5(top5, g.test);
            return `
              <div class="bp-odd-btn ${inside ? "fav" : ""}">
                <span class="bp-odd-label">${g.label}</span>
                <span class="bp-odd-val">${probOdd(g.p)}</span>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    `;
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
    </div>
  `;
}

function attachMatchDetailEvents() {
  const back = document.getElementById("bpDetailBack");
  if (back) back.addEventListener("click", () => {
    activeFixtureId = null;
    renderBetPawaView();
  });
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
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
}