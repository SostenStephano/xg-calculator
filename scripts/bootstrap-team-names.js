// ============================================================
// One-time / periodic bootstrap: builds /teamNameMap from
// predictions + The Odds API events.
// Includes 7-day cooldown to protect Firestore quota.
// CommonJS to match package.json.
// ============================================================

const admin = require("firebase-admin");

const ODDS_API_KEY = process.env.ODDS_API_KEY;
const ODDS_BASE = "https://api.the-odds-api.com/v4";
const FORCE = process.env.FORCE_BOOTSTRAP === "1";
const COOLDOWN_DAYS = 7;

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
  // 7-day cooldown to protect Firestore quota
  if (!FORCE) {
    const meta = await db.collection("oddsMeta").doc("bootstrap").get();
    if (meta.exists) {
      const last = meta.data()?.lastRun?.toDate?.();
      if (last) {
        const days = (Date.now() - last.getTime()) / (1000 * 60 * 60 * 24);
        if (days < COOLDOWN_DAYS) {
          console.log(`⏭️  Bootstrap skipped — last run ${days.toFixed(1)}d ago (cooldown ${COOLDOWN_DAYS}d)`);
          process.exit(0);
        }
      }
    }
  }

  console.log("Loading predictions...");
  const predSnap = await db.collection("predictions").limit(1000).get();

  const fdTeams = new Map();
  predSnap.forEach(d => {
    const p = d.data();
    if (p.homeTeam) fdTeams.set(normalize(p.homeTeam), p.homeTeam);
    if (p.awayTeam) fdTeams.set(normalize(p.awayTeam), p.awayTeam);
  });
  console.log(`Found ${fdTeams.size} unique prediction teams`);
  if (fdTeams.size === 0) process.exit(0);

  // Fetch odds teams in parallel
  const oddsTeamSet = new Set();
  await Promise.all(SPORT_KEYS.map(async key => {
    const teams = await fetchOddsTeamNames(key);
    teams.forEach(t => oddsTeamSet.add(t));
  }));

  const oddsLookup = new Map();
  oddsTeamSet.forEach(name => oddsLookup.set(normalize(name), name));
  console.log(`Found ${oddsTeamSet.size} unique odds teams`);

  let created = 0;
  let updated = 0;
  let matched = 0;
  const toWrite = [];

  for (const [fdNorm, fdName] of fdTeams.entries()) {
    let bestOddsMatch = oddsLookup.get(fdNorm) || null;
    let bestScore = bestOddsMatch ? 1 : 0;

    if (!bestOddsMatch && fdNorm.length >= 5) {
      for (const [oNorm, oName] of oddsLookup.entries()) {
        if (oNorm.length < 5) continue;
        if (fdNorm.includes(oNorm) || oNorm.includes(fdNorm)) {
          const score = Math.min(fdNorm.length, oNorm.length) / Math.max(fdNorm.length, oNorm.length);
          if (score >= 0.75 && score > bestScore) {
            bestScore = score;
            bestOddsMatch = oName;
          }
        }
      }
    }

    const canonicalId = slugify(fdName);
    toWrite.push({
      id: canonicalId,
      data: {
        canonicalId,
        canonicalName: fdName,
        aliases: {
          "football-data.org": fdName,
          "the-odds-api": bestOddsMatch || null,
        },
        updatedAt: FieldValue.serverTimestamp(),
      },
      matched: !!bestOddsMatch,
      score: bestScore,
    });
    if (bestOddsMatch) matched++;
  }

  // Batched writes (400 per batch)
  const BATCH_SIZE = 400;
  for (let i = 0; i < toWrite.length; i += BATCH_SIZE) {
    const chunk = toWrite.slice(i, i + BATCH_SIZE);
    const batch = db.batch();
    for (const item of chunk) {
      batch.set(db.collection("teamNameMap").doc(item.id), item.data, { merge: true });
    }
    await batch.commit();
    chunk.forEach(item => {
      if (item.matched) {
        console.log(`✅ ${item.data.canonicalName} → "${item.data.aliases["the-odds-api"]}" (${item.score.toFixed(2)})`);
      } else {
        console.log(`⚠️ ${item.data.canonicalName} → NO MATCH`);
      }
    });
    created += chunk.length;
  }

  // Mark cooldown timestamp
  await db.collection("oddsMeta").doc("bootstrap").set({
    lastRun: FieldValue.serverTimestamp(),
    teamsProcessed: toWrite.length,
    teamsMatched: matched,
  }, { merge: true });

  console.log(`\n✅ Done: ${created} teams written, ${matched}/${fdTeams.size} matched`);
  process.exit(0);
}

main().catch(e => {
  console.error("FATAL:", e);
  process.exit(1);
});