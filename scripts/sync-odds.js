// ============================================================
// Sync pre-match odds from The Odds API.
// Matches by team names + kickoff time (no leagueId filter).
// ============================================================

const admin = require("firebase-admin");

const ODDS_API_KEY = process.env.ODDS_API_KEY;
const ODDS_BASE = "https://api.the-odds-api.com/v4";

if (!ODDS_API_KEY || !process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("Missing ODDS_API_KEY or FIREBASE_SERVICE_ACCOUNT");
  process.exit(1);
}

if (!admin.apps.length) {
  admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
  });
}
const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

const SPORT_KEYS = [
  "soccer_epl",
  "soccer_spain_la_liga",
  "soccer_germany_bundesliga",
  "soccer_italy_serie_a",
  "soccer_france_ligue_one",
  "soccer_uefa_champs_league",
];

const PREFERRED_BOOKS = ["pinnacle", "betfair_ex_eu", "williamhill", "unibet_eu"];

let lastHeaders = { remaining: null, used: null };

function captureQuotaHeaders(res) {
  const r = res.headers.get("x-requests-remaining");
  const u = res.headers.get("x-requests-used");
  if (r != null) lastHeaders.remaining = parseInt(r, 10);
  if (u != null) lastHeaders.used = parseInt(u, 10);
}

async function apiGet(path, params) {
  const url = new URL(ODDS_BASE + path);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url);
  captureQuotaHeaders(res);
  if (!res.ok) throw new Error(`Odds API ${res.status}: ${await res.text()}`);
  return res.json();
}

function normalize(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(fc|afc|cf|sc|club|de|the)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

let teamAliases = {};

async function loadTeamAliases() {
  const snap = await db.collection("teamNameMap").get();
  snap.forEach(d => {
    const data = d.data();
    const canonical = data.canonicalName;
    const aliases = data.aliases || {};
    const all = [canonical];
    Object.values(aliases).forEach(v => {
      if (Array.isArray(v)) all.push(...v);
      else if (v) all.push(v);
    });
    all.forEach(name => { if (name) teamAliases[normalize(name)] = canonical; });
  });
  console.log(`Loaded ${Object.keys(teamAliases).length} team aliases`);
}

function matchTeamName(rawName) {
  const norm = normalize(rawName);
  return teamAliases[norm] || rawName;
}

function extractBestOdds(event) {
  const books = event.bookmakers || [];
  if (!books.length) return null;

  for (const key of PREFERRED_BOOKS) {
    const book = books.find(b => b.key === key);
    if (!book) continue;
    const h2h = book.markets?.find(m => m.key === "h2h");
    if (!h2h) continue;
    const home = h2h.outcomes.find(o => o.name === event.home_team);
    const away = h2h.outcomes.find(o => o.name === event.away_team);
    const draw = h2h.outcomes.find(o => o.name === "Draw");
    if (home && away && draw) {
      return { bookmaker: key, odds: { home: home.price, draw: draw.price, away: away.price }, bookCount: books.length };
    }
  }

  const all = [];
  for (const book of books) {
    const h2h = book.markets?.find(m => m.key === "h2h");
    if (!h2h) continue;
    const home = h2h.outcomes.find(o => o.name === event.home_team);
    const away = h2h.outcomes.find(o => o.name === event.away_team);
    const draw = h2h.outcomes.find(o => o.name === "Draw");
    if (home && away && draw) all.push({ home: home.price, draw: draw.price, away: draw.price });
  }
  if (!all.length) return null;

  const avg = k => all.reduce((s, o) => s + o[k], 0) / all.length;
  return { bookmaker: "average", odds: { home: avg("home"), draw: avg("draw"), away: avg("away") }, bookCount: all.length };
}

function oddsToProbs(odds) {
  const inv = [1 / odds.home, 1 / odds.draw, 1 / odds.away];
  const sum = inv[0] + inv[1] + inv[2];
  return { home: inv[0] / sum, draw: inv[1] / sum, away: inv[2] / sum };
}

// Load ALL predictions once, match by normalized team names + kickoff window
let allPredictionsCache = [];

async function loadPredictions() {
  const snap = await db.collection("predictions").limit(500).get();
  allPredictionsCache = [];
  snap.forEach(d => allPredictionsCache.push({ id: d.id, ...d.data() }));
  console.log(`Loaded ${allPredictionsCache.length} predictions for matching`);
}

function findFixtureForEvent(event) {
  const eHome = normalize(matchTeamName(event.home_team));
  const eAway = normalize(matchTeamName(event.away_team));
  const eTime = new Date(event.commence_time).getTime();

  let best = null, bestDelta = Infinity;

  for (const p of allPredictionsCache) {
    const pTime = p.kickoff?.toDate?.()?.getTime?.() || new Date(p.kickoff).getTime();
    const delta = Math.abs(pTime - eTime);
    if (delta > 24 * 3600 * 1000) continue;

    const pHome = normalize(matchTeamName(p.homeTeam));
    const pAway = normalize(matchTeamName(p.awayTeam));

    // direct or partial team match (either orientation)
    const direct = pHome === eHome && pAway === eAway;
    const swapped = pHome === eAway && pAway === eHome;
    const partial =
      (pHome.includes(eHome) || eHome.includes(pHome)) &&
      (pAway.includes(eAway) || eAway.includes(pAway));

    if ((direct || swapped || partial) && delta < bestDelta) {
      bestDelta = delta;
      best = { id: p.id, data: p };
    }
  }
  return best;
}

async function syncOdds() {
  await loadTeamAliases();
  await loadPredictions();

  console.log("Starting odds sync...");
  const results = [];
  let requestsUsed = 0;

  for (const sportKey of SPORT_KEYS) {
    try {
      const events = await apiGet(`/sports/${sportKey}/odds`, {
        apiKey: ODDS_API_KEY,
        regions: "eu",
        markets: "h2h",
        oddsFormat: "decimal",
      });
      requestsUsed++;

      let written = 0;
      for (const ev of events) {
        const fixture = findFixtureForEvent(ev);
        if (!fixture) continue;
        const best = extractBestOdds(ev);
        if (!best) continue;

        await db.collection("closingOdds").doc(fixture.id).set({
          fixtureId: fixture.id,
          eventId: ev.id,
          sportKey,
          leagueName: fixture.data.leagueName || "",
          homeTeam: fixture.data.homeTeam,
          awayTeam: fixture.data.awayTeam,
          kickoff: fixture.data.kickoff,
          bookmaker: best.bookmaker,
          bookCount: best.bookCount,
          odds: best.odds,
          impliedProbs: oddsToProbs(best.odds),
          fetchedAt: FieldValue.serverTimestamp(),
          source: "the-odds-api",
          requestsRemaining: lastHeaders.remaining,
        }, { merge: true });
        written++;
      }

      console.log(`  ${sportKey}: ${written}/${events.length} matched`);
      results.push({ sportKey, written, total: events.length });

      if (lastHeaders.remaining != null && lastHeaders.remaining < 50) break;
    } catch (e) {
      console.error(`  Failed ${sportKey}: ${e.message}`);
      results.push({ sportKey, error: e.message });
    }
  }

  const totalWritten = results.reduce((s, r) => s + (r.written || 0), 0);
  await db.collection("oddsSyncLog").add({
    timestamp: FieldValue.serverTimestamp(),
    requestsUsed,
    requestsRemaining: lastHeaders.remaining,
    eventsWritten: totalWritten,
    results,
  });
  await db.collection("oddsMeta").doc("quota").set({
    lastSync: FieldValue.serverTimestamp(),
    requestsRemaining: lastHeaders.remaining,
    requestsUsed: lastHeaders.used,
    requestsUsedThisSync: requestsUsed,
  }, { merge: true });

  console.log(`\n✅ Sync complete: ${totalWritten} odds written, ${requestsUsed} requests used`);
  console.log(`Quota remaining: ${lastHeaders.remaining}`);
  process.exit(0);
}

syncOdds().catch(e => { console.error("FATAL:", e); process.exit(1); });