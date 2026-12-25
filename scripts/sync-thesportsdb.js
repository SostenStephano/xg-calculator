// ============================================================
// TheSportsDB sync — 3 leagues (Belgian, Scottish, Greek)
// Uses eventsseason.php for history + eventsnextleague.php for upcoming
// → ~15 finished + ~1 upcoming per league → Poisson works day 1
// One league per run, cycle of 3 → refreshed every 45 min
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

const TARGET_LEAGUES = [
  { code: "BPL",  id: "4338", name: "Belgian Pro League",      frag: "belgian" },
  { code: "SPFL", id: "4330", name: "Scottish Premier League", frag: "scottish" },
  { code: "GRE",  id: "4336", name: "Greek Super League 1",    frag: "greek" }
];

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
// API helpers
// ============================================================
async function api(path) {
  const url = `${TSDB_BASE}/${TSDB_KEY}/${path}`;
  const res = await axios.get(url, { timeout: 25000 });
  return res.data;
}

function currentSeasonTheSportsDB() {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const start = m >= 6 ? y : y - 1;
  return `${start}-${start + 1}`;
}

function normalizeEvent(e, league) {
  const home = e.strHomeTeam;
  const away = e.strAwayTeam;
  if (!home || !away) return null;

  if (e.strLeague && league.frag) {
    if (!e.strLeague.toLowerCase().includes(league.frag)) return null;
  }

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

async function fetchSeason(league, season) {
  try {
    const data = await api(`eventsseason.php?id=${league.id}&s=${season}`);
    const raw = data.events || [];
    const valid = raw.map(e => normalizeEvent(e, league)).filter(Boolean);
    console.log(`   season: ${raw.length} raw, ${valid.length} valid`);
    return valid;
  } catch (e) {
    console.warn(`   season failed: ${e.message}`);
    return [];
  }
}

async function fetchNext(league) {
  try {
    const data = await api(`eventsnextleague.php?id=${league.id}`);
    const raw = data.events || [];
    const valid = raw.map(e => normalizeEvent(e, league)).filter(Boolean);
    console.log(`   next: ${raw.length} raw, ${valid.length} valid`);
    return valid;
  } catch (e) {
    console.warn(`   next failed: ${e.message}`);
    return [];
  }
}

// ============================================================
// Cycle state
// ============================================================
async function pickNextLeague() {
  const stateSnap = await db.collection("tsdbState").get();
  const doneCodes = new Set();
  stateSnap.forEach(d => doneCodes.add(d.id));
  for (const league of TARGET_LEAGUES) {
    if (!doneCodes.has(league.code)) return league;
  }
  console.log("🔄 All 3 leagues done — resetting cycle");
  const b = db.batch();
  stateSnap.docs.forEach(d => b.delete(d.ref));
  await b.commit();
  return TARGET_LEAGUES[0];
}

async function markLeagueDone(league) {
  await db.collection("tsdbState").doc(league.code).set({
    code: league.code, name: league.name, id: league.id,
    doneAt: Timestamp.now()
  });
}

// ============================================================
// MAIN
// ============================================================
async function main() {
  console.log("TheSportsDB sync started at", new Date().toISOString());

  const league = await pickNextLeague();
  const season = currentSeasonTheSportsDB();
  console.log(`\n═══ Processing: ${league.name} (${league.code}, id=${league.id}) ═══`);
  console.log(`   season: ${season}`);

  // Fetch season history + upcoming in two calls
  const seasonEvents = await fetchSeason(league, season);
  await new Promise(r => setTimeout(r, 3000));
  const nextEvents = await fetchNext(league);

  const finished = seasonEvents.filter(m => m.status === "FINISHED");
  // Merge upcoming from both sources (dedupe by fixtureId)
  const upcomingMap = new Map();
  for (const m of seasonEvents.filter(m => m.status === "SCHEDULED")) upcomingMap.set(m.fixtureId, m);
  for (const m of nextEvents) upcomingMap.set(m.fixtureId, m);
  const upcoming = Array.from(upcomingMap.values());

  console.log(`   finished: ${finished.length}, upcoming: ${upcoming.length}`);

  const allEvents = [...finished, ...upcoming];
  if (allEvents.length === 0) {
    console.log(`   ⚠️ No events returned`);
    await markLeagueDone(league);
    process.exit(0);
  }

  // Write all to /syncMatches
  const batch = db.batch();
  for (const m of allEvents) {
    batch.set(db.collection("syncMatches").doc(m.fixtureId), {
      ...m, updatedAt: Timestamp.now()
    }, { merge: true });
  }
  await batch.commit();

  // Fit + predict
  if (finished.length >= MIN_MATCHES_FOR_MODEL && upcoming.length > 0) {
    const model = fitFromMatches(finished);
    if (model) {
      const predBatch = db.batch();
      let count = 0;
      for (const m of upcoming) {
        const pred = predictFromModel(model, m.home, m.away);
        if (!pred) continue;
        if (!Number.isFinite(pred.xgHome) || !Number.isFinite(pred.xgAway)) continue;
        if (pred.xgHome <= 0.15 || pred.xgAway <= 0.15) continue;
        if (pred.xgHome > 4.5 || pred.xgAway > 4.5) continue;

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
        count++;
      }
      await predBatch.commit();
      console.log(`   ✅ ${count} predictions written`);
    }
  } else {
    console.log(`   Skipping predictions (finished ${finished.length}/${MIN_MATCHES_FOR_MODEL}, upcoming ${upcoming.length})`);
  }

  await markLeagueDone(league);
  console.log(`   ✅ Marked ${league.code} done`);

  const stateSnap = await db.collection("tsdbState").get();
  console.log(`\n📊 Progress: ${stateSnap.size}/${TARGET_LEAGUES.length} leagues`);

  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });