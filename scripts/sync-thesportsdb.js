// ============================================================
// TheSportsDB sync — one league per run
// - Excludes leagues already covered by football-data.org
// - Picks the next undone league from /tsdbState
// - Fetches upcoming + past for that single league
// - Fits Poisson on all history, writes /predictions
// - Marks the league done → next run picks the next one
// - Full cycle over 36 leagues ≈ 9 hours (every 15 min)
// ============================================================

const admin = require("firebase-admin");
const axios = require("axios");

const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;
const TSDB_KEY = process.env.THESPORTSDB_KEY || "123";
const TSDB_BASE = "https://www.thesportsdb.com/api/v1/json";
const RHO = -0.13;
const MAX_GOALS = 9;
const MIN_MATCHES_FOR_MODEL = 10;

if (!SA_JSON) { console.error("Missing FIREBASE_SERVICE_ACCOUNT"); process.exit(1); }
let sa;
try { sa = JSON.parse(SA_JSON); }
catch (e) { sa = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

// Leagues already covered by football-data.org — DO NOT fetch from TheSportsDB
const FOOTBALL_DATA_COVERED = new Set([
  "PL", "PD", "SA", "BL1", "FL1", "DED", "PPL", "BSA", "ELC", "CL", "EC", "WC"
]);

// TheSportsDB league IDs — all 36, minus the football-data.org ones
const ALL_LEAGUES = [
  { id: "4328", code: "PL",    name: "Premier League" },
  { id: "4335", code: "PD",    name: "La Liga" },
  { id: "4332", code: "SA",    name: "Serie A" },
  { id: "4331", code: "BL1",   name: "Bundesliga" },
  { id: "4334", code: "FL1",   name: "Ligue 1" },
  { id: "4329", code: "ELC",   name: "Championship" },
  { id: "4355", code: "PD2",   name: "Segunda División" },
  { id: "4339", code: "SA2",   name: "Serie B" },
  { id: "4338", code: "BL2",   name: "2. Bundesliga" },
  { id: "4340", code: "FL2",   name: "Ligue 2" },
  { id: "4330", code: "DED",   name: "Eredivisie" },
  { id: "4344", code: "PPL",   name: "Primeira Liga" },
  { id: "4337", code: "BPL",   name: "Jupiler Pro League" },
  { id: "4341", code: "SPFL",  name: "Scottish Premiership" },
  { id: "4347", code: "AUT",   name: "Austrian Bundesliga" },
  { id: "4348", code: "SSL",   name: "Swiss Super League" },
  { id: "4342", code: "SLD",   name: "Superliga" },
  { id: "4354", code: "NOR",   name: "Eliteserien" },
  { id: "4353", code: "SWE",   name: "Allsvenskan" },
  { id: "4356", code: "POL",   name: "Ekstraklasa" },
  { id: "4370", code: "CZE",   name: "Czech First League" },
  { id: "4368", code: "GRE",   name: "Greek Super League" },
  { id: "4369", code: "ROM",   name: "SuperLiga" },
  { id: "4357", code: "RUS",   name: "Russian Premier League" },
  { id: "4360", code: "UKR",   name: "Ukrainian Premier League" },
  { id: "4351", code: "BSA",   name: "Brasileirão Série A" },
  { id: "4352", code: "BSB",   name: "Brasileirão Série B" },
  { id: "4406", code: "ARG",   name: "Liga Profesional" },
  { id: "4346", code: "MLS",   name: "MLS" },
  { id: "4350", code: "LIGAMX", name: "Liga MX" },
  { id: "4358", code: "J1",    name: "J1 League" },
  { id: "4359", code: "K1",    name: "K League 1" },
  { id: "4343", code: "SLL",   name: "Saudi Pro League" },
  { id: "4480", code: "CL",    name: "Champions League" },
  { id: "4481", code: "EL",    name: "Europa League" },
  { id: "4482", code: "UECL",  name: "Conference League" }
];

// Only TheSportsDB leagues NOT covered by football-data.org
const LEAGUES = ALL_LEAGUES.filter(l => !FOOTBALL_DATA_COVERED.has(l.code));

// ============================================================
// MATH
// ============================================================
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

function fitFromMatches(matches) {
  if (!matches || matches.length < MIN_MATCHES_FOR_MODEL) return null;
  const sorted = [...matches].sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  const n = sorted.length;
  let hg = 0, ag = 0;
  for (const m of sorted) { hg += m.homeGoals; ag += m.awayGoals; }
  const avgH = hg / n, avgA = ag / n;
  const sl = x => Math.log(Math.max(x, 1e-9));
  const mu = sl(avgA);
  const muHome = sl(avgH) - sl(avgA);
  const ts = {};
  for (const m of sorted) {
    if (!ts[m.home]) ts[m.home] = { fW: 0, aW: 0, w: 0 };
    if (!ts[m.away]) ts[m.away] = { fW: 0, aW: 0, w: 0 };
    ts[m.home].fW += m.homeGoals; ts[m.home].aW += m.awayGoals; ts[m.home].w += 1;
    ts[m.away].fW += m.awayGoals; ts[m.away].aW += m.homeGoals; ts[m.away].w += 1;
  }
  const teams = {};
  for (const nm in ts) {
    const s = ts[nm];
    const shrink = 4;
    const sh = s.w / (s.w + shrink);
    teams[nm] = { att: sh * (sl(s.fW / s.w) - mu), def: sh * (sl(s.aW / s.w) - mu) };
  }
  return { mu, muHome, teams, matchesUsed: n };
}

function predictFromModel(model, home, away) {
  const h = model.teams[home], a = model.teams[away];
  if (!h || !a) return null;
  const xgHome = Math.exp(model.mu) * Math.exp(model.muHome) * Math.exp(h.att) * Math.exp(a.def);
  const xgAway = Math.exp(model.mu) * Math.exp(a.att) * Math.exp(h.def);
  const matrix = buildScoreMatrix(xgHome, xgAway, MAX_GOALS, RHO);
  const o = outcomesFromMatrix(matrix, MAX_GOALS);
  const top = topScorelines(matrix, MAX_GOALS, 5);
  return {
    xgHome, xgAway, pH: o.pH, pD: o.pD, pA: o.pA,
    pBTTS: o.pBTTS, pO25: o.pO25,
    topScoreline: `${top[0].k}-${top[0].h}`, topScorelineProb: top[0].p
  };
}

// ============================================================
// TheSportsDB API
// ============================================================
async function api(path) {
  const url = `${TSDB_BASE}/${TSDB_KEY}/${path}`;
  const res = await axios.get(url, { timeout: 20000 });
  return res.data;
}

function normalizeEvent(e, league) {
  const home = e.strHomeTeam;
  const away = e.strAwayTeam;
  if (!home || !away) return null;
  const hs = e.intHomeScore != null ? parseInt(e.intHomeScore, 10) : null;
  const as = e.intAwayScore != null ? parseInt(e.intAwayScore, 10) : null;
  let utcDate;
  if (e.strTimestamp) utcDate = e.strTimestamp.endsWith("Z") ? e.strTimestamp : e.strTimestamp + "Z";
  else if (e.dateEvent) utcDate = `${e.dateEvent}T${e.strTime || "15:00:00"}Z`;
  else utcDate = new Date().toISOString();
  const statusStr = String(e.strStatus || "").toLowerCase();
  const isFinished = statusStr.includes("finished") ||
                     statusStr.includes("ft") ||
                     (hs != null && as != null && statusStr !== "not started");
  return {
    fixtureId: `tsdb_${e.idEvent}`,
    home, away,
    homeGoals: isFinished ? hs : null,
    awayGoals: isFinished ? as : null,
    status: isFinished ? "FINISHED" : "SCHEDULED",
    utcDate,
    leagueId: `tsdb_${league.id}`,
    leagueCode: league.code,
    leagueName: league.name,
    source: "thesportsdb"
  };
}

// ============================================================
// STATE — pick which league to fetch next
// /tsdbState/{leagueId}: { doneAt, cycle }
// ============================================================
async function pickNextLeague() {
  const stateSnap = await db.collection("tsdbState").get();
  const doneIds = new Set();
  stateSnap.forEach(d => doneIds.add(d.id));

  // Find the first league not yet done in this cycle
  for (const league of LEAGUES) {
    if (!doneIds.has(league.id)) return league;
  }

  // All leagues done → start a new cycle: clear state
  console.log("🔄 All leagues processed — starting a new cycle");
  const resetBatch = db.batch();
  stateSnap.docs.forEach(d => resetBatch.delete(d.ref));
  await resetBatch.commit();
  return LEAGUES[0];
}

async function markLeagueDone(league) {
  await db.collection("tsdbState").doc(league.id).set({
    leagueId: league.id,
    code: league.code,
    name: league.name,
    doneAt: Timestamp.now()
  });
}

// ============================================================
// MAIN — one league per run
// ============================================================
async function main() {
  console.log("TheSportsDB sync started at", new Date().toISOString());
  console.log(`Leagues configured (excluding football-data.org): ${LEAGUES.length}`);

  const league = await pickNextLeague();
  console.log(`\n═══ Processing: ${league.name} (${league.code}) ═══`);

  // Fetch upcoming + past for this ONE league
  let nextEvents = [], pastEvents = [];
  try {
    const n = await api(`eventsnextleague.php?id=${league.id}`);
    nextEvents = (n.events || []).map(e => normalizeEvent(e, league)).filter(Boolean);
    console.log(`   next: ${nextEvents.length} events`);
  } catch (e) {
    console.warn(`   next failed: ${e.message}`);
  }
  await new Promise(r => setTimeout(r, 3000));
  try {
    const p = await api(`eventspastleague.php?id=${league.id}`);
    pastEvents = (p.events || []).map(e => normalizeEvent(e, league)).filter(Boolean);
    console.log(`   past: ${pastEvents.length} events`);
  } catch (e) {
    console.warn(`   past failed: ${e.message}`);
  }

  const combined = [...pastEvents, ...nextEvents];
  console.log(`   total: ${combined.length} events`);

  // Write /syncMatches
  const batch = db.batch();
  for (const m of combined) {
    batch.set(db.collection("syncMatches").doc(m.fixtureId), {
      ...m,
      updatedAt: Timestamp.now()
    }, { merge: true });
  }
  await batch.commit();

  // Load historical finished matches for this league from Firestore
  const histSnap = await db.collection("syncMatches")
    .where("leagueCode", "==", league.code)
    .where("status", "==", "FINISHED")
    .get();
  const history = histSnap.docs.map(d => d.data());
  console.log(`   history in Firestore: ${history.length} finished matches`);

  // Fit Poisson & predict
  if (history.length >= MIN_MATCHES_FOR_MODEL && nextEvents.length > 0) {
    const model = fitFromMatches(history);
    if (model) {
      const predBatch = db.batch();
      let predCount = 0;
      for (const m of nextEvents) {
        const pred = predictFromModel(model, m.home, m.away);
        if (!pred) continue;
        if (!Number.isFinite(pred.xgHome) || !Number.isFinite(pred.xgAway)
            || pred.xgHome <= 0.15 || pred.xgAway <= 0.15
            || pred.xgHome > 4.5 || pred.xgAway > 4.5) continue;
        predBatch.set(db.collection("predictions").doc(m.fixtureId), {
          fixtureId: m.fixtureId,
          homeTeam: m.home, awayTeam: m.away,
          leagueId: m.leagueId, leagueCode: m.leagueCode, leagueName: m.leagueName,
          kickoff: Timestamp.fromDate(new Date(m.utcDate)),
          xgHome: pred.xgHome, xgAway: pred.xgAway,
          probHome: pred.pH, probDraw: pred.pD, probAway: pred.pA,
          topScoreline: pred.topScoreline,
          topScorelineProb: pred.topScorelineProb,
          modelSource: "thesportsdb-poisson",
          generatedAt: Timestamp.now()
        }, { merge: true });
        predCount++;
      }
      await predBatch.commit();
      console.log(`   ✅ ${predCount} predictions written`);
    }
  } else {
    console.log(`   Skipping predictions (history ${history.length}/${MIN_MATCHES_FOR_MODEL}, upcoming ${nextEvents.length})`);
  }

  // Mark league done
  await markLeagueDone(league);
  console.log(`   ✅ Marked ${league.code} done — next run picks the next league`);

  // Show progress
  const stateSnap = await db.collection("tsdbState").get();
  console.log(`\n📊 Cycle progress: ${stateSnap.size}/${LEAGUES.length} leagues processed`);
  if (stateSnap.size >= LEAGUES.length) {
    console.log(`   🎉 Cycle complete — next run will reset and start again`);
  }

  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });