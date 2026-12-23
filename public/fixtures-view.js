// ============================================================
// BetPawa-style Fixtures View
// Shading is driven strictly by the Top 5 most likely scorelines.
// No fire badge — selected options are shaded green.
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

  const last = [];
  const current = [];
  const next = [];

  for (const m of sorted) {
    const t = toDate(m.kickoff).getTime();
    if (t < currentStart) last.push(m);
    else if (t <= currentEnd) current.push(m);
    else next.push(m);
  }
  return { last: last.slice(-40), current, next };
}

export function initBetPawaView() {
  subscribePredictions(preds => {
    allPredictions = preds;
    renderBetPawaView();
  });
  subscribeResults(res => {
    allResults = res;
    renderBetPawaView();
  });
  subscribeClosingOdds(odds => {
    oddsByFixture = odds;
    renderBetPawaView();
  });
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

// ============================================================
// TOP-5 CONSENSUS HELPERS
// ============================================================
function getTop5Scores(stats) {
  // stats.top5 is already sorted desc by probability; ensure [{k,h,p}]
  return (stats.top5 || []).map(s => ({ k: s.k, h: s.h, p: s.p }));
}

// Rule: option is shaded green ONLY if all 5 top scorelines satisfy the predicate
function allTop5(top5, pred) {
  if (!top5 || top5.length === 0) return false;
  return top5.every(s => pred(s.k, s.h));
}

// 1X2 consensus (majority vote across the 5 scores)
function consensus1x2(top5) {
  let H = 0, D = 0, A = 0;
  for (const s of top5) {
    if (s.k > s.h) H++;
    else if (s.k === s.h) D++;
    else A++;
  }
  const max = Math.max(H, D, A);
  return {
    home: H === max && H > 0,
    draw: D === max && D > 0,
    away: A === max && A > 0,
  };
}

// ---------- Predicates ----------
const isHomeWin = (k, h) => k > h;
const isAwayWin = (k, h) => k < h;
const isDraw    = (k, h) => k === h;

const isHomeOrDraw = (k, h) => k >= h;   // 1X
const isAwayOrDraw = (k, h) => k <= h;   // X2
const isHomeOrAway = (k, h) => k !== h;  // 12

const isBTTSYes = (k, h) => k > 0 && h > 0;
const isBTTSNo  = (k, h) => k === 0 || h === 0;

const overLine  = (line) => (k, h) => (k + h) > line;
const underLine = (line) => (k, h) => (k + h) < line;

const homeCleanSheet    = (k, h) => h === 0; // home keeps CS when away scores 0
const homeNoCleanSheet  = (k, h) => h > 0;
const awayCleanSheet    = (k, h) => k === 0;
const awayNoCleanSheet  = (k, h) => k > 0;

// Multiscores groups
const MULTISCORE_GROUPS = [
  { label: "1-0, 2-0 or 3-0",   test: (k, h) => [[1,0],[2,0],[3,0]].some(([a,b]) => a===k && b===h) },
  { label: "0-1, 0-2 or 0-3",   test: (k, h) => [[0,1],[0,2],[0,3]].some(([a,b]) => a===k && b===h) },
  { label: "2-1, 3-1 or 4-1",   test: (k, h) => [[2,1],[3,1],[4,1]].some(([a,b]) => a===k && b===h) },
  { label: "1-2, 1-3 or 1-4",   test: (k, h) => [[1,2],[1,3],[1,4]].some(([a,b]) => a===k && b===h) },
  { label: "1-1, 2-2 or 3-3",   test: (k, h) => [[1,1],[2,2],[3,3]].some(([a,b]) => a===k && b===h) },
];

// ============================================================
// HOME VIEW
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

// ============================================================
// LEAGUE VIEW (3 tabs)
// ============================================================
function renderLeagueView(leagueName) {
  const leagueMatches = allPredictions.filter(p => p.leagueName === leagueName);
  const buckets = bucketByGameweek(leagueMatches);

  const tab = activeTab;
  let list = buckets[tab] || [];

  if (tab === "last" && list.length === 0) {
    const resForLeague = allResults.filter(r => r.leagueName === leagueName);
    list = resForLeague.map(r => ({
      id: r.id,
      homeTeam: r.homeTeam,
      awayTeam: r.awayTeam,
      leagueName: r.leagueName,
      kickoff: r.kickoff,
      _isResult: true,
      homeGoals: r.homeGoals,
      awayGoals: r.awayGoals,
    }));
  }

  const matchesHtml = list.length
    ? list.map(m => m._isResult ? renderResultCard(m) : renderMatchCard(m)).join("")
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
    activeLeague = null;
    activeFixtureId = null;
    renderBetPawaView();
  });

  document.querySelectorAll(".bp-tab").forEach(btn => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab;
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

// ============================================================
// MATCH CARD (list) — shaded by Top-5 consensus for 1X2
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
  const consensus = stats ? consensus1x2(top5) : {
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

  const displayOdd = (side, prob) => {
    if (o) return side === "home" ? o.home.toFixed(2)
      : side === "draw" ? o.draw.toFixed(2)
      : o.away.toFixed(2);
    return (1 / Math.max(prob, 0.001)).toFixed(2);
  };

  return `
    <div class="bp-match-card" data-fid="${p.id}">
      <div class="bp-match-time">${timeStr} ${day} ${dateStr}</div>
      <div class="bp-match-teams">
        <div class="bp-match-team">${escapeHtml(p.homeTeam)}</div>
        <div class="bp-match-team">${escapeHtml(p.awayTeam)}</div>
      </div>
      <div class="bp-odds-row">
        ${box("1", displayOdd("home", stats?.pH || p.probHome || 0), consensus.home)}
        ${box("X", displayOdd("draw", stats?.pD || p.probDraw || 0), consensus.draw)}
        ${box("2", displayOdd("away", stats?.pA || p.probAway || 0), consensus.away)}
      </div>
    </div>
  `;
}

function renderResultCard(r) {
  const kickoff = toDate(r.kickoff);
  const day = kickoff.toLocaleDateString("en-GB", { weekday: "short" });
  const dateStr = `${kickoff.getDate()}/${kickoff.getMonth() + 1}`;
  const timeStr = fmtTime(kickoff);

  return `
    <div class="bp-match-card bp-result-card">
      <div class="bp-match-time">${timeStr} ${day} ${dateStr} · FT</div>
      <div class="bp-match-teams">
        <div class="bp-match-team">${escapeHtml(r.homeTeam)}</div>
        <div class="bp-result-score">${r.homeGoals} – ${r.awayGoals}</div>
        <div class="bp-match-team">${escapeHtml(r.awayTeam)}</div>
      </div>
    </div>
  `;
}

// ============================================================
// MATCH DETAIL VIEW
// ============================================================
function renderMatchDetailView(fixtureId) {
  const p = allPredictions.find(x => x.id === fixtureId);
  if (!p) return '<div class="empty-msg">Match not found</div>';

  const kickoff = toDate(p.kickoff);
  const odds = oddsByFixture[p.id];
  const stats = isValidXg(p) ? computeStats(p.xgHome, p.xgAway) : null;

  const top5 = stats ? getTop5Scores(stats) : [];
  const consensus = stats ? consensus1x2(top5) : {
    home: p.probHome >= p.probDraw && p.probHome >= p.probAway,
    draw: p.probDraw > p.probHome && p.probDraw >= p.probAway,
    away: p.probAway > p.probHome && p.probAway > p.probDraw,
  };

  const pH = stats ? stats.pH : (p.probHome || 0);
  const pD = stats ? stats.pD : (p.probDraw || 0);
  const pA = stats ? stats.pA : (p.probAway || 0);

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
    </div>
  `;

  const o = odds?.odds;
  const probToOdd = (prob) => (1 / Math.max(prob, 0.001)).toFixed(2);

  // ---- 1X2 (consensus of Top 5) ----
  const odds1x2Html = `
    <div class="bp-section">
      <div class="bp-section-title">∧ 1X2 | Full Time <span class="bp-model-hint">green = top-5 consensus</span></div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${consensus.home ? "fav" : ""}">
          <span class="bp-odd-label">1 · ${(pH * 100).toFixed(0)}%</span>
          <span class="bp-odd-val">${o ? o.home.toFixed(2) : probToOdd(pH)}</span>
        </div>
        <div class="bp-odd-btn ${consensus.draw ? "fav" : ""}">
          <span class="bp-odd-label">X · ${(pD * 100).toFixed(0)}%</span>
          <span class="bp-odd-val">${o ? o.draw.toFixed(2) : probToOdd(pD)}</span>
        </div>
        <div class="bp-odd-btn ${consensus.away ? "fav" : ""}">
          <span class="bp-odd-label">2 · ${(pA * 100).toFixed(0)}%</span>
          <span class="bp-odd-val">${o ? o.away.toFixed(2) : probToOdd(pA)}</span>
        </div>
      </div>
    </div>
  `;

  // ---- Double Chance (all 5 must satisfy) ----
  const p1X = pH + pD;
  const pX2 = pD + pA;
  const p12 = pH + pA;
  const dc1X = allTop5(top5, isHomeOrDraw);
  const dcX2 = allTop5(top5, isAwayOrDraw);
  const dc12 = allTop5(top5, isHomeOrAway);

  const dcHtml = `
    <div class="bp-section">
      <div class="bp-section-title">∧ Double Chance | Full Time <span class="bp-model-hint">green = all top 5 support it</span></div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${dc1X ? "fav" : ""}">
          <span class="bp-odd-label">1X · ${(p1X * 100).toFixed(0)}%</span>
          <span class="bp-odd-val">${probToOdd(p1X)}</span>
        </div>
        <div class="bp-odd-btn ${dcX2 ? "fav" : ""}">
          <span class="bp-odd-label">X2 · ${(pX2 * 100).toFixed(0)}%</span>
          <span class="bp-odd-val">${probToOdd(pX2)}</span>
        </div>
        <div class="bp-odd-btn ${dc12 ? "fav" : ""}">
          <span class="bp-odd-label">12 · ${(p12 * 100).toFixed(0)}%</span>
          <span class="bp-odd-val">${probToOdd(p12)}</span>
        </div>
      </div>
    </div>
  `;

  // ---- BTTS (all 5 must agree) ----
  let bttsHtml = "";
  if (stats) {
    const yesP = stats.pBTTS_yes;
    const noP = 1 - yesP;
    const bttsYes = allTop5(top5, isBTTSYes);
    const bttsNo = allTop5(top5, isBTTSNo);
    bttsHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Both Teams To Score | Full Time <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${bttsYes ? "fav" : ""}">
            <span class="bp-odd-label">Yes · ${(yesP * 100).toFixed(0)}%</span>
            <span class="bp-odd-val">${probToOdd(yesP)}</span>
          </div>
          <div class="bp-odd-btn ${bttsNo ? "fav" : ""}">
            <span class="bp-odd-label">No · ${(noP * 100).toFixed(0)}%</span>
            <span class="bp-odd-val">${probToOdd(noP)}</span>
          </div>
        </div>
      </div>
    `;
  }

  // ---- Over/Under (all 5 must agree) ----
  let ouHtml = "";
  if (stats) {
    const pO05 = 1 - (stats.matrix[0]?.[0] || 0);
    const lines = [
      { line: "0.5", over: pO05, overOn: allTop5(top5, overLine(0.5)),  underOn: allTop5(top5, underLine(0.5))  },
      { line: "1.5", over: stats.pO15, overOn: allTop5(top5, overLine(1.5)), underOn: allTop5(top5, underLine(1.5)) },
      { line: "2.5", over: stats.pO25, overOn: allTop5(top5, overLine(2.5)), underOn: allTop5(top5, underLine(2.5)) },
      { line: "3.5", over: stats.pO35, overOn: allTop5(top5, overLine(3.5)), underOn: allTop5(top5, underLine(3.5)) },
      { line: "4.5", over: stats.pO45, overOn: allTop5(top5, overLine(4.5)), underOn: allTop5(top5, underLine(4.5)) },
    ];
    const rows = lines.map(({ line, over, overOn, underOn }) => {
      const under = 1 - over;
      return `
        <div class="bp-odd-btn ${overOn ? "fav" : ""}">
          <span class="bp-odd-label">Over ${line} · ${(over * 100).toFixed(0)}%</span>
          <span class="bp-odd-val">${probToOdd(over)}</span>
        </div>
        <div class="bp-odd-btn ${underOn ? "fav" : ""}">
          <span class="bp-odd-label">Under ${line} · ${(under * 100).toFixed(0)}%</span>
          <span class="bp-odd-val">${probToOdd(under)}</span>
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

  // ---- Clean Sheets (all 5 must agree) ----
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
            <span class="bp-odd-label">Yes · ${(pHomeCS * 100).toFixed(0)}%</span>
            <span class="bp-odd-val">${probToOdd(pHomeCS)}</span>
          </div>
          <div class="bp-odd-btn ${homeCSNoOn ? "fav" : ""}">
            <span class="bp-odd-label">No · ${(pHomeCSNo * 100).toFixed(0)}%</span>
            <span class="bp-odd-val">${probToOdd(pHomeCSNo)}</span>
          </div>
        </div>
      </div>
      <div class="bp-section">
        <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.awayTeam)} | Full Time <span class="bp-model-hint">green = all top 5 agree</span></div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${awayCSOn ? "fav" : ""}">
            <span class="bp-odd-label">Yes · ${(pAwayCS * 100).toFixed(0)}%</span>
            <span class="bp-odd-val">${probToOdd(pAwayCS)}</span>
          </div>
          <div class="bp-odd-btn ${awayCSNoOn ? "fav" : ""}">
            <span class="bp-odd-label">No · ${(pAwayCSNo * 100).toFixed(0)}%</span>
            <span class="bp-odd-val">${probToOdd(pAwayCSNo)}</span>
          </div>
        </div>
      </div>
    `;
  }

  // ---- Correct Score: shade all 5 top scores; strongest for #1 ----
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

    const cardFor = (s, extraClass) => `
      <div class="bp-odd-btn ${extraClass}">
        <span class="bp-odd-label">${s.k}-${s.h} · ${(s.p * 100).toFixed(1)}%</span>
        <span class="bp-odd-val">${(1 / Math.max(s.p, 0.001)).toFixed(2)}</span>
      </div>
    `;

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

  // ---- Multiscores: green only if all 5 fall in the group ----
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
                <span class="bp-odd-label">${g.label} · ${(g.p * 100).toFixed(0)}%</span>
                <span class="bp-odd-val">${(1 / Math.max(g.p, 0.001)).toFixed(2)}</span>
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
    if (!groups[p.leagueName]) {
      groups[p.leagueName] = { name: p.leagueName, matches: [] };
    }
    groups[p.leagueName].matches.push(p);
  }
  return groups;
}

function boot() {
  initBetPawaView();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
}