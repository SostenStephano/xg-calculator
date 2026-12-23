import { subscribePredictions, subscribeClosingOdds } from "./data-store.js";
import {
  computeStats, buildTips, stars, confidenceClass,
  fmtDate, fmtTime, renderScoreMatrixTable,
  compareToMarket, findValueBet, findMarketFavourite
} from "./lib.js";

// ═══════════ ROUTER ═══════════
const PAGES = ["fixtures", "accumulator", "results", "accuracy", "custom-leagues", "custom"];
function getCurrentPage() {
  const h = (location.hash || "").replace(/^#/, "");
  return PAGES.includes(h) ? h : "fixtures";
}
function showPage(name) {
  document.querySelectorAll(".page").forEach(el => el.classList.toggle("hidden", el.id !== `page-${name}`));
  document.querySelectorAll(".nav-links a").forEach(a => a.classList.toggle("active", a.dataset.page === name));
  const links = document.getElementById("navLinks");
  const toggle = document.getElementById("navToggle");
  if (links) links.classList.remove("open");
  if (toggle) toggle.classList.remove("open");
}
window.addEventListener("hashchange", () => showPage(getCurrentPage()));
document.addEventListener("DOMContentLoaded", () => {
  if (!location.hash) location.hash = "#fixtures";
  showPage(getCurrentPage());
  const toggle = document.getElementById("navToggle");
  if (toggle) toggle.addEventListener("click", () => {
    document.getElementById("navLinks").classList.toggle("open");
    toggle.classList.toggle("open");
  });
});

// ═══════════ FIXTURES ═══════════
let allPredictions = [];
let fixturesLeagueFilter = "";
let fixturesSortMode = "kickoff";
let fixturesTimeFilter = "upcoming";
let expandedIds = new Set();
let closingOddsByFixture = {};

subscribePredictions(predictions => {
  allPredictions = predictions;

  const sel = document.getElementById("fixturesLeague");
  if (sel) {
    const current = sel.value;
    const leagues = new Set();
    allPredictions.forEach(p => p.leagueName && leagues.add(p.leagueName));
    sel.innerHTML = '<option value="">All leagues</option>';
    [...leagues].sort().forEach(l => sel.innerHTML += `<option value="${l}">${l}</option>`);
    sel.value = current;
  }
  renderFixtures();
});

subscribeClosingOdds(odds => {
  closingOddsByFixture = odds;
  renderFixtures();
});

document.addEventListener("DOMContentLoaded", () => {
  const sel = document.getElementById("fixturesLeague");
  if (sel) sel.addEventListener("change", e => { fixturesLeagueFilter = e.target.value; renderFixtures(); });

  const sortSel = document.getElementById("fixturesSort");
  if (sortSel) sortSel.addEventListener("change", e => { fixturesSortMode = e.target.value; renderFixtures(); });

  const timeSel = document.getElementById("fixturesTime");
  if (timeSel) timeSel.addEventListener("change", e => { fixturesTimeFilter = e.target.value; renderFixtures(); });
});

function getConfidence(p) {
  if (typeof p.confidence === "number") {
    return { score: p.confidence, level: p.confidenceLevel || "low" };
  }
  if (typeof p.probHome === "number" && typeof p.probDraw === "number" && typeof p.probAway === "number") {
    const maxP = Math.max(p.probHome, p.probDraw, p.probAway);
    const raw = ((maxP - 1/3) / (2/3)) * 100;
    const score = Math.max(0, Math.min(90, Math.round(raw)));
    const level = score >= 65 ? "high" : score >= 40 ? "medium" : "low";
    return { score, level };
  }
  const topP = p.topScorelineProb || 0;
  const score = Math.min(70, Math.round(Math.min(topP / 0.25, 1) * 100));
  const level = score >= 55 ? "high" : score >= 30 ? "medium" : "low";
  return { score, level };
}

function isAbnormalXg(p) {
  const h = p.xgHome, a = p.xgAway;
  if (h == null || a == null) return true;
  if (!Number.isFinite(h) || !Number.isFinite(a)) return true;
  if (h <= 0.15 || a <= 0.15) return true;
  if (h > 4.0 || a > 4.0) return true;
  return false;
}

function isToday(kickoffDate) {
  const now = new Date();
  return kickoffDate.getFullYear() === now.getFullYear()
    && kickoffDate.getMonth() === now.getMonth()
    && kickoffDate.getDate() === now.getDate();
}

function renderFixtures() {
  const container = document.getElementById("fixturesList");
  if (!container) return;

  const now = Date.now();

  let filtered = fixturesLeagueFilter
    ? allPredictions.filter(p => p.leagueName === fixturesLeagueFilter)
    : [...allPredictions];

  if (fixturesTimeFilter === "upcoming") {
    filtered = filtered.filter(p => {
      const k = p.kickoff?.toDate ? p.kickoff.toDate() : new Date(p.kickoff || 0);
      return k.getTime() >= now - 2 * 3600 * 1000;
    });
  } else if (fixturesTimeFilter === "today") {
    filtered = filtered.filter(p => {
      const k = p.kickoff?.toDate ? p.kickoff.toDate() : new Date(p.kickoff || 0);
      return isToday(k);
    });
  }

  if (fixturesSortMode === "confidence") {
    filtered.sort((a, b) => getConfidence(b).score - getConfidence(a).score);
  } else if (fixturesSortMode === "scoreline") {
    filtered.sort((a, b) => (b.topScorelineProb || 0) - (a.topScorelineProb || 0));
  } else {
    filtered.sort((a, b) => {
      const ka = a.kickoff?.toDate ? a.kickoff.toDate() : new Date(a.kickoff || 0);
      const kb = b.kickoff?.toDate ? b.kickoff.toDate() : new Date(b.kickoff || 0);
      return ka - kb;
    });
  }

  const countEl = document.getElementById("fixturesCount");
  if (countEl) countEl.textContent = `${filtered.length} match${filtered.length === 1 ? "" : "es"}`;

  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-msg">No fixtures found for this filter.</div>';
    return;
  }

  container.querySelectorAll(".fixture-card").forEach(card => {
    if (!card.classList.contains("hidden") && card.dataset.fid) expandedIds.add(card.dataset.fid);
  });

  container.innerHTML = "";
  filtered.forEach(p => container.appendChild(renderFixtureCard(p)));

  container.querySelectorAll(".fixture-card").forEach(card => {
    if (expandedIds.has(card.dataset.fid)) {
      const header = card.querySelector(".fixture-header");
      if (header) header.click();
    }
  });
}

function renderFixtureCard(p) {
  const kickoff = p.kickoff?.toDate ? p.kickoff.toDate() : new Date(p.kickoff || 0);
  const conf = getConfidence(p);
  const abnormal = isAbnormalXg(p);
  const odds = closingOddsByFixture[p.id];
  const fav = odds ? findMarketFavourite(odds.impliedProbs) : null;

  const card = document.createElement("div");
  card.className = "fixture-card conf-" + conf.level + (abnormal ? " conf-abnormal" : "");
  card.dataset.fid = p.id;

  const confBadge = `<span class="conf-badge ${conf.level}">${conf.score}%</span>`;

  let favBadge = "";
  if (fav) {
    const favName = fav.side === "home" ? p.homeTeam
      : fav.side === "away" ? p.awayTeam : "Draw";
    const short = favName.length > 14 ? favName.slice(0, 12) + "…" : favName;
    favBadge = `<span class="fav-badge" title="Bookmaker favourite">💹 ${escapeHtml(short)} ${(fav.prob * 100).toFixed(0)}%</span>`;
  }

  const xgInline = (p.xgHome != null && p.xgAway != null)
    ? `<span class="fixture-xg-inline${abnormal ? " abnormal" : ""}">xG ${p.xgHome.toFixed(2)}–${p.xgAway.toFixed(2)}</span>`
    : "";

  card.innerHTML = `
    <div class="fixture-header">
      <div class="fixture-teams">
        <span class="fixture-team home">${escapeHtml(p.homeTeam)}</span>
        <span class="fixture-vs">vs</span>
        <span class="fixture-team away">${escapeHtml(p.awayTeam)}</span>
        ${xgInline}
      </div>
      <div class="fixture-meta">
        ${confBadge}
        ${favBadge}
        <span class="fixture-league${p.source === "custom" ? " custom-league" : ""}">${escapeHtml(p.leagueName || "")}</span>
        <span class="fixture-date">${fmtDate(kickoff)} · ${fmtTime(kickoff)}</span>
        <span class="chevron">▼</span>
      </div>
    </div>
    <div class="fixture-body hidden"></div>
  `;

  card.querySelector(".fixture-header").addEventListener("click", () => {
    const body = card.querySelector(".fixture-body");
    const chev = card.querySelector(".chevron");
    const opening = body.classList.contains("hidden");
    if (opening && !body.dataset.rendered) {
      body.innerHTML = renderFixtureDetails(p, conf);
      body.dataset.rendered = "1";
    }
    body.classList.toggle("hidden", !opening);
    chev.classList.toggle("open", opening);
  });

  return card;
}

function renderMarketSection(p, stats, odds) {
  if (!odds) return "";
  const modelProbs = { pH: stats.pH, pD: stats.pD, pA: stats.pA };
  const diffs = compareToMarket(modelProbs, odds.impliedProbs);
  const valueBet = findValueBet(modelProbs, odds.impliedProbs, 10);

  const fmtPct = (x) => (x * 100).toFixed(1) + "%";
  const fmtDiff = (x) => (x >= 0 ? "+" : "") + x.toFixed(1) + "pp";
  const diffCls = (x) => Math.abs(x) >= 20 ? "diff-large" : Math.abs(x) >= 5 ? "diff-med" : "";

  const row = (label, teamName, modelVal, marketVal, diffVal) => `
    <div class="market-col">
      <div class="market-label">${label}</div>
      <div class="market-row">
        <div class="m-name">${escapeHtml(teamName)}</div>
        <div class="market-stats">
          <div class="market-stat">
            <div class="market-stat-label">Model</div>
            <div class="market-stat-value model">${fmtPct(modelVal)}</div>
          </div>
          <div class="market-stat">
            <div class="market-stat-label">Market</div>
            <div class="market-stat-value market">${fmtPct(marketVal)}</div>
          </div>
          <div class="market-stat">
            <div class="market-stat-label">Diff</div>
            <div class="market-stat-value diff ${diffCls(diffVal)}">${fmtDiff(diffVal)}</div>
          </div>
        </div>
      </div>
    </div>
  `;

  return `
    <div class="market-section">
      <h3 class="section-title">
        💰 Market Comparison
        <span class="tip-hint">(${escapeHtml(odds.bookmaker)}, margin removed)</span>
      </h3>
      <p class="market-subtitle">
        <b>Model</b> = your xG Poisson prediction · <b>Market</b> = bookmaker implied probability · <b>Diff</b> = Model − Market
      </p>
      <div class="market-grid">
        ${row("Home", p.homeTeam, modelProbs.pH, odds.impliedProbs.home, diffs.home)}
        ${row("Draw", "Draw", modelProbs.pD, odds.impliedProbs.draw, diffs.draw)}
        ${row("Away", p.awayTeam, modelProbs.pA, odds.impliedProbs.away, diffs.away)}
      </div>
      ${valueBet ? `
        <div class="value-bet-banner">
          ⚡ <b>Possible value:</b> ${
            valueBet.side === "home" ? escapeHtml(p.homeTeam)
            : valueBet.side === "away" ? escapeHtml(p.awayTeam)
            : "Draw"
          } — model ${valueBet.edge.toFixed(1)}pp higher than market
        </div>` : ""}
      ${Math.max(Math.abs(diffs.home), Math.abs(diffs.draw), Math.abs(diffs.away)) > 25 ? `
        <div class="data-warning-banner">
          ⚠️ <b>Large model-market gap (&gt;25pp).</b> This usually means the stored xG for this match is outdated or incorrect, not a real value edge.
        </div>` : ""}
    </div>
  `;
}

