// ============================================================
// Accumulator (Virtual Bets) — displays the auto-picked 2-leg slips
// - Active slips: current 2-leg bets
// - History: settled slips with W/L markers
// - ROI stats: staked, returned, profit, win rate, streak
// ============================================================

import { db, collection, query, orderBy, limit, onSnapshot } from "./firebase-config.js";

let slipsCache = [];
let statsCache = null;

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

function fmtDate(d) {
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}
function fmtTime(d) {
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function selectionLabel(s) {
  if (s === "1") return "Home Win";
  if (s === "X") return "Draw";
  if (s === "2") return "Away Win";
  return s;
}

// ---------- Listeners ----------
const slipsQuery = query(collection(db, "virtualBets"), orderBy("placedAt", "desc"), limit(50));
onSnapshot(slipsQuery, snap => {
  slipsCache = [];
  snap.forEach(d => slipsCache.push({ id: d.id, ...d.data() }));
  renderAccumulator();
}, err => console.error("slips listener:", err.message));

onSnapshot(db.collection("virtualBetsStats").doc("current"), docSnap => {
  statsCache = docSnap.exists ? docSnap.data() : null;
  renderAccumulator();
});

// ---------- Render ----------
function renderAccumulator() {
  const summary = document.getElementById("accSummary");
  const slipEl = document.getElementById("accSlip");
  const historyEl = document.getElementById("accHistory");
  const emptyEl = document.getElementById("accEmpty");
  if (!summary || !slipEl || !historyEl || !emptyEl) return;

  // ---- Stats summary ----
  if (statsCache) {
    const s = statsCache;
    summary.innerHTML = `
      <div class="acc-stat">
        <div class="acc-stat-label">Settled</div>
        <div class="acc-stat-value">${s.totalSettled || 0}</div>
      </div>
      <div class="acc-stat">
        <div class="acc-stat-label">Wins</div>
        <div class="acc-stat-value" style="color:#22c55e;">${s.wins || 0}</div>
      </div>
      <div class="acc-stat">
        <div class="acc-stat-label">Losses</div>
        <div class="acc-stat-value" style="color:#ef4444;">${s.losses || 0}</div>
      </div>
      <div class="acc-stat">
        <div class="acc-stat-label">Staked</div>
        <div class="acc-stat-value">${(s.totalStaked || 0).toFixed(0)}</div>
      </div>
      <div class="acc-stat">
        <div class="acc-stat-label">Net Profit</div>
        <div class="acc-stat-value" style="color:${(s.netProfit || 0) >= 0 ? '#22c55e' : '#ef4444'};">
          ${(s.netProfit || 0) >= 0 ? "+" : ""}${(s.netProfit || 0).toFixed(0)}
        </div>
      </div>
      <div class="acc-stat">
        <div class="acc-stat-label">ROI</div>
        <div class="acc-stat-value" style="color:${(s.roiPercent || 0) >= 0 ? '#22c55e' : '#ef4444'};">
          ${(s.roiPercent || 0) >= 0 ? "+" : ""}${(s.roiPercent || 0).toFixed(1)}%
        </div>
      </div>
      <div class="acc-stat">
        <div class="acc-stat-label">Win Rate</div>
        <div class="acc-stat-value">${(s.winRate || 0).toFixed(1)}%</div>
      </div>
      <div class="acc-stat">
        <div class="acc-stat-label">Streak</div>
        <div class="acc-stat-value">${s.streakType === "W" ? "🔥" : s.streakType === "L" ? "❄️" : "—"} ${s.currentStreak || 0}</div>
      </div>
    `;
  } else {
    summary.innerHTML = "";
  }

  // ---- Active slip ----
  const active = slipsCache.filter(s => s.status === "pending");
  const history = slipsCache.filter(s => s.status !== "pending");

  if (active.length === 0 && history.length === 0) {
    slipEl.innerHTML = "";
    historyEl.innerHTML = "";
    emptyEl.classList.remove("hidden");
    emptyEl.textContent = "No virtual bets placed yet. The system will place a 2-leg slip automatically once there are enough upcoming matches with combined odds ≥ 1.5.";
    return;
  }

  emptyEl.classList.add("hidden");

  // Active slips
  slipEl.innerHTML = active.map(s => renderSlip(s, false)).join("");

  // History
  historyEl.innerHTML = history.slice(0, 10).map(s => renderSlip(s, true)).join("");
}

function renderSlip(slip, settled) {
  const statusIcon = slip.status === "won" ? "✅" : slip.status === "lost" ? "❌" : "⏳";
  const statusColor = slip.status === "won" ? "#22c55e" : slip.status === "lost" ? "#ef4444" : "#fbbf24";
  const statusText = slip.status === "won" ? "WON" : slip.status === "lost" ? "LOST" : "ACTIVE";

  const legsHtml = slip.legs.map((leg, i) => {
    const kickoff = toDate(leg.kickoff);
    const legStatus = leg.settled ? (leg.won ? "✅" : "❌") : "";
    return `
      <div class="acc-leg">
        <div class="acc-leg-num">${i + 1}</div>
        <div class="acc-leg-content">
          <div class="acc-leg-header">
            <span class="acc-leg-icon">⚽</span>
            <span class="acc-leg-match">${escapeHtml(leg.homeTeam)} - ${escapeHtml(leg.awayTeam)}</span>
            ${legStatus}
          </div>
          <div class="acc-leg-detail">
            <span class="acc-leg-market">${escapeHtml(leg.market)} · ${selectionLabel(leg.selection)}</span>
            <span class="acc-leg-odds">${leg.odds.toFixed(2)}</span>
          </div>
          <div class="acc-leg-meta">
            ${escapeHtml(leg.leagueName || "")} · ${fmtDate(kickoff)} ${fmtTime(kickoff)}
            ${leg.actualScore ? ` · Final ${leg.actualScore}` : ""}
          </div>
        </div>
      </div>
    `;
  }).join("");

  const profitText = settled
    ? (slip.profit >= 0 ? `+${slip.profit.toFixed(0)}` : `${slip.profit.toFixed(0)}`)
    : `${slip.potentialWin.toFixed(0)}`;

  return `
    <div class="acc-slip-card acc-slip-${slip.status}">
      <div class="acc-slip-header">
        <div class="acc-slip-status" style="color:${statusColor};">
          ${statusIcon} ${statusText}
        </div>
        <div class="acc-slip-odds">
          <span class="acc-slip-odds-label">Combined odds</span>
          <span class="acc-slip-odds-val">${slip.combinedOdds.toFixed(2)}</span>
        </div>
      </div>

      <div class="acc-slip-legs">${legsHtml}</div>

      <div class="acc-slip-footer">
        <div class="acc-slip-stake">
          <span class="acc-slip-footer-label">Stake</span>
          <span class="acc-slip-footer-val">${slip.stake}</span>
        </div>
        <div class="acc-slip-profit">
          <span class="acc-slip-footer-label">${settled ? "Profit" : "Potential win"}</span>
          <span class="acc-slip-footer-val" style="color:${settled ? (slip.profit >= 0 ? '#22c55e' : '#ef4444') : '#fbbf24'};">${profitText}</span>
        </div>
        <div class="acc-slip-prob">
          <span class="acc-slip-footer-label">Prob</span>
          <span class="acc-slip-footer-val">${(slip.combinedProb * 100).toFixed(0)}%</span>
        </div>
      </div>
    </div>
  `;
}