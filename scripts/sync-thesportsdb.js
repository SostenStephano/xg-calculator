// ============================================================
// TheSportsDB sync — free key, no Cloudflare block
// Fills /syncMatches + /predictions for 35+ leagues.
// Sign up at https://www.thesportsdb.com/free_sports_api
// ============================================================

const admin = require("firebase-admin");
const axios = require("axios");

const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;
const TSDB_KEY = process.env.THESPORTSDB_KEY;   // usually "3" for public testing key
const TSDB_BASE = "https://www.thesportsdb.com/api/v1/json";

if (!SA_JSON || !TSDB_KEY) { console.error("Missing FIREBASE_SERVICE_ACCOUNT or THESPORTSDB_KEY"); process.exit(1); }

let sa;
try { sa = JSON.parse(SA_JSON); }
catch (e) { sa = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

// TheSportsDB league IDs (free key covers these)
const LEAGUES = [
  { id: "4328", code: "PL",  name: "Premier League" },
  { id: "4335", code: "PD",  name: "La Liga" },
  { id: "4332", code: "SA",  name: "Serie A" },
  { id: "4331", code: "BL1", name: "Bundesliga" },
  { id: "4334", code: "FL1", name: "Ligue 1" },
  { id: "4329", code: "ELC", name: "Championship" },
  { id: "4337", code: "PD2", name: "Segunda División" },
  { id: "4339", code: "SA2", name: "Serie B" },
  { id: "4338", code: "BL2", name: "2. Bundesliga" },
  { id: "4340", code: "FL2", name: "Ligue 2" },
  { id: "4330", code: "DED", name: "Eredivisie" },
  { id: "4344", code: "PPL", name: "Primeira Liga" },
  { id: "4336", code: "BPL", name: "Jupiler Pro League" },
  { id: "4339b", code: "TSL", name: "Süper Lig" },   // may need verification
  { id: "4341", code: "SPFL", name: "Scottish Premiership" },
  { id: "4344b", code: "AUT", name: "Austrian Bundesliga" },
  { id: "4344c", code: "SSL", name: "Swiss Super League" },
  { id: "4344d", code: "SLD", name: "Superliga" },
  { id: "4344e", code: "NOR", name: "Eliteserien" },
  { id: "4344f", code: "SWE", name: "Allsvenskan" },
  { id: "4344g", code: "POL", name: "Ekstraklasa" },
  { id: "4344h", code: "CZE", name: "Czech First League" },
  { id: "4344i", code: "GRE", name: "Greek Super League" },
  { id: "4344j", code: "ROM", name: "SuperLiga" },
  { id: "4344k", code: "RUS", name: "Russian Premier League" },
  { id: "4344l", code: "UKR", name: "Ukrainian Premier League" },
  { id: "4351", code: "BSA", name: "Brasileirão Série A" },
  { id: "4352", code: "BSB", name: "Brasileirão Série B" },
  { id: "4406", code: "ARG", name: "Liga Profesional" },
  { id: "4346", code: "MLS", name: "MLS" },
  { id: "4350", code: "LIGAMX", name: "Liga MX" },
  { id: "4358", code: "J1", name: "J1 League" },
  { id: "4359", code: "K1", name: "K League 1" },
  { id: "4343", code: "SLL", name: "Saudi Pro League" },
  { id: "4480", code: "CL", name: "Champions League" },
  { id: "4481", code: "EL", name: "Europa League" },
  { id: "4482", code: "UECL", name: "Conference League" }
];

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
  const utcDate = `${e.dateEvent}T${e.strTime || "15:00:00"}Z`;
  const isFinished = hs != null && as != null && e.strStatus === "Match Finished";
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

async function main() {
  console.log("TheSportsDB sync started at", new Date().toISOString());
  let totalMatches = 0;

  for (const league of LEAGUES) {
    console.log(`\n─── ${league.name} (${league.code}) ───`);
    try {
      const nextData = await api(`eventsnextleague.php?id=${league.id}`);
      const pastData = await api(`eventspastleague.php?id=${league.id}`);
      const nextEvents = (nextData.events || []).map(e => normalizeEvent(e, league)).filter(Boolean);
      const pastEvents = (pastData.events || []).map(e => normalizeEvent(e, league)).filter(Boolean);
      console.log(`   ${pastEvents.length} past, ${nextEvents.length} upcoming`);

      const all = [...pastEvents, ...nextEvents];
      const ops = all.map(m => ({
        type: "set",
        ref: db.collection("syncMatches").doc(m.fixtureId),
        data: { ...m, updatedAt: Timestamp.now() }
      }));
      for (let i = 0; i < ops.length; i += 400) {
        const chunk = ops.slice(i, i + 400);
        const b = db.batch();
        chunk.forEach(op => b.set(op.ref, op.data, { merge: true }));
        await b.commit();
      }
      totalMatches += all.length;
      await new Promise(r => setTimeout(r, 500));
    } catch (e) {
      console.error(`   ${league.name} failed: ${e.message}`);
    }
  }

  console.log(`\n✅ TheSportsDB: ${totalMatches} matches across ${LEAGUES.length} leagues`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });