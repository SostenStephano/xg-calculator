// ============================================================
// OpenLigaDB sync — no API key needed
// Fetches German leagues (BL1, BL2, BL3, DFB Pokal)
// Writes to /syncMatches with source="openligadb"
// ============================================================

const admin = require("firebase-admin");
const axios = require("axios");

const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;
const BASE = "https://api.openligadb.de/api";

const LEAGUES = [
  { code: "bl1", name: "Bundesliga",    short: "bl1" },
  { code: "bl2", name: "2. Bundesliga", short: "bl2" },
  { code: "bl3", name: "3. Liga",       short: "bl3" },
  { code: "dfb", name: "DFB Pokal",     short: "dfb" },
];

if (!SA_JSON) { console.error("Missing FIREBASE_SERVICE_ACCOUNT"); process.exit(1); }
let sa;
try { sa = JSON.parse(SA_JSON); }
catch (e) { sa = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }

if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

async function getLeagueMatches(shortCode, season) {
  const url = `${BASE}/getmatchdata/${shortCode}/${season}`;
  const res = await axios.get(url, { timeout: 20000 });
  return res.data || [];
}

function normalizeMatch(m, league) {
  const final = m.matchResults?.find(r => r.resultTypeID === 2); // 2 = final result
  const homeGoals = final?.pointsTeam1 ?? null;
  const awayGoals = final?.pointsTeam2 ?? null;
  const isFinished = final != null;

  return {
    fixtureId: `oldb_${league.code}_${m.matchID}`,
    home: m.team1?.teamName,
    away: m.team2?.teamName,
    homeGoals,
    awayGoals,
    status: isFinished ? "FINISHED" : "SCHEDULED",
    utcDate: m.matchDateTimeUTC || m.matchDateTime
  };
}

async function main() {
  console.log("OpenLigaDB sync started at", new Date().toISOString());
  const season = new Date().getUTCMonth() >= 6
    ? new Date().getUTCFullYear()
    : new Date().getUTCFullYear() - 1;

  console.log(`Season: ${season}`);
  let total = 0;

  for (const league of LEAGUES) {
    try {
      console.log(`\n─── ${league.name} (${league.code}) ───`);
      const matches = await getLeagueMatches(league.code, season);
      console.log(`   ${matches.length} matches fetched`);

      const ops = matches
        .map(m => normalizeMatch(m, league))
        .filter(m => m.home && m.away)
        .map(m => ({
          type: "set",
          ref: db.collection("syncMatches").doc(m.fixtureId),
          data: {
            ...m,
            source: "openligadb",
            leagueId: `oldb_${league.code}`,
            leagueCode: league.code,
            leagueName: league.name,
            updatedAt: Timestamp.now()
          }
        }));

      for (let i = 0; i < ops.length; i += 400) {
        const chunk = ops.slice(i, i + 400);
        const b = db.batch();
        chunk.forEach(op => b.set(op.ref, op.data, { merge: true }));
        await b.commit();
      }

      total += ops.length;
      await new Promise(r => setTimeout(r, 500));
    } catch (e) {
      console.error(`   ${league.name} failed: ${e.message}`);
    }
  }

  console.log(`\n✅ OpenLigaDB sync: ${total} matches written`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });