// ============================================================
// Accuracy page
// - Overall stats + per-league breakdown
// - Includes 1X2, Double Chance, Over/Under 2.5, BTTS
// - Recently graded matches (live-graded only, newest first)
// ============================================================

import { subscribeAccuracy } from "./data-store.js";

let allAccuracy = [];

function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function toDateSafe(t) {
  if (!t) return new Date(0);
  if (typeof t.toDate === "function") return t.toDate();
  if (typeof t === "number") return new Date(t);
  if (typeof t === "string") return new Date(t);
  if (t instanceof Date) return t;
  return new Date(0);
}

function outcomeOf(h, a) { return h > a ? "H" : h < a ? "A" : "D"; }

// Multi-market grading: 1X2, Double Chance, O/U 2.5, BTTS
function gradeMarkets(actualH, actualA, predicted) {
  const actualOutcome = outcomeOf(actualH, actualA);
  const pH = predicted.probHome ?? 0;
  const pD = predicted.probDraw ?? 0;
  const pA = predicted.probAway ?? 0;

  // 1X2 — use stored topScoreline's outcome or argmax of probabilities
  let predictedOutcome = null;
  if (predicted.topScoreline) {
    const [ph, pa] = predicted.topScoreline.split("-").map(Number);
    predictedOutcome = ph > pa ? "H" : ph < pa ? "A" : "D";
  } else {
    predictedOutcome = (pH >= pD && pH >= pA) ? "H" : (pA >= pD ? "A" : "D");
  }
  const outcomeCorrect = predictedOutcome === actualOutcome;

  // Double Chance — predicted pick = argmax of DC options
  const dc1X = pH + pD, dcX2 = pD + pA, dc12 = pH + pA;
  let dcPred = "1X";
  if (dcX2 > Math.max(dc1X, dc12)) dcPred = "X2";
  else if (dc12 > Math.max(dc1X, dcX2)) dcPred = "12";
  const dcActualHit =
    (dcPred === "1X" && (actualOutcome === "H" || actualOutcome === "D")) ||
    (dcPred === "X2" && (actualOutcome === "A" || actualOutcome === "D")) ||
    (dcPred === "12" && (actualOutcome === "H" || actualOutcome === "A"));
  const dcCorrect = dcActualHit;

  // O/U 2.5 — predicted Over if sum of topScoreline > 2.5, else Under
  let ouPred = null;
  if (predicted.topScoreline) {
    const [ph, pa] = predicted.topScoreline.split("-").map(Number);
    ouPred = (ph + pa) > 2.5 ? "O25" : "U25";
  }
  const actualTotal = actualH + actualA;
  const ouActualHit = ouPred === "O25" ? actualTotal > 2.5 : ouPred === "U25" ? actualTotal < 2.5 : null;
  const ouCorrect = ouPred ? ouActualHit : null;

  // BTTS — predicted Yes if topScoreline has both > 0
  let bttsPred = null;
  if (predicted.topScoreline) {
    const [ph, pa] = predicted.topScoreline.split("-").map(Number);
    bttsPred = (ph > 0 && pa > 0) ? "Y" : "N";
  }
  const actualBTTS = actualH > 0 && actualA > 0;
  const bttsCorrect = bttsPred ? (bttsPred === "Y") === actualBTTS : null;

  // Exact scoreline
  const exactScore = predicted.topScoreline === `${actualH}-${actualA}`;

  return { outcomeCorrect, dcCorrect, ouCorrect, bttsCorrect, exactScore, predictedOutcome, dcPred, ouPred, bttsPred };
}

subscribeAccuracy(docs => {
  allAccuracy = docs;
  renderAccuracy();
});

