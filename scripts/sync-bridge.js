// ============================================================
// Bridge: builds /leagueXgBaseline/{code} from /teamXg
// Call after sync-sofascore so sync.js has correct league averages.
// ============================================================

const admin = require("firebase-admin");

const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!SA_JSON) { console.error("Missing FIREBASE_SERVICE_ACCOUNT"); process.exit(1); }
let sa;
try { sa = JSON.parse(SA_JSON); }
catch (e) { sa = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

async function main() {
  console.log("Bridge: computing league baselines from /teamXg…");

  const snap = await db.collection("teamXg").get();
  const byLeague = {};
  let totalTeams = 0;

  snap.forEach(d => {
    const t = d.data();
    if (!t.leagueCode || !t.xgFor) return;
    byLeague[t.leagueCode] = byLeague[t.leagueCode] || { teams: 0, xgFor: 0, xgAgainst: 0, goalsFor: 0, goalsAgainst: 0 };
    byLeague[t.leagueCode].teams++;
    byLeague[t.leagueCode].xgFor += t.xgFor;
    byLeague[t.leagueCode].xgAgainst += t.xgAgainst;
    byLeague[t.leagueCode].goalsFor += t.goalsFor || 0;
    byLeague[t.leagueCode].goalsAgainst += t.goalsAgainst || 0;
    totalTeams++;
  });

  const batch = db.batch();
  for (const [code, l] of Object.entries(byLeague)) {
    if (l.teams < 4) continue;
    batch.set(db.collection("leagueXgBaseline").doc(code), {
      leagueCode: code,
      teams: l.teams,
      avgXgFor: l.xgFor / l.teams,
      avgXgAgainst: l.xgAgainst / l.teams,
      avgGoalsFor: l.goalsFor / l.teams,
      avgGoalsAgainst: l.goalsAgainst / l.teams,
      updatedAt: Timestamp.now()
    }, { merge: true });
  }
  await batch.commit();

  console.log(`✅ Bridge: ${Object.keys(byLeague).length} leagues baselined from ${totalTeams} teamXg docs`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });