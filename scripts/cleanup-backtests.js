// ============================================================
// One-off cleanup: delete all old backtest docs from /accuracy
// Run via GitHub Actions (mode = cleanup) or locally.
// ============================================================

const admin = require("firebase-admin");

const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!SA_JSON) {
  console.error("Missing FIREBASE_SERVICE_ACCOUNT");
  process.exit(1);
}

let sa;
try { sa = JSON.parse(SA_JSON); }
catch (e) { sa = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }

if (!admin.apps.length) {
  admin.initializeApp({ credential: admin.credential.cert(sa) });
}
const db = admin.firestore();

async function main() {
  console.log("Searching /accuracy for source == 'backtest'...");

  let totalDeleted = 0;

  // Query by source = "backtest"
  try {
    const snap = await db.collection("accuracy").where("source", "==", "backtest").get();
    console.log(`   Found ${snap.size} docs with source='backtest'`);

    for (let i = 0; i < snap.docs.length; i += 400) {
      const chunk = snap.docs.slice(i, i + 400);
      const batch = db.batch();
      chunk.forEach(d => batch.delete(d.ref));
      await batch.commit();
      totalDeleted += chunk.length;
      console.log(`   Deleted batch: ${totalDeleted}/${snap.size}`);
    }
  } catch (e) {
    console.error("   Query by source failed:", e.message);
  }

  // Also delete docs whose ID starts with "bt__" (old backtest IDs)
  try {
    const allSnap = await db.collection("accuracy").get();
    const btIds = allSnap.docs.filter(d =>
      d.id.startsWith("bt__") ||
      (d.data().source === "backtest") ||
      (d.data().fixtureId && String(d.data().fixtureId).startsWith("bt__"))
    );
    console.log(`   Also found ${btIds.length} docs with bt__ prefix / fixtureId`);

    for (let i = 0; i < btIds.length; i += 400) {
      const chunk = btIds.slice(i, i + 400);
      const batch = db.batch();
      chunk.forEach(d => batch.delete(d.ref));
      await batch.commit();
      totalDeleted += chunk.length;
    }
  } catch (e) {
    console.error("   bt__ sweep failed:", e.message);
  }

  console.log(`\n✅ Total deleted: ${totalDeleted} old backtest docs`);
  console.log("Next: run mode = 'fixtures' to re-grade all finished matches with the new walk-forward logic.");
  process.exit(0);
}

main().catch(e => {
  console.error("FATAL:", e);
  process.exit(1);
});