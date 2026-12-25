// ============================================================
// Per-league rho tuner — finds the rho that maximizes
// log-likelihood of actual scores given stored xG values.
// Writes results to /leagueRho/current.
// Run once after you have 50+ graded matches per league.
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

function logFactorial(k) { let s = 0; for (let i = 2; i <= k; i++) s += Math.log(i); return s; }
function poissonPmf(k, l) { if (l <= 0) return k === 0 ? 1 : 0; return Math.exp(-l + k * Math.log(l) - logFactorial(k)); }
function dixonColesTau(k, h, xh, xa, rho) {
  if (k === 0 && h === 0) return 1 - xh * xa * rho;
  if (k === 0 && h === 1) return 1 + xh * rho;
  if (k === 1 && h === 0) return 1 + xa * rho;
  if (k === 1 && h === 1) return 1 - rho;
  return 1;
}

function scoreProb(xh, xa, k, h, rho, mg = 9) {
  let total = 0, target = 0;
  for (let kk = 0; kk <= mg; kk++) {
    for (let hh = 0; hh <= mg; hh++) {
      let p = poissonPmf(kk, xh) * poissonPmf(hh, xa) * dixonColesTau(kk, hh, xh, xa, rho);
      p = Math.max(p, 0);
      total += p;
      if (kk === k && hh === h) target = p;
    }
  }
  return total > 0 ? target / total : 0;
}

function logLikelihood(matches, rho) {
  let ll = 0;
  for (const m of matches) {
    const p = scoreProb(m.xgHome, m.xgAway, m.homeGoals, m.awayGoals, rho);
    ll += Math.log(Math.max(p, 1e-15));
  }
  return ll;
}

async function main() {
  console.log("Tuning rho per league from /accuracy history…");
  const snap = await db.collection("accuracy").get();
  const byLeague = {};

  snap.forEach(d => {
    const data = d.data();
    if (!data.predicted || !data.actual) return;
    if (data.predicted.xgHome == null || data.predicted.xgAway == null) return;
    const code = data.leagueCode || String(data.leagueId || "unknown");
    if (!byLeague[code]) byLeague[code] = [];
    byLeague[code].push({
      xgHome: data.predicted.xgHome,
      xgAway: data.predicted.xgAway,
      homeGoals: data.actual.homeGoals,
      awayGoals: data.actual.awayGoals
    });
  });

  const results = {};
  let tuned = 0;

  for (const [code, matches] of Object.entries(byLeague)) {
    if (matches.length < 50) {
      console.log(`  ${code}: only ${matches.length} matches — skip (need 50+)`);
      continue;
    }
    let best = { rho: -0.13, ll: -Infinity };
    for (let rho = -0.30; rho <= 0.05; rho += 0.01) {
      const ll = logLikelihood(matches, rho);
      if (ll > best.ll) best = { rho, ll };
    }
    results[code] = {
      rho: Math.round(best.rho * 100) / 100,
      logLikelihood: Math.round(best.ll * 100) / 100,
      matches: matches.length
    };
    tuned++;
    console.log(`  ${code}: rho=${best.rho.toFixed(2)} (n=${matches.length})`);
  }

  await db.collection("leagueRho").doc("current").set({
    rhos: results,
    tunedAt: Timestamp.now()
  });
  console.log(`\n✅ Wrote ${tuned} league rho values to /leagueRho/current`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });