// ============================================================
// TheSportsDB sync — one league per run
// - Auto-discovers league IDs from all_leagues.php by name
// - Caches IDs in /tsdbLeagueIds
// - Validates event.strLeague matches expected league
// - Fetches next + past for the single league
// - Fits Poisson on accumulated history, writes /predictions
// - Marks league done in /tsdbState → next run picks next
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

// Leagues to sync from TheSportsDB — matched by name via all_leagues.php.
// Names are chosen to match what TheSportsDB returns in strLeague.
const TARGET_LEAGUES = [
  // English
  { code: "ELC",  name: "English Championship",     frag: "Championship" },
  { code: "EL1",  name: "English League One",       frag: "League One" },
  { code: "EL2",  name: "English League Two",       frag: "League Two" },
  // Spanish
  { code: "PD2",  name: "Spanish La Liga 2",        frag: "La Liga 2" },
  // Italian
  { code: "SA2",  name: "Italian Serie B",          frag: "Serie B" },
  // German
  { code: "BL2",  name: "German 2. Bundesliga",     frag: "2. Bundesliga" },
  { code: "BL3",  name: "German 3. Liga",           frag: "3. Liga" },
  // French
  { code: "FL2",  name: "French Ligue 2",           frag: "Ligue 2" },
  // Dutch / Portuguese / Belgian
  { code: "DED",  name: "Dutch Eredivisie",         frag: "Eredivisie" },
  { code: "PPL",  name: "Portuguese Primeira Liga", frag: "Primeira Liga" },
  { code: "BPL",  name: "Belgian Pro League",       frag: "Belgian" },
  // British Isles / Northern Europe
  { code: "SPFL", name: "Scottish Premiership",     frag: "Scottish Premiership" },
  { code: "AUT",  name: "Austrian Bundesliga",      frag: "Austrian Bundesliga" },
  { code: "SSL",  name: "Swiss Super League",       frag: "Swiss Super" },
  { code: "SLD",  name: "Danish Superliga",         frag: "Danish Superliga" },
  { code: "NOR",  name: "Norwegian Eliteserien",    frag: "Eliteserien" },
  { code: "SWE",  name: "Swedish Allsvenskan",      frag: "Allsvenskan" },
  // Central / Eastern Europe
  { code: "POL",  name: "Polish Ekstraklasa",       frag: "Ekstraklasa" },
  { code: "CZE",  name: "Czech First League",       frag: "Czech" },
  { code: "GRE",  name: "Greek Super League",       frag: "Greek Super" },
  { code: "ROM",  name: "Romanian Liga I",          frag: "Liga I" },
  { code: "RUS",  name: "Russian Premier League",   frag: "Russian Premier" },
  { code: "UKR",  name: "Ukrainian Premier League", frag: "Ukrainian Premier" },
  // Americas
  { code: "BSA",  name: "Brazilian Serie A",        frag: "Serie A" },  // Brazilian — verify by country
  { code: "BSB",  name: "Brazilian Serie B",        frag: "Serie B" },  // Brazilian — verify
  { code: "ARG",  name: "Argentinian Primera",      frag: "Argentinian" },
  { code: "MLS",  name: "American MLS",             frag: "Major League Soccer" },
  { code: "LIGAMX", name: "Mexican Liga MX",        frag: "Liga MX" },
  // Asia
  { code: "J1",   name: "Japanese J1 League",       frag: "J1 League" },
  { code: "K1",   name: "Korean K League 1",        frag: "K League 1" },
  { code: "SLL",  name: "Saudi Pro League",         frag: "Saudi" },
  // UEFA Cups
  { code: "CL",   name: "UEFA Champions League",    frag: "Champions League" },
  { code: "EL",   name: "UEFA Europa League",       frag: "Europa League" },
  { code: "UECL", name: "UEFA Conference League",   frag: "Conference League" }
];

// Leagues already covered by football-data.org → skip
const FOOTBALL_DATA_COVERED = new Set([
  "PL", "PD", "SA", "BL1", "FL1", "DED", "PPL", "BSA", "ELC", "CL"
]);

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

