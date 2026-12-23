// ============================================================
// Results page — shows Predicted Score vs Final Score with
// ✓ / ✗ marks and color matching. Groups by league.
// ============================================================

import { subscribeResults, subscribePredictions } from "./data-store.js";
import { fmtDate } from "./lib.js";

let allResults = [];
let allPredictions = [];
let resultsLeagueFilter = "";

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

subscribeResults(results => {
  allResults = results;
  populateLeagueFilter();
  renderResults();
});

subscribePredictions(preds => {
  allPredictions = preds;
  renderResults();
});

document.addEventListener("DOMContentLoaded", () => {
  const sel = document.getElementById("resultsLeague");
  if (sel) sel.addEventListener("change", e => {
    resultsLeagueFilter = e.target.value;
    renderResults();
  });
});

function populateLeagueFilter() {
  const sel = document.getElementById("resultsLeague");
  if (!sel) return;
  const current = sel.value;
  const leagues = new Set();
  allResults.forEach(r => r.leagueName && leagues.add(r.leagueName));
  sel.innerHTML = '<option value="">All leagues</option>';
  [...leagues].sort().forEach(l => sel.innerHTML += `<option value="${l}">${l}</option>`);
  sel.value = current;
}

function renderResults() {
  const container = document.getElementById("resultsList");
  if (!container) return;

  const filtered = resultsLeagueFilter
    ? allResults.filter(r => r.leagueName === resultsLeagueFilter)
    : allResults;

  const countEl = document.getElementById("resultsCount");
  if (countEl) countEl.textContent = `${filtered.length} match${filtered.length === 1 ? "" : "es"}`;

  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-msg">No results yet.</div>';
    return;
  }

  const predsById = {};
  allPredictions.forEach(p => { predsById[p.id] = p; });

  container.innerHTML = "";

  const byLeague = {};
  filtered.forEach(r => {
    const key = r.leagueName || "Other";
    (byLeague[key] = byLeague[key] || []).push(r);
  });

  Object.keys(byLeague).sort().forEach(league => {
    const section = document.createElement("div");
    section.className = "results-group";
    const h = document.createElement("h3");
    h.className = "results-group-title";
    h.textContent = league;
    section.appendChild(h);
    const ul = document.createElement("ul");
    ul.className = "results-list-ul";
    byLeague[league].forEach(r => ul.appendChild(renderResultRow(r, predsById[r.id])));
    section.appendChild(ul);
    container.appendChild(section);
  });
}

function renderResultRow(r, pred) {
  const kickoff = toDate(r.kickoff);
  const finalH = r.homeGoals;
  const finalA = r.awayGoals;
  const finalScore = `${finalH}-${finalA}`;

  let predScore = null;
  let predHomeProb = null, predDrawProb = null, predAwayProb = null;
  if (pred) {
    predScore = pred.topScoreline || null;
    predHomeProb = pred.probHome;
    predDrawProb = pred.probDraw;
    predAwayProb = pred.probAway;
  }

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

  let finalCls = "rp-final";
  let predCls = "rp-pred";
  let markHtml = "";

  if (exactMatch) {
    finalCls += " rp-exact";
    predCls += " rp-exact";
    markHtml = '<span class="rp-mark rp-mark-ok">✓</span>';
  } else if (outcomeMatch) {
    finalCls += " rp-outcome";
    predCls += " rp-outcome-neutral";
    markHtml = '<span class="rp-mark rp-mark-ok">✓</span>';
  } else if (predScore) {
    finalCls += " rp-miss";
    markHtml = '<span class="rp-mark rp-mark-miss">✗</span>';
  }

  const li = document.createElement("li");
  li.className = "rp-row";
  li.innerHTML = `
    <div class="rp-date">${fmtDate(kickoff)}</div>
    <div class="rp-body">
      <div class="rp-teams">
        <span class="rp-team ${finalH > finalA ? "rp-winner" : ""}">${escapeHtml(r.homeTeam)}</span>
        <span class="${finalCls}">${finalH} – ${finalA}</span>
        <span class="rp-team ${finalA > finalH ? "rp-winner" : ""}">${escapeHtml(r.awayTeam)}</span>
      </div>
      <div class="rp-pred-line">
        ${markHtml}
        <span class="rp-pred-label">Predicted:</span>
        ${predScore ? `<span class="${predCls}">${predScore}</span>` : '<span class="rp-pred-empty">—</span>'}
        ${predHomeProb != null ? `<span class="rp-probs">H/D/A ${(predHomeProb * 100).toFixed(0)}/${(predDrawProb * 100).toFixed(0)}/${(predAwayProb * 100).toFixed(0)}</span>` : ""}
      </div>
    </div>
  `;
  return li;
}