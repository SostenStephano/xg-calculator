// ============================================================
// BetPawa-style Fixtures View
// - Horizontal league pills
// - Match cards with 1X2 odds
// - Click league → 3 tabs (Last / Current / Next gameweek)
// - Click match → full prediction + market odds detail page
// ============================================================

import { subscribePredictions, subscribeResults, subscribeClosingOdds } from "./data-store.js";
import { computeStats, fmtDate, fmtTime } from "./lib.js";

let allPredictions = [];
let allResults = [];
let oddsByFixture = {};
let activeLeague = null;
let activeTab = "next"; // last | current | next
let activeFixtureId = null;

// ---------- Helpers ----------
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

function oddsTo1x2Display(odds) {
  if (!odds) return null;
  return {
    home: odds.home.toFixed(2),
    draw: odds.draw.toFixed(2),
    away: odds.away.toFixed(2),
  };
}

// Compute gameweek buckets from kickoff dates
function bucketByGameweek(matches) {
  const now = Date.now();
  const sorted = [...matches].sort((a, b) => toDate(a.kickoff) - toDate(b.kickoff));
  if (sorted.length === 0) return { last: [], current: [], next: [] };

  // Use a rolling 7-day window for "current gameweek"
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

// ---------- Data subscriptions ----------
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

// ---------- Main View Renderer ----------
function renderBetPawaView() {
  const container = document.getElementById("bpView");
  if (!container) return;

  // Route based on state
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

// ---------- HOME VIEW (league pills + all matches) ----------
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

// ---------- LEAGUE VIEW (3 tabs: last / current / next) ----------
function renderLeagueView(leagueName) {
  const leagueMatches = allPredictions.filter(p => p.leagueName === leagueName);
  const buckets = bucketByGameweek(leagueMatches);

  const tab = activeTab;
  let list = buckets[tab] || [];

  // For "last", also try to pull results if predictions don't have completed matches
  if (tab === "last" && list.length === 0) {
    const resForLeague = allResults.filter(r => r.leagueName === leagueName);
    list = resForLeague.map(r => ({
      id: r.id,
      homeTeam: r.homeTeam,
      awayTeam: r.awayTeam,
      leagueName: r.leagueName,
      kickoff: r.kickoff,
      xgHome: null, xgAway: null,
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

// ---------- MATCH CARD (shared) ----------
function renderMatchCard(p) {
  const kickoff = toDate(p.kickoff);
  const day = kickoff.toLocaleDateString("en-GB", { weekday: "short" });
  const dateStr = `${kickoff.getDate()}/${kickoff.getMonth() + 1}`;
  const timeStr = fmtTime(kickoff);

  const odds = oddsByFixture[p.id];
  const o = oddsTo1x2Display(odds?.odds);

  let oddsHtml = "";
  if (o) {
    // Determine favourite for fire badge
    const maxOdd = Math.max(odds.odds.home, odds.odds.draw, odds.odds.away);
    const minOdd = Math.min(odds.odds.home, odds.odds.draw, odds.odds.away);
    const favIsHome = odds.odds.home === minOdd;
    const favIsAway = odds.odds.away === minOdd;

    oddsHtml = `
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${favIsHome ? "fav" : ""}">
          <span class="bp-odd-label">1</span>
          <span class="bp-odd-val">${favIsHome ? "🔥 " : ""}${o.home}</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">X</span>
          <span class="bp-odd-val">${o.draw}</span>
        </div>
        <div class="bp-odd-btn ${favIsAway ? "fav" : ""}">
          <span class="bp-odd-label">2</span>
          <span class="bp-odd-val">${favIsAway ? "🔥 " : ""}${o.away}</span>
        </div>
      </div>
    `;
  } else {
    // No odds yet — show model 1X2 probabilities as fallback
    oddsHtml = `
      <div class="bp-odds-row">
        <div class="bp-odd-btn">
          <span class="bp-odd-label">1</span>
          <span class="bp-odd-val">${(p.probHome * 100).toFixed(0)}%</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">X</span>
          <span class="bp-odd-val">${(p.probDraw * 100).toFixed(0)}%</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">2</span>
          <span class="bp-odd-val">${(p.probAway * 100).toFixed(0)}%</span>
        </div>
      </div>
    `;
  }

  return `
    <div class="bp-match-card" data-fid="${p.id}">
      <div class="bp-match-time">${timeStr} ${day} ${dateStr}</div>
      <div class="bp-match-teams">
        <div class="bp-match-team">${escapeHtml(p.homeTeam)}</div>
        <div class="bp-match-team">${escapeHtml(p.awayTeam)}</div>
      </div>
      ${oddsHtml}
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

// ---------- MATCH DETAIL VIEW ----------
function renderMatchDetailView(fixtureId) {
  const p = allPredictions.find(x => x.id === fixtureId);
  if (!p) return '<div class="empty-msg">Match not found</div>';

  const kickoff = toDate(p.kickoff);
  const odds = oddsByFixture[p.id];
  const stats = isValidXg(p) ? computeStats(p.xgHome, p.xgAway) : null;

  // Derive market odds or model probabilities
  const marketProbs = odds?.impliedProbs || {
    home: stats?.pH || p.probHome,
    draw: stats?.pD || p.probDraw,
    away: stats?.pA || p.probAway,
  };

  const homeProb = marketProbs.home || 0;
  const drawProb = marketProbs.draw || 0;
  const awayProb = marketProbs.away || 0;

  const winBarHtml = `
    <div class="bp-win-prob">
      <div class="bp-win-title">WIN PROBABILITY</div>
      <div class="bp-win-bar-row">
        <div class="bp-win-pct home">${(homeProb * 100).toFixed(0)}%</div>
        <div class="bp-win-pct draw">${(drawProb * 100).toFixed(0)}%<br><small>DRAW</small></div>
        <div class="bp-win-pct away">${(awayProb * 100).toFixed(0)}%</div>
      </div>
      <div class="bp-win-bar">
        <div class="bp-win-seg home" style="width:${homeProb * 100}%"></div>
        <div class="bp-win-seg draw" style="width:${drawProb * 100}%"></div>
        <div class="bp-win-seg away" style="width:${awayProb * 100}%"></div>
      </div>
    </div>
  `;

  // 1X2 section
  const o = odds?.odds;
  const odds1x2Html = `
    <div class="bp-section">
      <div class="bp-section-title">∧ 1X2 | Full Time</div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn">
          <span class="bp-odd-label">1</span>
          <span class="bp-odd-val">${o ? o.home.toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">X</span>
          <span class="bp-odd-val">${o ? o.draw.toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">2</span>
          <span class="bp-odd-val">${o ? o.away.toFixed(2) : "—"}</span>
        </div>
      </div>
    </div>
  `;

  // Double Chance
  const dcHtml = stats ? `
    <div class="bp-section">
      <div class="bp-section-title">∧ Double Chance | Full Time</div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn">
          <span class="bp-odd-label">1X</span>
          <span class="bp-odd-val">${(1 / (stats.pH + stats.pD)).toFixed(2)}</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">X2</span>
          <span class="bp-odd-val">${(1 / (stats.pD + stats.pA)).toFixed(2)}</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">12</span>
          <span class="bp-odd-val">${(1 / (stats.pH + stats.pA)).toFixed(2)}</span>
        </div>
      </div>
    </div>
  ` : "";

  // BTTS
  const bttsHtml = stats ? `
    <div class="bp-section">
      <div class="bp-section-title">∧ Both Teams To Score | Full Time</div>
      <div class="bp-odds-row two-col">
        <div class="bp-odd-btn">
          <span class="bp-odd-label">Yes</span>
          <span class="bp-odd-val">${(1 / stats.pBTTS_yes).toFixed(2)}</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">No</span>
          <span class="bp-odd-val">${(1 / (1 - stats.pBTTS_yes)).toFixed(2)}</span>
        </div>
      </div>
    </div>
  ` : "";

  // Over / Under (full time)
  const ouHtml = stats ? `
    <div class="bp-section">
      <div class="bp-section-title">∧ Over/Under | Full Time</div>
      <div class="bp-ou-grid">
        ${renderOverUnderRow("Over 0.5", "Under 0.5", stats.pO15 ? 1 - stats.pO15 : 0, stats.pO15)}
        ${renderOverUnderRow("Over 1.5", "Under 1.5", stats.pO25 ? 1 - stats.pO25 : 0, stats.pO15)}
        ${renderOverUnderRow("Over 2.5", "Under 2.5", 1 - stats.pO25, stats.pO25)}
        ${renderOverUnderRow("Over 3.5", "Under 3.5", 1 - stats.pO35, stats.pO35)}
        ${renderOverUnderRow("Over 4.5", "Under 4.5", 1 - stats.pO45, stats.pO45)}
      </div>
    </div>
  ` : "";

  // Clean Sheets
  const cleanSheetHtml = stats ? renderCleanSheets(p, stats) : "";

  // Correct Scores
  const correctScoresHtml = stats ? renderCorrectScores(stats) : "";

  // Multiscores
  const multiscoresHtml = stats ? renderMultiscores(stats) : "";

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

function renderOverUnderRow(overLabel, underLabel, overProb, underProb) {
  return `
    <div class="bp-odd-btn">
      <span class="bp-odd-label">${overLabel}</span>
      <span class="bp-odd-val">${overProb > 0 ? (1 / overProb).toFixed(2) : "—"}</span>
    </div>
    <div class="bp-odd-btn">
      <span class="bp-odd-label">${underLabel}</span>
      <span class="bp-odd-val">${underProb > 0 ? (1 / underProb).toFixed(2) : "—"}</span>
    </div>
  `;
}

function renderCleanSheets(p, stats) {
  // Clean sheet probabilities from score matrix
  let pHomeCS = 0, pAwayCS = 0;
  const mg = stats.maxGoals;
  for (let k = 0; k <= mg; k++) {
    pHomeCS += stats.matrix[k][0] || 0;
    pAwayCS += stats.matrix[0][k] || 0;
  }
  const pHomeCSNo = 1 - pHomeCS;
  const pAwayCSNo = 1 - pAwayCS;

  return `
    <div class="bp-section">
      <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.homeTeam)} | Full Time</div>
      <div class="bp-odds-row two-col">
        <div class="bp-odd-btn">
          <span class="bp-odd-label">Yes</span>
          <span class="bp-odd-val">${pHomeCS > 0 ? (1 / pHomeCS).toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">No</span>
          <span class="bp-odd-val">${pHomeCSNo > 0 ? (1 / pHomeCSNo).toFixed(2) : "—"}</span>
        </div>
      </div>
    </div>
    <div class="bp-section">
      <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.awayTeam)} | Full Time</div>
      <div class="bp-odds-row two-col">
        <div class="bp-odd-btn">
          <span class="bp-odd-label">Yes</span>
          <span class="bp-odd-val">${pAwayCS > 0 ? (1 / pAwayCS).toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn">
          <span class="bp-odd-label">No</span>
          <span class="bp-odd-val">${pAwayCSNo > 0 ? (1 / pAwayCSNo).toFixed(2) : "—"}</span>
        </div>
      </div>
    </div>
  `;
}

function renderCorrectScores(stats) {
  const scores = [];
  const mg = stats.maxGoals;
  for (let k = 0; k <= mg; k++) {
    for (let h = 0; h <= mg; h++) {
      scores.push({ k, h, p: stats.matrix[k][h] });
    }
  }
  scores.sort((a, b) => b.p - a.p);
  const top = scores.slice(0, 15);

  return `
    <div class="bp-section">
      <div class="bp-section-title">∧ Correct Score | Full Time</div>
      <div class="bp-score-grid">
        ${top.map(s => `
          <div class="bp-odd-btn">
            <span class="bp-odd-label">${s.k}-${s.h}</span>
            <span class="bp-odd-val">${s.p > 0 ? (1 / s.p).toFixed(2) : "—"}</span>
          </div>
        `).join("")}
      </div>
    </div>
  `;
}

function renderMultiscores(stats) {
  // Multiscores groups
  const groups = [
    { label: "1-0, 2-0 or 3-0", scores: [[1, 0], [2, 0], [3, 0]] },
    { label: "0-1, 0-2 or 0-3", scores: [[0, 1], [0, 2], [0, 3]] },
    { label: "2-1, 3-1 or 4-1", scores: [[2, 1], [3, 1], [4, 1]] },
    { label: "1-2, 1-3 or 1-4", scores: [[1, 2], [1, 3], [1, 4]] },
    { label: "1-1, 2-2 or 3-3", scores: [[1, 1], [2, 2], [3, 3]] },
  ];

  return `
    <div class="bp-section">
      <div class="bp-section-title">∧ Multiscores | Full Time</div>
      <div class="bp-score-grid">
        ${groups.map(g => {
          const p = g.scores.reduce((sum, [k, h]) => sum + (stats.matrix[k]?.[h] || 0), 0);
          return `
            <div class="bp-odd-btn">
              <span class="bp-odd-label">${g.label}</span>
              <span class="bp-odd-val">${p > 0 ? (1 / p).toFixed(2) : "—"}</span>
            </div>
          `;
        }).join("")}
      </div>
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

// ---------- League grouping ----------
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

// Auto-init when DOM ready
if (typeof document !== "undefined") {
  document.addEventListener("DOMContentLoaded", () => {
    initBetPawaView();
  });
}