function renderFixtureDetails(p, conf) {
  const stats = computeStats(p.xgHome, p.xgAway);
  const tips = buildTips(stats);
  const abnormal = isAbnormalXg(p);

  const hPct = (stats.pH * 100).toFixed(1);
  const dPct = (stats.pD * 100).toFixed(1);
  const aPct = (stats.pA * 100).toFixed(1);

  const outcomeHtml = `
    <div class="outcome-bar">
      <div class="outcome home-win"><div class="pct">${hPct}%</div><div class="lbl">${escapeHtml(p.homeTeam)}</div></div>
      <div class="outcome draw"><div class="pct">${dPct}%</div><div class="lbl">Draw</div></div>
      <div class="outcome away-win"><div class="pct">${aPct}%</div><div class="lbl">${escapeHtml(p.awayTeam)}</div></div>
    </div>`;

  const top5Html = stats.top5.map((s, i) => `
    <li class="${i === 0 ? "top-1" : ""}">
      <span class="rank">${i + 1}</span>
      <span class="scoreline">${s.k} – ${s.h}<span class="team">${escapeHtml(p.homeTeam)} vs ${escapeHtml(p.awayTeam)}</span></span>
      <span class="prob">${(s.p * 100).toFixed(2)}%</span>
    </li>`).join("");

  const matrixHtml = renderScoreMatrixTable(stats.matrix, stats.maxGoals);

  const tipsHtml = tips.length
    ? tips.map(t => `
      <div class="tip ${confidenceClass(t.p)}">
        <div class="tip-stars">${stars(t.p)}</div>
        <div class="tip-label">${t.icon} ${t.label}</div>
        <div class="tip-prob">${(t.p * 100).toFixed(0)}%</div>
      </div>`).join("")
    : '<div class="empty-msg" style="font-size:0.8rem;">No tips compatible with all top 5 scorelines.</div>';

  const confLabel = conf.level === "high" ? "High confidence" : conf.level === "medium" ? "Medium confidence" : "Low confidence";

  const odds = closingOddsByFixture[p.id];
  const marketHtml = renderMarketSection(p, stats, odds);

  const abnormalBanner = abnormal ? `
    <div class="data-warning-banner" style="margin-top:12px;">
      ⚠️ <b>Unusual xG data</b> (${p.xgHome.toFixed(2)} – ${p.xgAway.toFixed(2)}). Predictions for this match may be unreliable.
    </div>` : "";

  return `
    <div class="conf-banner ${conf.level}">
      <span class="conf-dot"></span>
      <b>${confLabel}</b> · Score ${conf.score}/100
    </div>
    ${abnormalBanner}

    <div class="xg-display" style="margin-top:12px;">
      <div class="xg-team home"><div class="name">${escapeHtml(p.homeTeam)}</div><div class="xg-val">${p.xgHome.toFixed(2)}</div><div class="goals-label">expected goals</div></div>
      <div class="xg-vs">VS</div>
      <div class="xg-team away"><div class="name">${escapeHtml(p.awayTeam)}</div><div class="xg-val">${p.xgAway.toFixed(2)}</div><div class="goals-label">expected goals</div></div>
    </div>

    <div class="cols-2" style="margin-top: 20px;">
      <div>
        <h3 class="section-title">Outcome Probabilities</h3>
        ${outcomeHtml}
        <h3 class="section-title" style="margin-top:20px;">🏆 Top 5 Most Likely Scorelines</h3>
        <ul class="top-list">${top5Html}</ul>
      </div>
      <div>
        <h3 class="section-title">Score Probability Matrix (%)</h3>
        <p class="matrix-hint">Rows = Home goals, Columns = Away goals.</p>
        <div style="overflow-x:auto;"><table class="score-matrix">${matrixHtml}</table></div>
      </div>
    </div>

    <div class="pred-section" style="margin-top:24px;">
      <h3 class="section-title">💡 Betting Tips <span class="tip-hint">(never contradict the top 5 scorelines)</span></h3>
      <div class="tips-grid">${tipsHtml}</div>
    </div>

    ${marketHtml}
  `;
}

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}