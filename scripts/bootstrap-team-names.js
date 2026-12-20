// ============================================================
// One-time bootstrap: build /teamNameMap from existing
// /predictions data. Adds The Odds API aliases by fetching
// their team lists. Safe to run repeatedly.
// ============================================================

import admin from "firebase-admin";

const ODDS_API_KEY = process.env.ODDS_API_KEY;
const ODDS_BASE = "https://api.the-odds-api.com/v4";

if (!process.env.FIREBASE_SERVICE_ACCOUNT) {
  console.error("FIREBASE_SERVICE_ACCOUNT not set");
  process.exit(1);
}
if (!ODDS_API_KEY) {
  console.error("ODDS_API_KEY not set");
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

function normalize(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(fc|afc|cf|sc)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function slugify(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

async function fetchOddsTeamNames(sportKey) {
  try {
    const url = `${ODDS_BASE}/sports/${sportKey}/events?apiKey=${ODDS_API_KEY}`;
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`  Odds API ${res.status} for ${sportKey}`);
      return [];
    }
    const events = await res.json();
    const teams = new Set();
    for (const ev of events) {
      if (ev.home_team) teams.add(ev.home_team);
      if (ev.away_team) teams.add(ev.away_team);
    }
    return Array.from(teams);
  } catch (e) {
    console.warn(`  Failed fetching events for ${sportKey}: ${e.message}`);
    return [];
  }
}

async function main() {
  console.log("Loading existing predictions...");
  const predSnap = await db.collection("predictions").limit(1000).get();

  const fdTeamsByLeague = {};
  predSnap.forEach(d => {
    const p = d.data();
    if (!p.leagueId) return;
    if (!fdTeamsByLeague[p.leagueId]) fdTeamsByLeague[p.leagueId] = new Set();
    if (p.homeTeam) fdTeamsByLeague[p.leagueId].add(p.homeTeam);
    if (p.awayTeam) fdTeamsByLeague[p.leagueId].add(p.awayTeam);
  });

  console.log("Football-data.org teams per league:");
  for (const [leagueId, teams] of Object.entries(fdTeamsByLeague)) {
    console.log(`  ${leagueId}: ${teams.size} teams`);
  }

  let created = 0;
  let updated = 0;

  for (const league of LEAGUES) {
    const fdTeams = fdTeamsByLeague[league.footballDataId];
    if (!fdTeams || fdTeams.size === 0) {
      console.log(`\nSkipping ${league.name} — no football-data.org teams`);
      continue;
    }

    console.log(`\nProcessing ${league.name}...`);
    const oddsTeams = await fetchOddsTeamNames(league.sportKey);
    console.log(`  Odds API: ${oddsTeams.length} unique teams`);

    for (const fdName of fdTeams) {
      const canonicalId = slugify(fdName);
      const fdNorm = normalize(fdName);

      let bestOddsMatch = null;
      let bestScore = 0;

      for (const oddsName of oddsTeams) {
        const oddsNorm = normalize(oddsName);
        if (fdNorm === oddsNorm) {
          bestOddsMatch = oddsName;
          bestScore = 100;
          break;
        }
        if (fdNorm.includes(oddsNorm) || oddsNorm.includes(fdNorm)) {
          const score = Math.min(fdNorm.length, oddsNorm.length) / Math.max(fdNorm.length, oddsNorm.length);
          if (score > bestScore) {
            bestScore = score;
            bestOddsMatch = oddsName;
          }
        }
        let prefixLen = 0;
        while (prefixLen < fdNorm.length && prefixLen < oddsNorm.length && fdNorm[prefixLen] === oddsNorm[prefixLen]) {
          prefixLen++;
        }
        const prefixScore = prefixLen / Math.max(fdNorm.length, oddsNorm.length);
        if (prefixScore > 0.6 && prefixScore > bestScore) {
          bestScore = prefixScore;
          bestOddsMatch = oddsName;
        }
      }

      const mapDoc = {
        canonicalId,
        canonicalName: fdName,
        leagueId: league.footballDataId,
        leagueName: league.name,
        aliases: {
          "football-data.org": fdName,
          "the-odds-api": bestOddsMatch || null,
        },
        updatedAt: FieldValue.serverTimestamp(),
      };

      const docRef = db.collection("teamNameMap").doc(canonicalId);
      const existing = await docRef.get();

      if (existing.exists) {
        await docRef.set(mapDoc, { merge: true });
        updated++;
      } else {
        await docRef.set(mapDoc);
        created++;
      }

      if (bestOddsMatch) {
        console.log(`  ✅ ${fdName} → "${bestOddsMatch}" (score ${bestScore.toFixed(2)})`);
      } else {
        console.log(`  ⚠️ ${fdName} — no odds match (will need manual alias)`);
      }
    }
  }

  console.log(`\n✅ Done: ${created} created, ${updated} updated`);
  process.exit(0);
}

main().catch(e => {
  console.error("FATAL:", e);
  process.exit(1);
});