function renderAccuracy() {
  const card = document.getElementById("accuracyCard");
  const gradedCard = document.getElementById("gradedCard");
  const tbody = document.querySelector("#accuracyTable tbody");
  const gradedList = document.getElementById("gradedList");
  if (!card || !gradedCard || !tbody || !gradedList) return;

  // Filter out backtest docs to focus on real graded predictions
  // (keep docs that came from live grading — usually source !== "backtest")
  const liveDocs = allAccuracy.filter(d => d.source !== "backtest" && d.predicted && d.actual);

  // ---- Overall metrics (over all live docs) ----
  const totals = {
    n: liveDocs.length,
    outcome: 0, dc: 0, ou: 0, btts: 0, exact: 0,
    brier: 0, logLoss: 0,
  };

  // Per-league aggregation
  const byLeague = {};

  for (const d of liveDocs) {
    const m = gradeMarkets(d.actual.homeGoals, d.actual.awayGoals, d.predicted);
    totals.n = totals.n; // no-op
    if (m.outcomeCorrect) totals.outcome++;
    if (m.dcCorrect) totals.dc++;
    if (m.ouCorrect) totals.ou++;
    if (m.bttsCorrect) totals.btts++;
    if (m.exactScore) totals.exact++;
    totals.brier += d.graded?.brierScore || 0;
    totals.logLoss += d.graded?.logLoss || 0;

    const key = d.leagueName || "Unknown";
    if (!byLeague[key]) byLeague[key] = {
      leagueName: key, total: 0, outcome: 0, dc: 0, ou: 0, btts: 0, exact: 0, brier: 0
    };
    const L = byLeague[key];
    L.total++;
    if (m.outcomeCorrect) L.outcome++;
    if (m.dcCorrect) L.dc++;
    if (m.ouCorrect) L.ou++;
    if (m.bttsCorrect) L.btts++;
    if (m.exactScore) L.exact++;
    L.brier += d.graded?.brierScore || 0;
  }

  card.classList.remove("hidden");

  // Overall stats
  const n = totals.n || 1;
  document.getElementById("accTotal").textContent = totals.n;
  document.getElementById("accOutcome").textContent = ((totals.outcome / n) * 100).toFixed(1) + "%";
  document.getElementById("accScoreline").textContent = ((totals.exact / n) * 100).toFixed(1) + "%";
  document.getElementById("accBrier").textContent = (totals.brier / n).toFixed(4);
  document.getElementById("accLogLoss").textContent = (totals.logLoss / n).toFixed(4);

  // Insert the extra multi-market row stats into the overall card if not present
  let extraBox = document.getElementById("accExtraMarkets");
  if (!extraBox) {
    extraBox = document.createElement("div");
    extraBox.id = "accExtraMarkets";
    extraBox.className = "stat-row";
    extraBox.innerHTML = `<span class="label">Double Chance / O/U 2.5 / BTTS</span><span class="value" id="accExtraVals">—</span>`;
    document.getElementById("accOutcome").parentElement.parentElement.appendChild(extraBox);
  }
  document.getElementById("accExtraVals").textContent =
    `${((totals.dc / n) * 100).toFixed(1)}% / ${((totals.ou / n) * 100).toFixed(1)}% / ${((totals.btts / n) * 100).toFixed(1)}%`;

  // Per-league table with all markets
  tbody.innerHTML = "";
  const leagueList = Object.values(byLeague).sort((a, b) => b.total - a.total);
  for (const l of leagueList) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td class="team-cell">${escapeHtml(l.leagueName)}</td>
      <td>${l.total}</td>
      <td>${((l.outcome / l.total) * 100).toFixed(1)}%</td>
      <td>${((l.exact / l.total) * 100).toFixed(1)}%</td>
      <td>${((l.dc / l.total) * 100).toFixed(1)}%</td>
      <td>${((l.ou / l.total) * 100).toFixed(1)}%</td>
      <td>${((l.btts / l.total) * 100).toFixed(1)}%</td>
      <td>${(l.brier / l.total).toFixed(3)}</td>
    `;
    tbody.appendChild(tr);
  }

  // Update thead to include new columns if not already
  const theadRow = document.querySelector("#accuracyTable thead tr");
  if (theadRow && theadRow.children.length < 8) {
    theadRow.innerHTML = `
      <th style="text-align:left;">League</th>
      <th>N</th>
      <th>1X2 %</th>
      <th>Exact %</th>
      <th>DC %</th>
      <th>O/U 2.5 %</th>
      <th>BTTS %</th>
      <th>Brier</th>
    `;
  }

  // ---- Recently Graded (live only, newest first) ----
  liveDocs.sort((a, b) => toDateSafe(b.gradedAt) - toDateSafe(a.gradedAt));
  const recent = liveDocs.slice(0, 15);

  gradedCard.classList.remove("hidden");
  gradedList.innerHTML = "";

  if (recent.length === 0) {
    gradedList.innerHTML = '<li style="grid-template-columns:1fr; text-align:center; color:#64748b;">No live-graded predictions yet.</li>';
    return;
  }

  for (const d of recent) {
    const p = d.predicted;
    const a = d.actual;
    const g = gradeMarkets(a.homeGoals, a.awayGoals, p);
    const kickoff = toDateSafe(d.kickoff);

    const icon = g.exactScore ? "🎯" : g.outcomeCorrect ? "✅" : "❌";
    const li = document.createElement("li");
    if (g.exactScore || g.outcomeCorrect) li.className = "top-1";

    const marketChips = [
      `<span class="acc-chip ${g.outcomeCorrect ? "ok" : "miss"}">1X2 ${g.outcomeCorrect ? "✓" : "✗"}</span>`,
      `<span class="acc-chip ${g.dcCorrect ? "ok" : "miss"}">DC ${g.dcCorrect ? "✓" : "✗"}</span>`,
      `<span class="acc-chip ${g.ouCorrect ? "ok" : "miss"}">O/U 2.5 ${g.ouCorrect ? "✓" : "✗"}</span>`,
      `<span class="acc-chip ${g.bttsCorrect ? "ok" : "miss"}">BTTS ${g.bttsCorrect ? "✓" : "✗"}</span>`,
    ].join("");

    li.innerHTML = `
      <span class="rank">${icon}<br><small>${kickoff.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</small></span>
      <span class="scoreline">
        ${escapeHtml(d.homeTeam || "")} <b>${a.homeGoals}–${a.awayGoals}</b> ${escapeHtml(d.awayTeam || "")}
        <span class="team">${escapeHtml(d.leagueName || "")} · Predicted ${p.topScoreline || "?"} · xG ${(p.xgHome || 0).toFixed(2)}–${(p.xgAway || 0).toFixed(2)}</span>
        <span class="acc-chips">${marketChips}</span>
      </span>
      <span class="prob">Brier ${(d.graded?.brierScore || 0).toFixed(3)}</span>
    `;
    gradedList.appendChild(li);
  }
}