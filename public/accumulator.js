// ============================================================
// Accumulator page — per-league 3-leg virtual slips
// Top hero: Balance · Net Profit · ROI · Win Rate
// Grouped by league: active slips, then settled history
// ============================================================

import { db, collection, query, orderBy, limit, onSnapshot } from "./firebase-config.js";

let slipsCache = [];
let statsCache = null;

const STARTING_BALANCE = 10000;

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
function fmtDate(d) { return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }); }
function fmtTime(d) { return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }); }
function selectionLabel(s) {
  switch (s) {
    case "1": return "Home Win";
    case "X": return "Draw";
    case "2": return "Away Win";
    case "1X": return "Home or Draw";
    case "X2": return "Draw or Away";
    case "12": return "Home or Away";
    case "O25": return "Over 2.5";
    case "U25": return "Under 2.5";
    case "BTTS_Y": return "BTTS Yes";
    case "BTTS_N": return "BTTS No";
    default: return s;
  }
}

// ---------- Listeners ----------
const slipsQuery = query(collection(db, "virtualBets"), orderBy("placedAt", "desc"), limit(100));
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
  const hero = document.getElementById("accHero");
  const summary = document.getElementById("accSummary");
  const slipEl = document.getElementById("accSlip");
  const historyEl = document.getElementById("accHistory");
  const emptyEl = document.getElementById("accEmpty");
  if (!hero || !summary || !slipEl || !historyEl || !emptyEl) return;

  const s = statsCache || {};
  const netProfit = s.netProfit || 0;
  const balance = STARTING_BALANCE + netProfit;
  const roi = s.roiPercent || 0;
  const winRate = s.winRate || 0;
  const total = s.totalSettled || 0;
  const wins = s.wins || 0;
  const losses = s.losses || 0;
  const staked = s.totalStaked || 0;
  const returned = s.totalReturned || 0;

  // ---- HERO BALANCE ----
  const profitClass = netProfit > 0 ? "profit" : netProfit < 0 ? "loss" : "flat";
  hero.innerHTML = `
    <div class="acc-hero-balance">
      <div class="acc-hero-balance-label">Balance</div>
      <div class="acc-hero-balance-val">${balance.toFixed(0)}</div>
      <div class="acc-hero-balance-sub">
        Start ${STARTING_BALANCE} · Profit
        <span class="acc-hero-delta ${profitClass}">
          ${netProfit >= 0 ? "+" : ""}${netProfit.toFixed(0)}
        </span>
      </div>
    </div>
    <div class="acc-hero-metrics">
      <div class="acc-hero-metric">
        <div class="acc-hero-metric-label">ROI</div>
        <div class="acc-hero-metric-val ${profitClass}">
          ${roi >= 0 ? "+" : ""}${roi.toFixed(1)}%
        </div>
      </div>
      <div class="acc-hero-metric">
        <div class="acc-hero-metric-label">Win Rate</div>
        <div class="acc-hero-metric-val">
          ${winRate.toFixed(1)}%
        </div>
      </div>
      <div class="acc-hero-metric">
        <div class="acc-hero-metric-label">Record</div>
        <div class="acc-hero-metric-val">
          <span style="color:#22c55e;">${wins}</span> /
          <span style="color:#ef4444;">${losses}</span>
        </div>
      </div>
      <div class="acc-hero-metric">
        <div class="acc-hero-metric-label">Staked</div>
        <div class="acc-hero-metric-val">${staked.toFixed(0)}</div>
      </div>
      <div class="acc-hero-metric">
        <div class="acc-hero-metric-label">Returned</div>
        <div class="acc-hero-metric-val">${returned.toFixed(0)}</div>
      </div>
      <div class="acc-hero-metric">
        <div class="acc-hero-metric-label">Streak</div>
        <div class="acc-hero-metric-val">
          ${s.streakType === "W" ? "🔥" : s.streakType === "L" ? "❄️" : "—"} ${s.currentStreak || 0}
        </div>
      </div>
    </div>
  `;

  // ---- Compact summary row (optional — kept for skimming) ----
  summary.innerHTML = `
    <div class="acc-stat">
      <div class="acc-stat-label">Settled</div>
      <div class="acc-stat-value">${total}</div>
    </div>
    <div class="acc-stat">
      <div class="acc-stat-label">Wins</div>
      <div class="acc-stat-value" style="color:#22c55e;">${wins}</div>
    </div>
    <div class="acc-stat">
      <div class="acc-stat-label">Losses</div>
      <div class="acc-stat-value" style="color:#ef4444;">${losses}</div>
    </div>
    <div class="acc-stat">
      <div class="acc-stat-label">Pending</div>
      <div class="acc-stat-value" style="color:#fbbf24;">${slipsCache.filter(x => x.status === "pending").length}</div>
    </div>
  `;

  const active = slipsCache.filter(x => x.status === "pending");
  const history = slipsCache.filter(x => x.status !== "pending");

  if (active.length === 0 && history.length === 0) {
    slipEl.innerHTML = "";
    historyEl.innerHTML = "";
    emptyEl.classList.remove("hidden");
    emptyEl.textContent = "No virtual bets yet. The system places 3-leg slips per league automatically once predictions exist.";
    return;
  }
  emptyEl.classList.add("hidden");

  slipEl.innerHTML = groupByLeagueHtml(active, false);
  historyEl.innerHTML = groupByLeagueHtml(history.slice(0, 30), true);
}

function groupByLeagueHtml(slips, settled) {
  if (slips.length === 0) return '<div class="empty-msg" style="font-size:0.85rem;">None</div>';
  const byLeague = {};
  for (const s of slips) {
    const k = s.leagueName || s.leagueCode || "Unknown";
    (byLeague[k] = byLeague[k] || []).push(s);
  }
  const leagueNames = Object.keys(byLeague).sort();
  return leagueNames.map(league => `
    <div class="acc-league-block">
      <div class="acc-league-title">🏆 ${escapeHtml(league)} <span class="acc-league-count">${byLeague[league].length}</span></div>
      ${byLeague[league].map(slip => renderSlip(slip, settled)).join("")}
    </div>
  `).join("");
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