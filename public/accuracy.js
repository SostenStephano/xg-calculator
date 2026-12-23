// ============================================================
// Accuracy page
// - Reads /accuracy (all graded matches from sync)
// - Multi-market: 1X2, DC, O/U 2.5, BTTS, Exact Score
// - Recently Graded = newest first by gradedAt (= match kickoff)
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

function gradeMarkets(d) {
  const p = d.predicted || {};
  const a = d.actual || {};
  const g = d.graded || {};

  // Prefer stored graded fields when present; otherwise compute
  let outcomeCorrect = g.outcomeCorrect;
  let dcCorrect = g.dcCorrect;
  let ouCorrect = g.ouCorrect;
  let bttsCorrect = g.bttsCorrect;
  let exact = g.scorelineCorrect;

  if (outcomeCorrect == null && p.probHome != null) {
    const actualOutcome = a.homeGoals > a.awayGoals ? "H" : a.homeGoals < a.awayGoals ? "A" : "D";
    let po = "D";
    if (p.probHome >= p.probDraw && p.probHome >= p.probAway) po = "H";
    else if (p.probAway >= p.probDraw) po = "A";
    outcomeCorrect = po === actualOutcome;
  }
  if (dcCorrect == null && p.probHome != null) {
    const actualOutcome = a.homeGoals > a.awayGoals ? "H" : a.homeGoals < a.awayGoals ? "A" : "D";
    const dc1X = p.probHome + p.probDraw, dcX2 = p.probDraw + p.probAway, dc12 = p.probHome + p.probAway;
    let dcPred = "1X";
    if (dcX2 > dc1X && dcX2 >= dc12) dcPred = "X2";
    else if (dc12 > dc1X && dc12 > dcX2) dcPred = "12";
    dcCorrect =
      (dcPred === "1X" && (actualOutcome === "H" || actualOutcome === "D")) ||
      (dcPred === "X2" && (actualOutcome === "A" || actualOutcome === "D")) ||
      (dcPred === "12" && (actualOutcome === "H" || actualOutcome === "A"));
  }
  if (ouCorrect == null && p.topScoreline) {
    const [ph, pa] = p.topScoreline.split("-").map(Number);
    const predOver = (ph + pa) > 2.5;
    const actualOver = (a.homeGoals + a.awayGoals) > 2.5;
    ouCorrect = predOver === actualOver;
  }
  if (bttsCorrect == null && p.topScoreline) {
    const [ph, pa] = p.topScoreline.split("-").map(Number);
    const predYes = ph > 0 && pa > 0;
    const actualYes = a.homeGoals > 0 && a.awayGoals > 0;
    bttsCorrect = predYes === actualYes;
  }
  if (exact == null && p.topScoreline) {
    exact = p.topScoreline === `${a.homeGoals}-${a.awayGoals}`;
  }

  return { outcomeCorrect: !!outcomeCorrect, dcCorrect: !!dcCorrect, ouCorrect: !!ouCorrect, bttsCorrect: !!bttsCorrect, exact: !!exact };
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

  // Show all graded matches (skip legacy backtest docs)
  const docs = allAccuracy.filter(d => d.predicted && d.actual && d.source !== "backtest");

  const totals = { n: docs.length, outcome: 0, dc: 0, ou: 0, btts: 0, exact: 0, brier: 0, logLoss: 0 };
  const byLeague = {};

  for (const d of docs) {
    const m = gradeMarkets(d);
    if (m.outcomeCorrect) totals.outcome++;
    if (m.dcCorrect) totals.dc++;
    if (m.ouCorrect) totals.ou++;
    if (m.bttsCorrect) totals.btts++;
    if (m.exact) totals.exact++;
    totals.brier += d.graded?.brierScore || 0;
    totals.logLoss += d.graded?.logLoss || 0;

    const key = d.leagueName || "Unknown";
    if (!byLeague[key]) byLeague[key] = { leagueName: key, total: 0, outcome: 0, dc: 0, ou: 0, btts: 0, exact: 0, brier: 0 };
    const L = byLeague[key];
    L.total++;
    if (m.outcomeCorrect) L.outcome++;
    if (m.dcCorrect) L.dc++;
    if (m.ouCorrect) L.ou++;
    if (m.bttsCorrect) L.btts++;
    if (m.exact) L.exact++;
    L.brier += d.graded?.brierScore || 0;
  }

  card.classList.remove("hidden");
  const n = totals.n || 1;

  document.getElementById("accTotal").textContent = totals.n;
  document.getElementById("accOutcome").textContent = ((totals.outcome / n) * 100).toFixed(1) + "%";
  document.getElementById("accScoreline").textContent = ((totals.exact / n) * 100).toFixed(1) + "%";
  document.getElementById("accBrier").textContent = (totals.brier / n).toFixed(4);
  document.getElementById("accLogLoss").textContent = (totals.logLoss / n).toFixed(4);

  let extraBox = document.getElementById("accExtraMarkets");
  if (!extraBox) {
    extraBox = document.createElement("div");
    extraBox.className = "stat-row";
    extraBox.id = "accExtraMarkets";
    extraBox.innerHTML = `<span class="label">Double Chance / O/U 2.5 / BTTS</span><span class="value" id="accExtraVals">—</span>`;
    document.getElementById("accOutcome").parentElement.parentElement.appendChild(extraBox);
  }
  document.getElementById("accExtraVals").textContent =
    `${((totals.dc / n) * 100).toFixed(1)}% / ${((totals.ou / n) * 100).toFixed(1)}% / ${((totals.btts / n) * 100).toFixed(1)}%`;

  // Per-league table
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

  // Recently Graded — newest first by gradedAt (= match kickoff)
  const recent = [...docs].sort((a, b) => toDateSafe(b.gradedAt) - toDateSafe(a.gradedAt)).slice(0, 20);

  gradedCard.classList.remove("hidden");
  gradedList.innerHTML = "";

  if (recent.length === 0) {
    gradedList.innerHTML = '<li style="grid-template-columns:1fr; text-align:center; color:#64748b;">No graded predictions yet.</li>';
    return;
  }

  for (const d of recent) {
    const p = d.predicted;
    const a = d.actual;
    const m = gradeMarkets(d);
    const kickoff = toDateSafe(d.kickoff);
    const icon = m.exact ? "🎯" : m.outcomeCorrect ? "✅" : "❌";

    const chips = [
      `<span class="acc-chip ${m.outcomeCorrect ? "ok" : "miss"}">1X2 ${m.outcomeCorrect ? "✓" : "✗"}</span>`,
      `<span class="acc-chip ${m.dcCorrect ? "ok" : "miss"}">DC ${m.dcCorrect ? "✓" : "✗"}</span>`,
      `<span class="acc-chip ${m.ouCorrect ? "ok" : "miss"}">O/U 2.5 ${m.ouCorrect ? "✓" : "✗"}</span>`,
      `<span class="acc-chip ${m.bttsCorrect ? "ok" : "miss"}">BTTS ${m.bttsCorrect ? "✓" : "✗"}</span>`,
    ].join("");

    const li = document.createElement("li");
    if (m.exact || m.outcomeCorrect) li.className = "top-1";
    li.innerHTML = `
      <span class="rank">${icon}<br><small>${kickoff.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</small></span>
      <span class="scoreline">
        ${escapeHtml(d.homeTeam || "")} <b>${a.homeGoals}–${a.awayGoals}</b> ${escapeHtml(d.awayTeam || "")}
        <span class="team">${escapeHtml(d.leagueName || "")} · Predicted ${p.topScoreline || "?"} · xG ${(p.xgHome || 0).toFixed(2)}–${(p.xgAway || 0).toFixed(2)}</span>
        <span class="acc-chips">${chips}</span>
      </span>
      <span class="prob">Brier ${(d.graded?.brierScore || 0).toFixed(3)}</span>
    `;
    gradedList.appendChild(li);
  }
}