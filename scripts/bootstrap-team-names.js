// ============================================================
// Bootstrap /teamNameMap from ALL predictions teams.
// Matches against The Odds API teams regardless of league ID.
// CommonJS to match package.json.
// ============================================================

const admin = require("firebase-admin");

const ODDS_API_KEY = process.env.ODDS_API_KEY;
const ODDS_BASE = "https://api.the-odds-api.com/v4";

if (!process.env.FIREBASE_SERVICE_ACCOUNT || !ODDS_API_KEY) {
  console.error("Missing FIREBASE_SERVICE_ACCOUNT or ODDS_API_KEY");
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

function normalize(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(fc|afc|cf|sc|club|de|the)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

function slugify(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

async function fetchAllOddsTeams() {
  const teams = new Set();
  for (const key of SPORT_KEYS) {
    try {
      const res = await fetch(`${ODDS_BASE}/sports/${key}/events?apiKey=${ODDS_API_KEY}`);
      if (!res.ok) continue;
      const events = await res.json();
      for (const ev of events) {
        if (ev.home_team) teams.add(ev.home_team);
        if (ev.away_team) teams.add(ev.away_team);
      }
    } catch (e) {
      console.warn(`  Odds API error for ${key}: ${e.message}`);
    }
  }
  return Array.from(teams);
}

async function main() {
  console.log("Loading predictions...");
  const predSnap = await db.collection("predictions").limit(1000).get();

  const fdTeams = new Map(); // normalized -> original name
  predSnap.forEach(d => {
    const p = d.data();
    if (p.homeTeam) fdTeams.set(normalize(p.homeTeam), p.homeTeam);
    if (p.awayTeam) fdTeams.set(normalize(p.awayTeam), p.awayTeam);
  });

  console.log(`Found ${fdTeams.size} unique teams in predictions`);
  if (fdTeams.size === 0) return process.exit(0);

  const oddsTeams = await fetchAllOddsTeams();
  console.log(`Found ${oddsTeams.length} unique teams in The Odds API\n`);

  let created = 0, updated = 0, matched = 0;

  for (const [fdNorm, fdName] of fdTeams.entries()) {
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
        if (score > bestScore) { bestScore = score; bestOddsMatch = oddsName; }
      }
      let prefix = 0;
      while (prefix < fdNorm.length && prefix < oddsNorm.length && fdNorm[prefix] === oddsNorm[prefix]) prefix++;
      const prefixScore = prefix / Math.max(fdNorm.length, oddsNorm.length);
      if (prefixScore > 0.65 && prefixScore > bestScore) {
        bestScore = prefixScore;
        bestOddsMatch = oddsName;
      }
    }

    const canonicalId = slugify(fdName);
    const docRef = db.collection("teamNameMap").doc(canonicalId);
    const existing = await docRef.get();

    const payload = {
      canonicalId,
      canonicalName: fdName,
      aliases: {
        "football-data.org": fdName,
        "the-odds-api": bestOddsMatch || null,
      },
      updatedAt: FieldValue.serverTimestamp(),
    };

    await docRef.set(payload, { merge: true });
    if (existing.exists) updated++; else created++;

    if (bestOddsMatch) {
      matched++;
      console.log(`✅ ${fdName}  →  "${bestOddsMatch}" (${bestScore.toFixed(2)})`);
    } else {
      console.log(`⚠️ ${fdName}  →  NO MATCH`);
    }
  }

  console.log(`\nSummary: ${created} created, ${updated} updated, ${matched}/${fdTeams.size} matched`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });