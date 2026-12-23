// ============================================================
// BetPawa-style Fixtures View
// Fire badge (🔥) = Model's predicted most likely option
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

// Helper: figure out model's top 1X2 pick
function getModelTop1x2(p) {
  const pH = p.probHome || 0;
  const pD = p.probDraw || 0;
  const pA = p.probAway || 0;
  const max = Math.max(pH, pD, pA);
  if (max === pH) return "home";
  if (max === pD) return "draw";
  return "away";
}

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

// ============================================================
// MATCH CARD (list view) — Fire badge on MODEL'S 1X2 pick
// ============================================================
function renderMatchCard(p) {
  const kickoff = toDate(p.kickoff);
  const day = kickoff.toLocaleDateString("en-GB", { weekday: "short" });
  const dateStr = `${kickoff.getDate()}/${kickoff.getMonth() + 1}`;
  const timeStr = fmtTime(kickoff);

  const odds = oddsByFixture[p.id];
  const o = odds?.odds;

  const modelPick = getModelTop1x2(p);

  const oddBtn = (label, value, pickKey, extraClass = "") => {
    const isFire = modelPick === pickKey;
    return `
      <div class="bp-odd-btn ${isFire ? "fav" : ""} ${extraClass}">
        <span class="bp-odd-label">${label}</span>
        <span class="bp-odd-val">${isFire ? "🔥 " : ""}${value}</span>
      </div>
    `;
  };

  let oddsHtml;
  if (o) {
    oddsHtml = `
      <div class="bp-odds-row">
        ${oddBtn("1", o.home.toFixed(2), "home")}
        ${oddBtn("X", o.draw.toFixed(2), "draw")}
        ${oddBtn("2", o.away.toFixed(2), "away")}
      </div>
    `;
  } else {
    oddsHtml = `
      <div class="bp-odds-row">
        ${oddBtn("1", ((p.probHome || 0) * 100).toFixed(0) + "%", "home")}
        ${oddBtn("X", ((p.probDraw || 0) * 100).toFixed(0) + "%", "draw")}
        ${oddBtn("2", ((p.probAway || 0) * 100).toFixed(0) + "%", "away")}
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

// ============================================================
// MATCH DETAIL VIEW — Fire badge on model's top option per market
// ============================================================
function renderMatchDetailView(fixtureId) {
  const p = allPredictions.find(x => x.id === fixtureId);
  if (!p) return '<div class="empty-msg">Match not found</div>';

  const kickoff = toDate(p.kickoff);
  const odds = oddsByFixture[p.id];
  const stats = isValidXg(p) ? computeStats(p.xgHome, p.xgAway) : null;

  // Use model probabilities if stats available; otherwise fall back to stored prediction
  const modelProbs = stats ? {
    home: stats.pH,
    draw: stats.pD,
    away: stats.pA,
  } : {
    home: p.probHome || 0,
    draw: p.probDraw || 0,
    away: p.probAway || 0,
  };

  const homeProb = modelProbs.home;
  const drawProb = modelProbs.draw;
  const awayProb = modelProbs.away;

  const winBarHtml = `
    <div class="bp-win-prob">
      <div class="bp-win-title">MODEL WIN PROBABILITY</div>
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

  // ---- 1X2 ----
  const o = odds?.odds;
  const top1x2 = homeProb >= drawProb && homeProb >= awayProb ? "home"
    : drawProb >= awayProb ? "draw" : "away";

  const odds1x2Html = `
    <div class="bp-section">
      <div class="bp-section-title">∧ 1X2 | Full Time <span class="bp-model-hint">🔥 = Model top pick</span></div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${top1x2 === "home" ? "fav" : ""}">
          <span class="bp-odd-label">1</span>
          <span class="bp-odd-val">${top1x2 === "home" ? "🔥 " : ""}${o ? o.home.toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn ${top1x2 === "draw" ? "fav" : ""}">
          <span class="bp-odd-label">X</span>
          <span class="bp-odd-val">${top1x2 === "draw" ? "🔥 " : ""}${o ? o.draw.toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn ${top1x2 === "away" ? "fav" : ""}">
          <span class="bp-odd-label">2</span>
          <span class="bp-odd-val">${top1x2 === "away" ? "🔥 " : ""}${o ? o.away.toFixed(2) : "—"}</span>
        </div>
      </div>
    </div>
  `;

  // ---- Double Chance ----
  const p1X = modelProbs.home + modelProbs.draw;
  const pX2 = modelProbs.draw + modelProbs.away;
  const p12 = modelProbs.home + modelProbs.away;
  const topDC = p1X >= pX2 && p1X >= p12 ? "1X"
    : pX2 >= p12 ? "X2" : "12";

  const dcHtml = `
    <div class="bp-section">
      <div class="bp-section-title">∧ Double Chance | Full Time</div>
      <div class="bp-odds-row">
        <div class="bp-odd-btn ${topDC === "1X" ? "fav" : ""}">
          <span class="bp-odd-label">1X</span>
          <span class="bp-odd-val">${topDC === "1X" ? "🔥 " : ""}${p1X > 0 ? (1 / p1X).toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn ${topDC === "X2" ? "fav" : ""}">
          <span class="bp-odd-label">X2</span>
          <span class="bp-odd-val">${topDC === "X2" ? "🔥 " : ""}${pX2 > 0 ? (1 / pX2).toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn ${topDC === "12" ? "fav" : ""}">
          <span class="bp-odd-label">12</span>
          <span class="bp-odd-val">${topDC === "12" ? "🔥 " : ""}${p12 > 0 ? (1 / p12).toFixed(2) : "—"}</span>
        </div>
      </div>
    </div>
  `;

  // ---- BTTS ----
  let bttsHtml = "";
  if (stats) {
    const yesProb = stats.pBTTS_yes;
    const noProb = 1 - yesProb;
    const bttsYes = yesProb >= noProb;
    bttsHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Both Teams To Score | Full Time</div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${bttsYes ? "fav" : ""}">
            <span class="bp-odd-label">Yes</span>
            <span class="bp-odd-val">${bttsYes ? "🔥 " : ""}${yesProb > 0 ? (1 / yesProb).toFixed(2) : "—"}</span>
          </div>
          <div class="bp-odd-btn ${!bttsYes ? "fav" : ""}">
            <span class="bp-odd-label">No</span>
            <span class="bp-odd-val">${!bttsYes ? "🔥 " : ""}${noProb > 0 ? (1 / noProb).toFixed(2) : "—"}</span>
          </div>
        </div>
      </div>
    `;
  }

  // ---- Over/Under lines ----
  let ouHtml = "";
  if (stats) {
    const lines = [
      { line: "0.5", over: 1 - (stats.pO15 ? 1 - stats.pO15 : 0) },
      { line: "1.5", over: stats.pO15 },
      { line: "2.5", over: stats.pO25 },
      { line: "3.5", over: stats.pO35 },
      { line: "4.5", over: stats.pO45 },
    ];
    const rows = lines.map(({ line, over }) => {
      const under = 1 - over;
      const overTop = over >= under;
      return `
        <div class="bp-odd-btn ${overTop ? "fav" : ""}">
          <span class="bp-odd-label">Over ${line}</span>
          <span class="bp-odd-val">${overTop ? "🔥 " : ""}${over > 0 ? (1 / over).toFixed(2) : "—"}</span>
        </div>
        <div class="bp-odd-btn ${!overTop ? "fav" : ""}">
          <span class="bp-odd-label">Under ${line}</span>
          <span class="bp-odd-val">${!overTop ? "🔥 " : ""}${under > 0 ? (1 / under).toFixed(2) : "—"}</span>
        </div>
      `;
    }).join("");
    ouHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Over/Under | Full Time</div>
        <div class="bp-ou-grid">${rows}</div>
      </div>
    `;
  }

  // ---- Clean sheets ----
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
    const homeCSYes = pHomeCS >= pHomeCSNo;
    const awayCSYes = pAwayCS >= pAwayCSNo;

    cleanSheetHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.homeTeam)} | Full Time</div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${homeCSYes ? "fav" : ""}">
            <span class="bp-odd-label">Yes</span>
            <span class="bp-odd-val">${homeCSYes ? "🔥 " : ""}${pHomeCS > 0 ? (1 / pHomeCS).toFixed(2) : "—"}</span>
          </div>
          <div class="bp-odd-btn ${!homeCSYes ? "fav" : ""}">
            <span class="bp-odd-label">No</span>
            <span class="bp-odd-val">${!homeCSYes ? "🔥 " : ""}${pHomeCSNo > 0 ? (1 / pHomeCSNo).toFixed(2) : "—"}</span>
          </div>
        </div>
      </div>
      <div class="bp-section">
        <div class="bp-section-title">∧ Clean Sheet | ${escapeHtml(p.awayTeam)} | Full Time</div>
        <div class="bp-odds-row two-col">
          <div class="bp-odd-btn ${awayCSYes ? "fav" : ""}">
            <span class="bp-odd-label">Yes</span>
            <span class="bp-odd-val">${awayCSYes ? "🔥 " : ""}${pAwayCS > 0 ? (1 / pAwayCS).toFixed(2) : "—"}</span>
          </div>
          <div class="bp-odd-btn ${!awayCSYes ? "fav" : ""}">
            <span class="bp-odd-label">No</span>
            <span class="bp-odd-val">${!awayCSYes ? "🔥 " : ""}${pAwayCSNo > 0 ? (1 / pAwayCSNo).toFixed(2) : "—"}</span>
          </div>
        </div>
      </div>
    `;
  }

  // ---- Correct Score ----
  let correctScoresHtml = "";
  if (stats) {
    const scores = [];
    const mg = stats.maxGoals;
    for (let k = 0; k <= mg; k++) {
      for (let h = 0; h <= mg; h++) {
        scores.push({ k, h, p: stats.matrix[k][h] });
      }
    }
    scores.sort((a, b) => b.p - a.p);
    const top = scores.slice(0, 15);
    const topScore = top[0];

    correctScoresHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Correct Score | Full Time</div>
        <div class="bp-score-grid">
          ${top.map(s => {
            const isTop = topScore && s.k === topScore.k && s.h === topScore.h;
            return `
              <div class="bp-odd-btn ${isTop ? "fav" : ""}">
                <span class="bp-odd-label">${isTop ? "🔥 " : ""}${s.k}-${s.h}</span>
                <span class="bp-odd-val">${s.p > 0 ? (1 / s.p).toFixed(2) : "—"}</span>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    `;
  }

  // ---- Multiscores ----
  let multiscoresHtml = "";
  if (stats) {
    const groups = [
      { label: "1-0, 2-0 or 3-0", scores: [[1, 0], [2, 0], [3, 0]] },
      { label: "0-1, 0-2 or 0-3", scores: [[0, 1], [0, 2], [0, 3]] },
      { label: "2-1, 3-1 or 4-1", scores: [[2, 1], [3, 1], [4, 1]] },
      { label: "1-2, 1-3 or 1-4", scores: [[1, 2], [1, 3], [1, 4]] },
      { label: "1-1, 2-2 or 3-3", scores: [[1, 1], [2, 2], [3, 3]] },
    ];
    const withProbs = groups.map(g => {
      const p = g.scores.reduce((sum, [k, h]) => sum + (stats.matrix[k]?.[h] || 0), 0);
      return { ...g, p };
    });
    const topGroup = withProbs.reduce((a, b) => (a.p >= b.p ? a : b), withProbs[0]);

    multiscoresHtml = `
      <div class="bp-section">
        <div class="bp-section-title">∧ Multiscores | Full Time</div>
        <div class="bp-score-grid">
          ${withProbs.map(g => {
            const isTop = topGroup && g.label === topGroup.label;
            return `
              <div class="bp-odd-btn ${isTop ? "fav" : ""}">
                <span class="bp-odd-label">${isTop ? "🔥 " : ""}${g.label}</span>
                <span class="bp-odd-val">${g.p > 0 ? (1 / g.p).toFixed(2) : "—"}</span>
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