// ============================================================
// Virtual Bets — auto-picks best 2-leg slips and settles them
// - Picks top 2-leg slips from /predictions with combined odds ≥ 1.5
// - Virtual stake = 100 units per slip
// - Settles when both matches finish using /results
// - Updates /virtualBetsStats/current for ROI tracking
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
const MIN_COMBINED_PROB = 0.55;
const STAKE = 100;
const MIN_MATCHES_TO_PICK = 4;  // need at least 4 upcoming matches to build a slip
const MAX_ACTIVE_SLIPS = 3;     // cap concurrent active slips

// ---- Helpers ----
function oddsFromProb(p) {
  return 1 / Math.max(p, 0.001);
}
function outcomeOf(h, a) { return h > a ? "H" : h < a ? "A" : "D"; }
function toDate(k) {
  if (!k) return new Date(0);
  if (typeof k.toDate === "function") return k.toDate();
  return new Date(k);
}

// ---- Compute the pick for one prediction ----
// Returns { market, selection, prob, odds } or null if not suitable
function bestPick(p) {
  const pH = p.probHome || 0;
  const pD = p.probDraw || 0;
  const pA = p.probAway || 0;
  if (pH + pD + pA === 0) return null;

  // Highest probability outcome
  const top = Math.max(pH, pD, pA);
  if (top < 0.55) return null;  // skip low-confidence picks

  if (top === pH) return { market: "1X2", selection: "1", prob: pH, odds: oddsFromProb(pH) };
  if (top === pD) return { market: "1X2", selection: "X", prob: pD, odds: oddsFromProb(pD) };
  return { market: "1X2", selection: "2", prob: pA, odds: oddsFromProb(pA) };
}

// ============================================================
// PICK THE BEST 2-LEG SLIP
// ============================================================
async function pickSlip() {
  const now = Date.now();
  const predSnap = await db.collection("predictions").get();
  const upcoming = [];
  predSnap.forEach(d => {
    const p = d.data();
    const t = toDate(p.kickoff).getTime();
    if (t < now) return;  // already started
    const pick = bestPick(p);
    if (!pick) return;
    upcoming.push({ ...p, id: d.id, pick });
  });

  console.log(`Upcoming candidates: ${upcoming.length}`);
  if (upcoming.length < MIN_MATCHES_TO_PICK) return null;

  // Build all pairs and score by EV
  const pairs = [];
  for (let i = 0; i < upcoming.length; i++) {
    for (let j = i + 1; j < upcoming.length; j++) {
      const a = upcoming[i], b = upcoming[j];
      if (a.leagueCode === b.leagueCode) continue;  // avoid same-league correlation
      const combinedOdds = a.pick.odds * b.pick.odds;
      const combinedProb = a.pick.prob * b.pick.prob;
      const ev = combinedProb * combinedOdds - 1;
      if (combinedOdds < MIN_COMBINED_ODDS) continue;
      if (combinedProb < MIN_COMBINED_PROB) continue;
      pairs.push({ a, b, combinedOdds, combinedProb, ev });
    }
  }

  if (pairs.length === 0) return null;

  // Best EV first, then highest probability
  pairs.sort((x, y) => {
    if (Math.abs(x.ev - y.ev) > 0.02) return y.ev - x.ev;
    return y.combinedProb - x.combinedProb;
  });

  const best = pairs[0];

  return {
    stake: STAKE,
    combinedOdds: best.combinedOdds,
    combinedProb: best.combinedProb,
    potentialWin: STAKE * best.combinedOdds,
    legs: [
      {
        fixtureId: best.a.id,
        homeTeam: best.a.homeTeam,
        awayTeam: best.a.awayTeam,
        leagueName: best.a.leagueName,
        kickoff: best.a.kickoff,
        market: best.a.pick.market,
        selection: best.a.pick.selection,
        probability: best.a.pick.prob,
        odds: best.a.pick.odds,
        settled: false,
        won: null
      },
      {
        fixtureId: best.b.id,
        homeTeam: best.b.homeTeam,
        awayTeam: best.b.awayTeam,
        leagueName: best.b.leagueName,
        kickoff: best.b.kickoff,
        market: best.b.pick.market,
        selection: best.b.pick.selection,
        probability: best.b.pick.prob,
        odds: best.b.pick.odds,
        settled: false,
        won: null
      }
    ],
    status: "pending",
    placedAt: Timestamp.now(),
    settledAt: null,
    profit: 0
  };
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
    let anyVoid = false;

    for (const leg of slip.legs) {
      if (leg.settled) continue;

      // Look up result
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

    // Settle the slip
    const profit = allWon ? slip.stake * (slip.combinedOdds - 1) : -slip.stake;
    const update = {
      legs: slip.legs,
      status: allWon ? "won" : "lost",
      settledAt: Timestamp.now(),
      profit
    };
    await docSnap.ref.update(update);
    settledCount++;
    if (allWon) wonCount++; else lostCount++;
  }

  console.log(`Settled ${settledCount} slips (${wonCount} won, ${lostCount} lost)`);
  return { settledCount, wonCount, lostCount };
}

// ============================================================
// UPDATE ROI STATS
// ============================================================
async function updateRoiStats() {
  const snap = await db.collection("virtualBets").get();
  let total = 0, staked = 0, returned = 0, profit = 0, wins = 0, losses = 0;
  let streak = 0, streakType = null;

  const all = [];
  snap.forEach(d => all.push({ id: d.id, ...d.data() }));
  all.sort((a, b) => toDate(a.placedAt) - toDate(b.placedAt));

  for (const s of all) {
    if (s.status === "pending") continue;
    total++;
    staked += s.stake;
    if (s.status === "won") { returned += s.stake + s.profit; profit += s.profit; wins++; streak = (streakType === "W" ? streak + 1 : 1); streakType = "W"; }
    else if (s.status === "lost") { profit += s.profit; losses++; streak = (streakType === "L" ? streak + 1 : 1); streakType = "L"; }
  }

  const roi = staked > 0 ? (profit / staked) * 100 : 0;
  await db.collection("virtualBetsStats").doc("current").set({
    totalSettled: total,
    wins, losses,
    totalStaked: staked,
    totalReturned: returned,
    netProfit: profit,
    roiPercent: Math.round(roi * 100) / 100,
    winRate: total > 0 ? Math.round((wins / total) * 10000) / 100 : 0,
    currentStreak: streak,
    streakType,
    updatedAt: Timestamp.now()
  });
  console.log(`ROI: ${roi.toFixed(2)}% · ${wins}/${total} won · Profit ${profit.toFixed(0)}`);
}

// ============================================================
// MAIN
// ============================================================
async function main() {
  console.log("Virtual bets started at", new Date().toISOString());

  // 1. Settle finished slips first
  await settleFinishedSlips();

  // 2. Count active slips — don't place more if at cap
  const activeSnap = await db.collection("virtualBets").where("status", "==", "pending").get();
  if (activeSnap.size >= MAX_ACTIVE_SLIPS) {
    console.log(`Already ${activeSnap.size} active slips (max ${MAX_ACTIVE_SLIPS}) — skipping placement`);
    await updateRoiStats();
    process.exit(0);
  }

  // 3. Pick a new slip
  const newSlip = await pickSlip();
  if (!newSlip) {
    console.log("No qualifying slip found (need >=4 upcoming, combined odds >=1.5, combined prob >=0.55)");
    await updateRoiStats();
    process.exit(0);
  }

  await db.collection("virtualBets").add(newSlip);
  console.log(`✅ New slip: ${newSlip.legs[0].homeTeam} vs ${newSlip.legs[0].awayTeam} + ${newSlip.legs[1].homeTeam} vs ${newSlip.legs[1].awayTeam}`);
  console.log(`   Combined odds: ${newSlip.combinedOdds.toFixed(2)} · Stake: ${newSlip.stake} · Potential: ${newSlip.potentialWin.toFixed(0)}`);

  await updateRoiStats();
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });