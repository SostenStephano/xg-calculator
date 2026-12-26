// ============================================================
// Virtual Bets — per-league 3-leg slips
// For EACH league with 3+ upcoming predictions:
//   - Picks top 3 best-odds selections (prob >= 0.55)
//   - Combined odds must be >= 1.5
//   - Virtual stake = 100 units per slip
//   - One slip per league per cycle
// Settles via /results (win if all 3 legs win)
// Updates /virtualBetsStats/current for global ROI
// ============================================================

const admin = require("firebase-admin");

const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!SA_JSON) { console.error("Missing FIREBASE_SERVICE_ACCOUNT"); process.exit(1); }
let sa;
try { sa = JSON.parse(SA_JSON); }
catch (e) { sa = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

// ---- Config ----
const MIN_COMBINED_ODDS = 1.5;
const MIN_LEG_PROB = 0.55;          // skip low-confidence picks
const LEGS_PER_SLIP = 3;
const STAKE = 100;
const MAX_ACTIVE_PER_LEAGUE = 1;    // 1 active slip per league at a time
const MAX_LEAGUES_PER_CYCLE = 40;

function oddsFromProb(p) { return 1 / Math.max(p, 0.001); }
function outcomeOf(h, a) { return h > a ? "H" : h < a ? "A" : "D"; }
function toDate(k) {
  if (!k) return new Date(0);
  if (typeof k.toDate === "function") return k.toDate();
  return new Date(k);
}

function bestPick(p) {
  const pH = p.probHome || 0;
  const pD = p.probDraw || 0;
  const pA = p.probAway || 0;
  if (pH + pD + pA === 0) return null;
  const top = Math.max(pH, pD, pA);
  if (top < MIN_LEG_PROB) return null;
  if (top === pH) return { market: "1X2", selection: "1", prob: pH, odds: oddsFromProb(pH) };
  if (top === pD) return { market: "1X2", selection: "X", prob: pD, odds: oddsFromProb(pD) };
  return { market: "1X2", selection: "2", prob: pA, odds: oddsFromProb(pA) };
}

// ============================================================
// PICK SLIPS — one per league
// ============================================================
async function pickSlipsPerLeague() {
  const now = Date.now();
  const predSnap = await db.collection("predictions").get();

  // Group by league
  const byLeague = {};
  predSnap.forEach(d => {
    const p = d.data();
    const t = toDate(p.kickoff).getTime();
    if (t < now) return;
    const pick = bestPick(p);
    if (!pick) return;
    const key = p.leagueCode || p.leagueName || "unknown";
    if (!byLeague[key]) byLeague[key] = { leagueCode: p.leagueCode, leagueName: p.leagueName, matches: [] };
    byLeague[key].matches.push({ ...p, id: d.id, pick });
  });

  // Existing active slips (to avoid duplicate placement for a league in same cycle)
  const activeSnap = await db.collection("virtualBets").where("status", "==", "pending").get();
  const activeByLeague = {};
  activeSnap.forEach(d => {
    const s = d.data();
    activeByLeague[s.leagueCode || "unknown"] = (activeByLeague[s.leagueCode || "unknown"] || 0) + 1;
  });

  const slipsToPlace = [];
  let leagueCount = 0;

  for (const [key, group] of Object.entries(byLeague)) {
    if (leagueCount >= MAX_LEAGUES_PER_CYCLE) break;
    if ((activeByLeague[key] || 0) >= MAX_ACTIVE_PER_LEAGUE) continue;
    if (group.matches.length < LEGS_PER_SLIP) continue;  // need 3 upcoming matches

    // Sort by pick probability * odds descending (best EV per leg)
    const sorted = [...group.matches].sort((a, b) => {
      const aEV = a.pick.prob * a.pick.odds;
      const bEV = b.pick.prob * b.pick.odds;
      return bEV - aEV;
    });

    // Take top 3
    const legs = sorted.slice(0, LEGS_PER_SLIP);
    const combinedOdds = legs.reduce((prod, l) => prod * l.pick.odds, 1);
    const combinedProb = legs.reduce((prod, l) => prod * l.pick.prob, 1);
    if (combinedOdds < MIN_COMBINED_ODDS) continue;

    slipsToPlace.push({
      leagueCode: group.leagueCode,
      leagueName: group.leagueName,
      stake: STAKE,
      combinedOdds,
      combinedProb,
      potentialWin: STAKE * combinedOdds,
      legs: legs.map(m => ({
        fixtureId: m.id,
        homeTeam: m.homeTeam,
        awayTeam: m.awayTeam,
        leagueName: m.leagueName,
        kickoff: m.kickoff,
        market: m.pick.market,
        selection: m.pick.selection,
        probability: m.pick.prob,
        odds: m.pick.odds,
        settled: false,
        won: null
      })),
      status: "pending",
      placedAt: Timestamp.now(),
      settledAt: null,
      profit: 0
    });
    leagueCount++;
  }

  return slipsToPlace;
}

// ============================================================
// SETTLE FINISHED SLIPS
// ============================================================
async function settleFinishedSlips() {
  const slipSnap = await db.collection("virtualBets").where("status", "==", "pending").get();
  console.log(`Pending slips: ${slipSnap.size}`);
  let settledCount = 0, wonCount = 0, lostCount = 0;

  for (const docSnap of slipSnap.docs) {
    const slip = docSnap.data();
    let allSettled = true;
    let allWon = true;

    for (const leg of slip.legs) {
      if (leg.settled) continue;
      const resDoc = await db.collection("results").doc(leg.fixtureId).get();
      if (!resDoc.exists) { allSettled = false; continue; }
      const res = resDoc.data();
      if (res.homeGoals == null || res.awayGoals == null) { allSettled = false; continue; }

      const actualOutcome = outcomeOf(res.homeGoals, res.awayGoals);
      let legWon = false;
      if (leg.selection === "1") legWon = actualOutcome === "H";
      else if (leg.selection === "X") legWon = actualOutcome === "D";
      else if (leg.selection === "2") legWon = actualOutcome === "A";

      leg.settled = true;
      leg.won = legWon;
      leg.actualScore = `${res.homeGoals}-${res.awayGoals}`;
      if (!legWon) allWon = false;
    }
    if (!allSettled) continue;

    const profit = allWon ? slip.stake * (slip.combinedOdds - 1) : -slip.stake;
    await docSnap.ref.update({
      legs: slip.legs,
      status: allWon ? "won" : "lost",
      settledAt: Timestamp.now(),
      profit
    });
    settledCount++;
    if (allWon) wonCount++; else lostCount++;
  }
  console.log(`Settled ${settledCount} slips (${wonCount} won, ${lostCount} lost)`);
  return { settledCount, wonCount, lostCount };
}

// ============================================================
// ROI STATS
// ============================================================
async function updateRoiStats() {
  const snap = await db.collection("virtualBets").get();
  let total = 0, staked = 0, returned = 0, profit = 0, wins = 0, losses = 0;
  let streak = 0, streakType = null;
  const byLeague = {};

  const all = [];
  snap.forEach(d => all.push({ id: d.id, ...d.data() }));
  all.sort((a, b) => toDate(a.placedAt) - toDate(b.placedAt));

  for (const s of all) {
    if (s.status === "pending") continue;
    total++;
    staked += s.stake;
    if (s.status === "won") { returned += s.stake + s.profit; profit += s.profit; wins++; streak = (streakType === "W" ? streak + 1 : 1); streakType = "W"; }
    else if (s.status === "lost") { profit += s.profit; losses++; streak = (streakType === "L" ? streak + 1 : 1); streakType = "L"; }

    const lc = s.leagueCode || "unknown";
    if (!byLeague[lc]) byLeague[lc] = { leagueCode: lc, leagueName: s.leagueName || lc, total: 0, wins: 0, losses: 0, profit: 0, staked: 0 };
    const L = byLeague[lc];
    L.total++; L.staked += s.stake;
    if (s.status === "won") { L.wins++; L.profit += s.profit; }
    else { L.losses++; L.profit += s.profit; }
  }

  const roi = staked > 0 ? (profit / staked) * 100 : 0;
  await db.collection("virtualBetsStats").doc("current").set({
    totalSettled: total, wins, losses,
    totalStaked: staked, totalReturned: returned, netProfit: profit,
    roiPercent: Math.round(roi * 100) / 100,
    winRate: total > 0 ? Math.round((wins / total) * 10000) / 100 : 0,
    currentStreak: streak, streakType,
    byLeague,
    updatedAt: Timestamp.now()
  });
  console.log(`ROI: ${roi.toFixed(2)}% · ${wins}/${total} won · Profit ${profit.toFixed(0)}`);
}

// ============================================================
// MAIN
// ============================================================
async function main() {
  console.log("Virtual bets started at", new Date().toISOString());
  await settleFinishedSlips();

  const slipsToPlace = await pickSlipsPerLeague();
  console.log(`Slips to place: ${slipsToPlace.length}`);

  for (const slip of slipsToPlace) {
    await db.collection("virtualBets").add(slip);
    console.log(`✅ [${slip.leagueName}] ${slip.legs[0].homeTeam} vs ${slip.legs[0].awayTeam} + ${slip.legs[1].homeTeam} vs ${slip.legs[1].awayTeam} + ${slip.legs[2].homeTeam} vs ${slip.legs[2].awayTeam}`);
    console.log(`   Odds: ${slip.combinedOdds.toFixed(2)} · Prob: ${(slip.combinedProb * 100).toFixed(0)}% · Potential: ${slip.potentialWin.toFixed(0)}`);
  }

  await updateRoiStats();
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });