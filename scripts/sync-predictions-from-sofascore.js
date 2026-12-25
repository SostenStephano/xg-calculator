// ============================================================
// Generate /predictions from SofaScore /syncMatches + /teamXg
// Uses the same Poisson/Dixon-Coles model as sync.js.
// Writes to /predictions with leagueCode prefix "ss_".
// Run AFTER sync-sofascore.js + sync-bridge.js.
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

const RHO = -0.13;
const MAX_GOALS = 9;
const BATCH_SIZE = 400;
const MIN_MATCHES_FOR_XG = 2;   // allow teams with 2+ matches

// ---------- MATH ----------
function logFactorial(k) { let s = 0; for (let i = 2; i <= k; i++) s += Math.log(i); return s; }
function poissonPmf(k, l) { if (l <= 0) return k === 0 ? 1 : 0; return Math.exp(-l + k * Math.log(l) - logFactorial(k)); }
function dixonColesTau(k, h, xh, xa, rho) {
  if (k === 0 && h === 0) return 1 - xh * xa * rho;
  if (k === 0 && h === 1) return 1 + xh * rho;
  if (k === 1 && h === 0) return 1 + xa * rho;
  if (k === 1 && h === 1) return 1 - rho;
  return 1;
}
function buildScoreMatrix(xh, xa, mg, rho) {
  const m = [];
  for (let k = 0; k <= mg; k++) {
    m[k] = [];
    for (let h = 0; h <= mg; h++) {
      let p = poissonPmf(k, xh) * poissonPmf(h, xa) * dixonColesTau(k, h, xh, xa, rho);
      m[k][h] = Math.max(p, 0);
    }
  }
  let t = 0;
  for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) t += m[k][h];
  if (t > 0) for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) m[k][h] /= t;
  return m;
}
function outcomesFromMatrix(m, mg) {
  let pH = 0, pD = 0, pA = 0, pBTTS = 0, pO25 = 0;
  for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) {
    const p = m[k][h];
    if (k > h) pH += p; else if (k === h) pD += p; else pA += p;
    if (k > 0 && h > 0) pBTTS += p;
    if (k + h > 2.5) pO25 += p;
  }
  return { pH, pD, pA, pBTTS, pO25 };
}
function topScorelines(m, mg, n) {
  const all = [];
  for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) all.push({ k, h, p: m[k][h] });
  all.sort((a, b) => b.p - a.p);
  return all.slice(0, n);
}

function normalizeTeamName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(fc|afc|cf|sc|club|de|the|utd|united)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function xgAttackDefense(team, baseline) {
  if (!team || !baseline) return null;
  const shrink = Math.min(team.matches, 10) / 10;
  const att = (team.xgFor / baseline.avgXgFor) - 1;
  const def = (team.xgAgainst / baseline.avgXgAgainst) - 1;
  return { att: 1 + att * shrink, def: 1 + def * shrink };
}

function predictMatch(homeName, awayName, xgByTeam, baselineByLeague, defaultBaseline) {
  const hKey = normalizeTeamName(homeName);
  const aKey = normalizeTeamName(awayName);
  const ht = xgByTeam[hKey];
  const at = xgByTeam[aKey];
  if (!ht || !at) return null;
  if (ht.matches < MIN_MATCHES_FOR_XG || at.matches < MIN_MATCHES_FOR_XG) return null;

  const baseline = baselineByLeague[ht.leagueCode] || baselineByLeague[at.leagueCode] || defaultBaseline;
  if (!baseline) return null;

  const hAD = xgAttackDefense(ht, baseline);
  const aAD = xgAttackDefense(at, baseline);
  if (!hAD || !aAD) return null;

  const xgHomeRaw = baseline.avgXgFor * hAD.att * aAD.def;
  const xgAwayRaw = baseline.avgXgFor * aAD.att * hAD.def;

  const goalsHome = (ht.goalsFor || ht.xgFor) * 0.9;
  const goalsAway = (at.goalsFor || at.xgFor) * 0.9;

  const xgHome = 0.7 * xgHomeRaw + 0.3 * goalsHome;
  const xgAway = 0.7 * xgAwayRaw + 0.3 * goalsAway;

  if (!Number.isFinite(xgHome) || !Number.isFinite(xgAway)) return null;
  if (xgHome <= 0.15 || xgAway <= 0.15 || xgHome > 4.5 || xgAway > 4.5) return null;

  const matrix = buildScoreMatrix(xgHome, xgAway, MAX_GOALS, RHO);
  const o = outcomesFromMatrix(matrix, MAX_GOALS);
  const top = topScorelines(matrix, MAX_GOALS, 5);

  return {
    xgHome, xgAway,
    pH: o.pH, pD: o.pD, pA: o.pA,
    pBTTS: o.pBTTS, pO25: o.pO25,
    topScoreline: `${top[0].k}-${top[0].h}`,
    topScorelineProb: top[0].p
  };
}

// ---------- MAIN ----------
async function main() {
  console.log("SofaScore predictions sync started at", new Date().toISOString());

  // Load team xG (indexed by normalized name)
  const teamSnap = await db.collection("teamXg").get();
  const xgByTeam = {};
  teamSnap.forEach(d => {
    const t = d.data();
    const key = normalizeTeamName(t.teamName);
    if (key) xgByTeam[key] = t;
  });
  console.log(`Loaded ${Object.keys(xgByTeam).length} team xG profiles`);

  // Load league baselines
  const baseSnap = await db.collection("leagueXgBaseline").get();
  const baselineByLeague = {};
  let sumXg = 0, nBase = 0;
  baseSnap.forEach(d => {
    baselineByLeague[d.id] = d.data();
    sumXg += d.data().avgXgFor || 0;
    nBase++;
  });
  const defaultBaseline = {
    avgXgFor: nBase > 0 ? sumXg / nBase : 1.35,
    avgXgAgainst: nBase > 0 ? sumXg / nBase : 1.35
  };
  console.log(`Loaded ${nBase} league baselines (default avgXg ${defaultBaseline.avgXgFor.toFixed(2)})`);

  // Load upcoming SofaScore matches
  const now = Date.now();
  const matchSnap = await db.collection("syncMatches")
    .where("source", "==", "sofascore")
    .where("status", "==", "SCHEDULED")
    .get();

  const upcoming = [];
  matchSnap.forEach(d => {
    const m = d.data();
    const t = new Date(m.utcDate).getTime();
    if (t >= now - 3600000) upcoming.push({ id: d.id, ...m });
  });
  console.log(`Upcoming SofaScore matches: ${upcoming.length}`);

  // Predict each
  let written = 0, skippedNoXg = 0;
  const ops = [];

  for (const m of upcoming) {
    const pred = predictMatch(m.home, m.away, xgByTeam, baselineByLeague, defaultBaseline);
    if (!pred) { skippedNoXg++; continue; }

    ops.push({
      type: "set",
      ref: db.collection("predictions").doc(m.fixtureId),
      data: {
        fixtureId: m.fixtureId,
        homeTeam: m.home,
        awayTeam: m.away,
        leagueId: m.leagueId,
        leagueCode: m.leagueCode,
        leagueName: m.leagueName,
        kickoff: Timestamp.fromDate(new Date(m.utcDate)),
        xgHome: pred.xgHome,
        xgAway: pred.xgAway,
        probHome: pred.pH,
        probDraw: pred.pD,
        probAway: pred.pA,
        topScoreline: pred.topScoreline,
        topScorelineProb: pred.topScorelineProb,
        modelSource: "sofascore-xg",
        generatedAt: Timestamp.now()
      }
    });

    if (ops.length >= BATCH_SIZE) {
      const b = db.batch();
      ops.forEach(op => b.set(op.ref, op.data, { merge: true }));
      await b.commit();
      written += ops.length;
      ops.length = 0;
    }
  }
  if (ops.length > 0) {
    const b = db.batch();
    ops.forEach(op => b.set(op.ref, op.data, { merge: true }));
    await b.commit();
    written += ops.length;
  }

  console.log(`✅ SofaScore predictions: ${written} written, ${skippedNoXg} skipped (no xG)`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });