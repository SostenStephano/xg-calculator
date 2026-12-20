// ============================================================
// Sync pre-match odds from The Odds API (free tier: 500 req/month).
// Runs ~1h before kickoff to capture near-closing odds.
// Writes to /closingOdds/{fixtureId} and /oddsSyncLog/{ts}.
// ============================================================

import admin from "firebase-admin";

const ODDS_API_KEY = process.env.ODDS_API_KEY;
const ODDS_BASE = "https://api.the-odds-api.com/v4";

if (!ODDS_API_KEY) {
  console.error("ODDS_API_KEY not set — exiting");
  process.exit(1);
}
if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("FIREBASE_SERVICE_ACCOUNT not set — exiting");
  process.exit(1);
}

// Initialize Firebase Admin
if (!admin.apps.length) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}
const db = admin.firestore();
const { FieldValue } = admin.firestore;

const LEAGUES = [
  { footballDataId: "2021", sportKey: "soccer_epl",                name: "Premier League" },
  { footballDataId: "2014", sportKey: "soccer_spain_la_liga",      name: "La Liga" },
  { footballDataId: "2002", sportKey: "soccer_germany_bundesliga", name: "Bundesliga" },
  { footballDataId: "2019", sportKey: "soccer_italy_serie_a",      name: "Serie A" },
  { footballDataId: "2015", sportKey: "soccer_france_ligue_one",   name: "Ligue 1" },
  { footballDataId: "2001", sportKey: "soccer_uefa_champs_league", name: "Champions League" },
];

const PREFERRED_BOOKS = ["pinnacle", "betfair_ex_eu", "williamhill", "unibet_eu"];

let lastHeaders = { remaining: null, used: null };

function captureQuotaHeaders(res) {
  const remaining = res.headers.get("x-requests-remaining");
  const used = res.headers.get("x-requests-used");
  if (remaining != null) lastHeaders.remaining = parseInt(remaining, 10);
  if (used != null) lastHeaders.used = parseInt(used, 10);
}

async function apiGet(path, params) {
  const url = new URL(ODDS_BASE + path);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url);
  captureQuotaHeaders(res);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Odds API ${res.status}: ${text}`);
  }
  return res.json();
}

function extractBestOdds(event) {
  const books = event.bookmakers || [];
  if (!books.length) return null;

  for (const key of PREFERRED_BOOKS) {
    const book = books.find(b => b.key === key);
    if (!book) continue;
    const h2h = book.markets?.find(m => m.key === "h2h");
    if (!h2h || !h2h.outcomes?.length) continue;

    const home = h2h.outcomes.find(o => o.name === event.home_team);
    const away = h2h.outcomes.find(o => o.name === event.away_team);
    const draw = h2h.outcomes.find(o => o.name === "Draw");
    if (!home || !away || !draw) continue;

    return {
      bookmaker: key,
      odds: { home: home.price, draw: draw.price, away: away.price },
      bookCount: books.length,
    };
  }

  const allOutcomes = [];
  for (const book of books) {
    const h2h = book.markets?.find(m => m.key === "h2h");
    if (!h2h) continue;
    const home = h2h.outcomes.find(o => o.name === event.home_team);
    const away = h2h.outcomes.find(o => o.name === event.away_team);
    const draw = h2h.outcomes.find(o => o.name === "Draw");
    if (home && away && draw) {
      allOutcomes.push({ home: home.price, draw: draw.price, away: draw.price });
    }
  }
  if (!allOutcomes.length) return null;

  const avg = (key) => allOutcomes.reduce((s, o) => s + o[key], 0) / allOutcomes.length;
  return {
    bookmaker: "average",
    odds: { home: avg("home"), draw: avg("draw"), away: avg("away") },
    bookCount: allOutcomes.length,
  };
}

function oddsToProbs(odds) {
  const inv = [1 / odds.home, 1 / odds.draw, 1 / odds.away];
  const sum = inv[0] + inv[1] + inv[2];
  return { home: inv[0] / sum, draw: inv[1] / sum, away: inv[2] / sum };
}

let teamAliases = {};

function normalize(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(fc|afc|cf|sc)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

async function loadTeamAliases() {
  try {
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
  } catch (e) {
    console.warn("Could not load teamNameMap:", e.message);
  }
}

function matchTeamName(rawName) {
  const norm = normalize(rawName);
  if (teamAliases[norm]) return teamAliases[norm];
  for (const [alias, canonical] of Object.entries(teamAliases)) {
    if (alias.length >= 5 && norm.includes(alias)) return canonical;
  }
  return rawName;
}

async function findFixtureForEvent(event, leagueId) {
  const homeName = matchTeamName(event.home_team);
  const awayName = matchTeamName(event.away_team);
  const kickoffMs = new Date(event.commence_time).getTime();

  const allPreds = await db.collection("predictions")
    .where("leagueId", "==", leagueId)
    .limit(200)
    .get();

  let bestMatch = null;
  let bestDelta = Infinity;

  allPreds.forEach(d => {
    const p = d.data();
    const pKickoff = p.kickoff?.toDate?.()?.getTime?.() || new Date(p.kickoff).getTime();
    const delta = Math.abs(pKickoff - kickoffMs);
    if (delta > 24 * 3600 * 1000) return;

    const pHomeNorm = normalize(matchTeamName(p.homeTeam));
    const pAwayNorm = normalize(matchTeamName(p.awayTeam));
    const eHomeNorm = normalize(homeName);
    const eAwayNorm = normalize(awayName);

    const directMatch = pHomeNorm === eHomeNorm && pAwayNorm === eAwayNorm;
    const fuzzyMatch =
      (pHomeNorm.includes(eHomeNorm) || eHomeNorm.includes(pHomeNorm)) &&
      (pAwayNorm.includes(eAwayNorm) || eAwayNorm.includes(pAwayNorm));

    if ((directMatch || fuzzyMatch) && delta < bestDelta) {
      bestDelta = delta;
      bestMatch = { id: d.id, data: p };
    }
  });

  return bestMatch;
}

async function syncOddsForLeague(league) {
  const events = await apiGet(`/sports/${league.sportKey}/odds`, {
    apiKey: ODDS_API_KEY,
    regions: "eu",
    markets: "h2h",
    oddsFormat: "decimal",
  });

  if (!Array.isArray(events)) {
    throw new Error(`Unexpected response: ${JSON.stringify(events).slice(0, 200)}`);
  }

  let matched = 0;
  let written = 0;
  const errors = [];

  for (const event of events) {
    try {
      const fixture = await findFixtureForEvent(event, league.footballDataId);
      if (!fixture) {
        errors.push({ eventId: event.id, home: event.home_team, away: event.away_team, reason: "no matching fixture" });
        continue;
      }

      const best = extractBestOdds(event);
      if (!best) {
        errors.push({ eventId: event.id, reason: "no valid odds" });
        continue;
      }

      const impliedProbs = oddsToProbs(best.odds);

      await db.collection("closingOdds").doc(fixture.id).set({
        fixtureId: fixture.id,
        eventId: event.id,
        leagueId: league.footballDataId,
        leagueName: league.name,
        homeTeam: fixture.data.homeTeam,
        awayTeam: fixture.data.awayTeam,
        kickoff: fixture.data.kickoff,
        bookmaker: best.bookmaker,
        bookCount: best.bookCount,
        odds: best.odds,
        impliedProbs,
        fetchedAt: FieldValue.serverTimestamp(),
        source: "the-odds-api",
        requestsRemaining: lastHeaders.remaining,
      }, { merge: true });

      matched++;
      written++;
    } catch (e) {
      errors.push({ eventId: event.id, reason: e.message });
    }
  }

  return { matched, written, totalEvents: events.length, errors };
}

async function syncOdds() {
  await loadTeamAliases();

  const meta = await db.collection("oddsMeta").doc("quota").get();
  if (meta.exists) {
    const data = meta.data();
    const lastSync = data.lastSync?.toDate?.();
    const hoursSince = lastSync ? (Date.now() - lastSync.getTime()) / 3600000 : 999;
    if (hoursSince < 12) {
      console.log(`Last odds sync was ${hoursSince.toFixed(1)}h ago — skipping (12h min interval)`);
      return null;
    }
    if (data.requestsRemaining != null && data.requestsRemaining < 50) {
      console.warn(`Quota low (${data.requestsRemaining} remaining) — skipping sync`);
      return null;
    }
  }

  console.log("Starting odds sync...");
  const results = [];
  let requestsUsed = 0;

  for (const league of LEAGUES) {
    try {
      console.log(`  Syncing ${league.name}...`);
      const r = await syncOddsForLeague(league);
      results.push({ league: league.name, ...r });
      requestsUsed++;
      console.log(`    ${r.written}/${r.totalEvents} events matched`);

      if (lastHeaders.remaining != null && lastHeaders.remaining < 50) {
        console.warn("  Quota buffer reached — stopping");
        break;
      }
    } catch (e) {
      console.error(`  Failed ${league.name}:`, e.message);
      results.push({ league: league.name, error: e.message });
    }
  }

  const totalMatched = results.reduce((s, r) => s + (r.matched || 0), 0);
  const totalWritten = results.reduce((s, r) => s + (r.written || 0), 0);

  await db.collection("oddsSyncLog").add({
    timestamp: FieldValue.serverTimestamp(),
    leaguesAttempted: LEAGUES.length,
    leaguesSucceeded: results.filter(r => !r.error).length,
    totalEvents: results.reduce((s, r) => s + (r.totalEvents || 0), 0),
    eventsMatched: totalMatched,
    eventsWritten: totalWritten,
    requestsUsed,
    requestsRemaining: lastHeaders.remaining,
    results,
  });

  await db.collection("oddsMeta").doc("quota").set({
    lastSync: FieldValue.serverTimestamp(),
    requestsRemaining: lastHeaders.remaining,
    requestsUsed: lastHeaders.used,
    requestsUsedThisSync: requestsUsed,
  }, { merge: true });

  console.log(`\n✅ Sync complete: ${totalWritten} odds written, ${requestsUsed} requests used`);
  if (lastHeaders.remaining != null) {
    console.log(`   Quota remaining this month: ${lastHeaders.remaining}`);
  }
  return { totalWritten, requestsUsed, remaining: lastHeaders.remaining };
}

syncOdds()
  .then(r => {
    console.log("Done:", r);
    process.exit(0);
  })
  .catch(e => {
    console.error("FATAL:", e);
    process.exit(1);
  });