// Normalize an event — rejects mismatched leagues
function normalizeEvent(e, league) {
  const home = e.strHomeTeam;
  const away = e.strAwayTeam;
  if (!home || !away) return null;

  // Sanity check: strLeague must include the league fragment
  if (e.strLeague && league.frag) {
    const actual = e.strLeague.toLowerCase();
    const expected = league.frag.toLowerCase();
    if (!actual.includes(expected)) return null;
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

// ============================================================
// League ID discovery — cache in /tsdbLeagueIds
// ============================================================
async function getAllLeaguesFromApi() {
  const data = await api("all_leagues.php");
  return data.leagues || [];
}

async function discoverLeagueId(spec, allLeagues) {
  // First check cache
  const cached = await db.collection("tsdbLeagueIds").doc(spec.code).get();
  if (cached.exists && cached.data().id) {
    return { id: cached.data().id, name: cached.data().name, fromCache: true };
  }

  // Search all_leagues for a match
  const frag = spec.frag.toLowerCase();
  const candidates = allLeagues.filter(l =>
    l.strSport === "Soccer" &&
    l.strLeague.toLowerCase().includes(frag)
  );

  if (candidates.length === 0) return null;

  // Prefer the closest name match (shortest strLeague that contains frag)
  candidates.sort((a, b) => a.strLeague.length - b.strLeague.length);
  const best = candidates[0];

  // Cache it
  await db.collection("tsdbLeagueIds").doc(spec.code).set({
    code: spec.code,
    id: best.idLeague,
    name: best.strLeague,
    discoveredAt: Timestamp.now()
  }, { merge: true });

  return { id: best.idLeague, name: best.strLeague, fromCache: false };
}

// ============================================================
// State — pick next league to process
// ============================================================
async function pickNextLeague() {
  const stateSnap = await db.collection("tsdbState").get();
  const doneCodes = new Set();
  stateSnap.forEach(d => doneCodes.add(d.id));

  // Build resolved league list (skip football-data covered)
  const allLeagues = await getAllLeaguesFromApi();
  const resolved = [];

  for (const spec of TARGET_LEAGUES) {
    if (FOOTBALL_DATA_COVERED.has(spec.code)) continue;
    try {
      const info = await discoverLeagueId(spec, allLeagues);
      if (info) {
        resolved.push({ ...spec, id: info.id, resolvedName: info.name });
      } else {
        console.log(`   ⚠️ Could not resolve ${spec.code} (${spec.frag})`);
      }
      await new Promise(r => setTimeout(r, 1500));
    } catch (e) {
      console.log(`   ⚠️ Resolve failed for ${spec.code}: ${e.message}`);
    }
  }

  console.log(`   Resolved ${resolved.length} leagues`);

  // Pick the first not yet done
  for (const league of resolved) {
    if (!doneCodes.has(league.code)) return league;
  }

  // All done → reset cycle
  console.log("🔄 Cycle complete — resetting state for next cycle");
  const resetBatch = db.batch();
  stateSnap.docs.forEach(d => resetBatch.delete(d.ref));
  await resetBatch.commit();
  return resolved[0];
}

async function markLeagueDone(league) {
  await db.collection("tsdbState").doc(league.code).set({
    code: league.code,
    name: league.name,
    id: league.id,
    doneAt: Timestamp.now()
  });
}

// ============================================================
// MAIN
// ============================================================
async function main() {
  console.log("TheSportsDB sync started at", new Date().toISOString());

  const league = await pickNextLeague();
  if (!league) { console.error("No league resolved — exiting"); process.exit(1); }

  console.log(`\n═══ Processing: ${league.name} (${league.code}) ═══`);
  console.log(`   TSDB id=${league.id}, actual name="${league.resolvedName || league.name}"`);

  // Fetch next + past for this single league
  let nextEvents = [], pastEvents = [];
  try {
    const n = await api(`eventsnextleague.php?id=${league.id}`);
    const rawNext = n.events || [];
    nextEvents = rawNext.map(e => normalizeEvent(e, league)).filter(Boolean);
    console.log(`   next: ${nextEvents.length} valid / ${rawNext.length} raw`);
  } catch (e) {
    console.warn(`   next failed: ${e.message}`);
  }
  await new Promise(r => setTimeout(r, 3000));
  try {
    const p = await api(`eventspastleague.php?id=${league.id}`);
    const rawPast = p.events || [];
    pastEvents = rawPast.map(e => normalizeEvent(e, league)).filter(Boolean);
    console.log(`   past: ${pastEvents.length} valid / ${rawPast.length} raw`);
  } catch (e) {
    console.warn(`   past failed: ${e.message}`);
  }

  const combined = [...pastEvents, ...nextEvents];
  console.log(`   total valid: ${combined.length} events`);

  if (combined.length === 0) {
    console.log(`   ⚠️ No valid events — check ID/fragment`);
    await markLeagueDone(league);
    process.exit(0);
  }

  // Write to /syncMatches
  const batch = db.batch();
  for (const m of combined) {
    batch.set(db.collection("syncMatches").doc(m.fixtureId), {
      ...m, updatedAt: Timestamp.now()
    }, { merge: true });
  }
  await batch.commit();

  // Load history
  const histSnap = await db.collection("syncMatches")
    .where("leagueCode", "==", league.code)
    .where("status", "==", "FINISHED")
    .get();
  const history = histSnap.docs.map(d => d.data());
  console.log(`   history: ${history.length} finished matches`);

  // Fit + predict
  if (history.length >= MIN_MATCHES_FOR_MODEL && nextEvents.length > 0) {
    const model = fitFromMatches(history);
    if (model) {
      const predBatch = db.batch();
      let count = 0;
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
        count++;
      }
      await predBatch.commit();
      console.log(`   ✅ ${count} predictions written`);
    }
  } else {
    console.log(`   Skipping predictions (history ${history.length}/${MIN_MATCHES_FOR_MODEL}, upcoming ${nextEvents.length})`);
  }

  await markLeagueDone(league);
  console.log(`   ✅ Marked ${league.code} done`);

  const stateSnap = await db.collection("tsdbState").get();
  console.log(`\n📊 Progress: ${stateSnap.size}/${TARGET_LEAGUES.length - FOOTBALL_DATA_COVERED.size} leagues`);

  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });