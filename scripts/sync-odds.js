// ============================================================
// Sync full bookmaker odds (all markets) from The Odds API.
// Stores 1X2, Double Chance, BTTS, Totals, Clean Sheet,
// Correct Score in /closingOdds/{fixtureId}.
// ============================================================

const admin = require("firebase-admin");

const ODDS_API_KEY = process.env.ODDS_API_KEY;
const ODDS_BASE = "https://api.the-odds-api.com/v4";
const FORCE = process.env.FORCE_ODDS === "1";
const COOLDOWN_HOURS = 4;
const MIN_QUOTA_BUFFER = 50;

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

// All markets supported on free tier (may not be returned by all bookmakers)
const MARKETS = [
  "h2h",
  "totals",
  "btts",
  "draw_no_bet",
  "double_chance",
  "alternate_totals",
  "correct_score",
];

let lastHeaders = { remaining: null, used: null };

function captureQuotaHeaders(res) {
  const r = res.headers.get("x-requests-remaining");
  const u = res.headers.get("x-requests-used");
  if (r != null) lastHeaders.remaining = parseInt(r, 10);
  if (u != null) lastHeaders.used = parseInt(u, 10);
}

function normalize(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(fc|afc|cf|sc|club|de|the)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function oddsToProbs(odds) {
  const inv = [1 / odds.home, 1 / odds.draw, 1 / odds.away];
  const s = inv[0] + inv[1] + inv[2];
  return { home: inv[0] / s, draw: inv[1] / s, away: inv[2] / s };
}

function oddsSignature(odds) {
  const round = (x) => Math.round(x * 100);
  return `${round(odds.home)}|${round(odds.draw)}|${round(odds.away)}`;
}

// Extract odds from a bookmaker market object
function extractOutcomes(market, homeTeam, awayTeam) {
  const out = {};
  if (!market?.outcomes) return out;
  for (const o of market.outcomes) {
    const key = o.name === homeTeam ? "home"
      : o.name === awayTeam ? "away"
      : o.name === "Draw" ? "draw"
      : o.name;
    out[key] = o.price;
  }
  return out;
}

function extractTotals(market) {
  const out = {};
  if (!market?.outcomes) return out;
  for (const o of market.outcomes) {
    const point = o.point;
    const side = o.name.toLowerCase(); // "over" | "under"
    if (!out[point]) out[point] = {};
    out[point][side] = o.price;
  }
  return out;
}

// Find best (sharpest) bookmaker that has h2h
function pickBookmaker(event) {
  const books = event.bookmakers || [];
  for (const key of PREFERRED_BOOKS) {
    const book = books.find(b => b.key === key && b.markets?.some(m => m.key === "h2h"));
    if (book) return book;
  }
  return books.find(b => b.markets?.some(m => m.key === "h2h")) || null;
}

function extractFullOdds(event) {
  const book = pickBookmaker(event);
  if (!book) return null;

  const h2h = book.markets.find(m => m.key === "h2h");
  const h2hOut = extractOutcomes(h2h, event.home_team, event.away_team);
  if (!h2hOut.home || !h2hOut.draw || !h2hOut.away) return null;

  const totals = book.markets.find(m => m.key === "totals");
  const btts = book.markets.find(m => m.key === "btts");
  const dc = book.markets.find(m => m.key === "double_chance");
  const cs = book.markets.find(m => m.key === "correct_score");
  const spreads = book.markets.find(m => m.key === "spreads");

  return {
    bookmaker: book.key,
    bookCount: (event.bookmakers || []).length,
    odds: h2hOut,
    totals: totals ? extractTotals(totals) : {},
    btts: btts ? extractOutcomes(btts, event.home_team, event.away_team) : null,
    doubleChance: dc ? extractOutcomes(dc, event.home_team, event.away_team) : null,
    correctScore: cs ? extractOutcomes(cs, event.home_team, event.away_team) : null,
    spreads: spreads ? spreads.outcomes : null,
  };
}

async function fetchOdds(sportKey) {
  const url = `${ODDS_BASE}/sports/${sportKey}/odds` +
    `?apiKey=${ODDS_API_KEY}` +
    `&regions=eu` +
    `&markets=${MARKETS.join(",")}` +
    `&oddsFormat=decimal`;
  const res = await fetch(url);
  captureQuotaHeaders(res);
  if (!res.ok) throw new Error(`Odds API ${res.status}: ${await res.text()}`);
  return res.json();
}

async function shouldSkipByCooldown() {
  if (FORCE) return false;
  const meta = await db.collection("oddsMeta").doc("quota").get();
  if (!meta.exists) return false;
  const last = meta.data()?.lastSync?.toDate?.();
  if (!last) return false;
  const hours = (Date.now() - last.getTime()) / 3600000;
  if (hours < COOLDOWN_HOURS) {
    console.log(`⏭️  Skipping odds sync — last run ${hours.toFixed(1)}h ago`);
    return true;
  }
  return false;
}

async function loadContext() {
  const aliasSnap = await db.collection("teamNameMap").get();
  const aliasMap = new Map();
  aliasSnap.forEach(d => {
    const data = d.data();
    const canonical = data.canonicalName;
    [canonical, ...Object.values(data.aliases || {}).flat()].forEach(n => {
      if (n) aliasMap.set(normalize(n), canonical);
    });
  });

  const now = Date.now();
  const predSnap = await db.collection("predictions").limit(400).get();
  const preds = [];
  predSnap.forEach(d => {
    const p = d.data();
    const t = p.kickoff?.toDate?.()?.getTime?.() || new Date(p.kickoff).getTime();
    if (t >= now - 2 * 3600 * 1000) preds.push({ id: d.id, ...p });
  });

  const existingSnap = await db.collection("closingOdds").get();
  const existingSigs = new Map();
  existingSnap.forEach(d => {
    const data = d.data();
    if (data.odds && data.bookmaker) {
      existingSigs.set(d.id, oddsSignature(data.odds));
    }
  });

  console.log(`Loaded ${aliasMap.size} aliases, ${preds.length} predictions, ${existingSigs.size} existing odds`);
  return { aliasMap, preds, existingSigs };
}

function findFixtureForEvent(event, aliasMap, preds) {
  const eHome = normalize(aliasMap.get(normalize(event.home_team)) || event.home_team);
  const eAway = normalize(aliasMap.get(normalize(event.away_team)) || event.away_team);
  const eTime = new Date(event.commence_time).getTime();

  for (const p of preds) {
    const pTime = p.kickoff?.toDate?.()?.getTime?.() || new Date(p.kickoff).getTime();
    if (Math.abs(pTime - eTime) > 24 * 3600 * 1000) continue;

    const pH = normalize(aliasMap.get(normalize(p.homeTeam)) || p.homeTeam);
    const pA = normalize(aliasMap.get(normalize(p.awayTeam)) || p.awayTeam);

    if (pH === eHome && pA === eAway) return p;
    if (pH === eAway && pA === eHome) return p;
    if (pH.length >= 5 && pA.length >= 5 &&
        pH.includes(eHome) && pA.includes(eAway)) return p;
  }
  return null;
}

async function main() {
  if (await shouldSkipByCooldown()) process.exit(0);

  const meta = await db.collection("oddsMeta").doc("quota").get();
  if (meta.exists && !FORCE) {
    const rem = meta.data().requestsRemaining;
    if (rem != null && rem < MIN_QUOTA_BUFFER) {
      console.warn(`⚠️ Quota low (${rem} remaining) — skipping sync`);
      process.exit(0);
    }
  }

  const { aliasMap, preds, existingSigs } = await loadContext();

  let requestsUsed = 0;
  let written = 0;
  let skippedUnchanged = 0;
  const toWrite = [];

  for (const sportKey of SPORT_KEYS) {
    try {
      const events = await fetchOdds(sportKey);
      requestsUsed++;

      let leagueWritten = 0;
      for (const ev of events) {
        const fixture = findFixtureForEvent(ev, aliasMap, preds);
        if (!fixture) continue;

        const full = extractFullOdds(ev);
        if (!full) continue;

        const sig = oddsSignature(full.odds);
        if (existingSigs.get(fixture.id) === sig) {
          skippedUnchanged++;
          continue;
        }

        toWrite.push({
          id: fixture.id,
          data: {
            fixtureId: fixture.id,
            eventId: ev.id,
            sportKey,
            leagueName: fixture.leagueName || "",
            homeTeam: fixture.homeTeam,
            awayTeam: fixture.awayTeam,
            kickoff: fixture.kickoff,
            bookmaker: full.bookmaker,
            bookCount: full.bookCount,
            odds: full.odds,
            totals: full.totals,
            btts: full.btts,
            doubleChance: full.doubleChance,
            correctScore: full.correctScore,
            spreads: full.spreads,
            impliedProbs: oddsToProbs(full.odds),
            oddsSignature: sig,
            fetchedAt: FieldValue.serverTimestamp(),
            source: "the-odds-api",
            requestsRemaining: lastHeaders.remaining,
          },
        });
        leagueWritten++;
      }

      console.log(`  ${sportKey}: ${leagueWritten} new/changed`);

      if (lastHeaders.remaining != null && lastHeaders.remaining < MIN_QUOTA_BUFFER) {
        console.warn("  Quota buffer reached — stopping");
        break;
      }
    } catch (e) {
      console.error(`  ${sportKey} error: ${e.message}`);
    }
  }

  const BATCH_SIZE = 400;
  for (let i = 0; i < toWrite.length; i += BATCH_SIZE) {
    const chunk = toWrite.slice(i, i + BATCH_SIZE);
    const batch = db.batch();
    for (const item of chunk) {
      batch.set(db.collection("closingOdds").doc(item.id), item.data, { merge: true });
    }
    await batch.commit();
    written += chunk.length;
  }

  await db.collection("oddsSyncLog").add({
    timestamp: FieldValue.serverTimestamp(),
    requestsUsed,
    requestsRemaining: lastHeaders.remaining,
    eventsWritten: written,
    skippedUnchanged,
  });

  try {
    const logs = await db.collection("oddsSyncLog").orderBy("timestamp", "asc").get();
    if (logs.size > 10) {
      const toDelete = logs.docs.slice(0, logs.size - 10);
      const delBatch = db.batch();
      toDelete.forEach(d => delBatch.delete(d.ref));
      await delBatch.commit();
    }
  } catch (e) {
    console.warn("Log cleanup failed:", e.message);
  }

  await db.collection("oddsMeta").doc("quota").set({
    lastSync: FieldValue.serverTimestamp(),
    requestsRemaining: lastHeaders.remaining,
    requestsUsed: lastHeaders.used,
    requestsUsedThisSync: requestsUsed,
  }, { merge: true });

  console.log(`\n✅ Odds sync: ${written} written, ${skippedUnchanged} unchanged, ${requestsUsed} requests`);
  console.log(`Quota remaining: ${lastHeaders.remaining}`);
  process.exit(0);
}

main().catch(e => {
  console.error("FATAL:", e);
  process.exit(1);
});