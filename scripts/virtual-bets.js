// ============================================================
// Virtual Bets — per-league 3-leg slips
// Legs pick from 1X2 / Double Chance / Over/Under 2.5 / BTTS
// Combined odds must be >= 1.5
// Virtual stake = 100 per slip · one active slip per league
// Settles via /results · updates /virtualBetsStats/current
// Verbose logs for diagnosing empty picks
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

const MIN_COMBINED_ODDS = 1.5;
const MIN_LEG_PROB = 0.55;
const LEGS_PER_SLIP = 3;
const STAKE = 100;
const MAX_ACTIVE_PER_LEAGUE = 1;
const MAX_LEAGUES_PER_CYCLE = 40;

function oddsFromProb(p) { return 1 / Math.max(p, 0.001); }
function outcomeOf(h, a) { return h > a ? "H" : h < a ? "A" : "D"; }
function toDate(k) {
  if (!k) return new Date(0);
  if (typeof k.toDate === "function") return k.toDate();
  return new Date(k);
}

// ============================================================
// BEST PICK ACROSS MARKETS
// ============================================================
function bestPick(p) {
  const pH = p.probHome || 0;
  const pD = p.probDraw || 0;
  const pA = p.probAway || 0;
  if (pH + pD + pA === 0) return null;

  const pO25 = p.pO25 != null ? p.pO25 : null;
  const pBTTS = p.pBTTS != null ? p.pBTTS : null;

  const candidates = [
    { market: "1X2", selection: "1", prob: pH },
    { market: "1X2", selection: "X", prob: pD },
    { market: "1X2", selection: "2", prob: pA },
    { market: "Double Chance", selection: "1X", prob: pH + pD },
    { market: "Double Chance", selection: "X2", prob: pD + pA },
    { market: "Double Chance", selection: "12", prob: pH + pA }
  ];
  if (pO25 != null) {
    candidates.push({ market: "Over/Under", selection: "O25", prob: pO25 });
    candidates.push({ market: "Over/Under", selection: "U25", prob: 1 - pO25 });
  }
  if (pBTTS != null) {
    candidates.push({ market: "BTTS", selection: "BTTS_Y", prob: pBTTS });
    candidates.push({ market: "BTTS", selection: "BTTS_N", prob: 1 - pBTTS });
  }

  const valid = candidates.filter(c => c.prob >= MIN_LEG_PROB);
  if (valid.length === 0) return null;
  valid.sort((a, b) => b.prob - a.prob);
  const best = valid[0];
  return {
    market: best.market,
    selection: best.selection,
    prob: best.prob,
    odds: oddsFromProb(best.prob)
  };
}

// ============================================================
// SETTLE ONE LEG — evaluates actual result vs leg selection
// ============================================================
function settleLeg(leg, res) {
  const ah = res.homeGoals, aa = res.awayGoals;
  const ao = outcomeOf(ah, aa);
  const total = ah + aa;
  const btts = ah > 0 && aa > 0;

  switch (leg.selection) {
    case "1": return ao === "H";
    case "X": return ao === "D";
    case "2": return ao === "A";
    case "1X": return ao === "H" || ao === "D";
    case "X2": return ao === "A" || ao === "D";
    case "12": return ao === "H" || ao === "A";
    case "O25": return total > 2.5;
    case "U25": return total < 2.5;
    case "BTTS_Y": return btts;
    case "BTTS_N": return !btts;
    default: return false;
  }
}

// ============================================================
// PICK SLIPS — one per league, with diagnostics
// ============================================================
async function pickSlipsPerLeague() {
  const now = Date.now();
  const predSnap = await db.collection("predictions").get();

  const byLeague = {};
  predSnap.forEach(d => {
    const p = d.data();
    const t = toDate(p.kickoff).getTime();
    if (t < now) return;  // skip past matches
    const pick = bestPick(p);
    if (!pick) return;    // skip low-probability matches
    const key = p.leagueCode || p.leagueName || "unknown";
    if (!byLeague[key]) byLeague[key] = { leagueCode: p.leagueCode, leagueName: p.leagueName, matches: [] };
    byLeague[key].matches.push({ ...p, id: d.id, pick });
  });

  console.log(`\n📋 Leagues with qualifying upcoming matches: ${Object.keys(byLeague).length}`);
  console.log(`   Total predictions: ${predSnap.size}`);
  console.log(`   Skip: past matches or picks with prob < ${MIN_LEG_PROB}\n`);

  if (Object.keys(byLeague).length === 0) {
    console.log(`   ⚠️ No qualifying matches — /predictions may be empty or all past\n`);
    return [];
  }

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

    if ((activeByLeague[key] || 0) >= MAX_ACTIVE_PER_LEAGUE) {
      console.log(`  ⏭  ${group.leagueName}: already has ${activeByLeague[key]} active slip`);
      continue;
    }

    if (group.matches.length < LEGS_PER_SLIP) {
      console.log(`  ❌ ${group.leagueName}: only ${group.matches.length} qualifying match${group.matches.length === 1 ? '' : 'es'} (need ${LEGS_PER_SLIP})`);
      continue;
    }

    const sorted = [...group.matches].sort((a, b) => {
      const aEV = a.pick.prob * a.pick.odds;
      const bEV = b.pick.prob * b.pick.odds;
      return bEV - aEV;
    });

    const legs = sorted.slice(0, LEGS_PER_SLIP);
    const combinedOdds = legs.reduce((prod, l) => prod * l.pick.odds, 1);
    const combinedProb = legs.reduce((prod, l) => prod * l.pick.prob, 1);

    if (combinedOdds < MIN_COMBINED_ODDS) {
      console.log(`  ❌ ${group.leagueName}: combined odds ${combinedOdds.toFixed(2)} < ${MIN_COMBINED_ODDS}`);
      continue;
    }

    console.log(`  ✅ ${group.leagueName}: ${legs.length} legs · odds ${combinedOdds.toFixed(2)} · prob ${(combinedProb * 100).toFixed(0)}%`);
    legs.forEach(l => console.log(`      • ${l.homeTeam} v ${l.awayTeam} → ${l.pick.market}: ${l.pick.selection} @ ${l.pick.odds.toFixed(2)}`));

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
    let allSettled = true, allWon = true;

    for (const leg of slip.legs) {
      if (leg.settled) continue;
      const resDoc = await db.collection("results").doc(leg.fixtureId).get();
      if (!resDoc.exists) { allSettled = false; continue; }
      const res = resDoc.data();
      if (res.homeGoals == null || res.awayGoals == null) { allSettled = false; continue; }

      const legWon = settleLeg(leg, res);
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
  console.log(`\nROI: ${roi.toFixed(2)}% · ${wins}/${total} won · Profit ${profit.toFixed(0)}`);
}

// ============================================================
// MAIN
// ============================================================
async function main() {
  console.log("Virtual bets started at", new Date().toISOString());
  await settleFinishedSlips();

  const slipsToPlace = await pickSlipsPerLeague();
  console.log(`\nSlips to place: ${slipsToPlace.length}`);

  for (const slip of slipsToPlace) {
    await db.collection("virtualBets").add(slip);
    console.log(`✅ [${slip.leagueName}] slip placed · odds ${slip.combinedOdds.toFixed(2)} · potential ${slip.potentialWin.toFixed(0)}`);
  }

  await updateRoiStats();
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });