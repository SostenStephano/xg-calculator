// ============================================================
// Weekly calibration analysis.
// Compares model probabilities vs actual outcomes AND vs
// market implied probabilities.
// Run weekly: node scripts/analyze-calibration.js
// ============================================================

import { db } from "./firebase-admin.js";

async function analyzeOutcomeCalibration() {
  const accSnap = await db.collection("accuracy").get();
  const rows = [];
  accSnap.forEach(d => {
    const data = d.data();
    if (!data.predicted || !data.actual) return;
    const p = data.predicted;
    rows.push({
      pH: p.probHome, pD: p.probDraw, pA: p.probAway,
      actual: data.actual.outcome,
      predictedOutcome: p.probHome >= p.probDraw && p.probHome >= p.probAway ? "H"
        : p.probAway >= p.probDraw ? "A" : "D",
      topProb: Math.max(p.probHome, p.probDraw, p.probAway),
    });
  });

  if (rows.length === 0) {
    console.log("No accuracy data yet.");
    return;
  }

  const buckets = Array.from({ length: 10 }, () => ({ n: 0, correct: 0 }));
  for (const r of rows) {
    const bucketIdx = Math.min(9, Math.floor(r.topProb * 10));
    const correct = r.predictedOutcome === r.actual;
    buckets[bucketIdx].n++;
    if (correct) buckets[bucketIdx].correct++;
  }

  console.log("\n=== OUTCOME CALIBRATION (model only) ===");
  console.log("Bucket     | N   | Predicted | Actual  | Diff");
  console.log("-----------|-----|-----------|---------|-------");
  for (let i = 0; i < 10; i++) {
    const b = buckets[i];
    if (b.n === 0) continue;
    const predicted = (i + 0.5) / 10;
    const actual = b.correct / b.n;
    const diff = (actual - predicted) * 100;
    const flag = Math.abs(diff) >= 10 ? " ⚠️" : "";
    console.log(
      `${(i * 10).toString().padStart(2)}-${((i + 1) * 10).toString().padStart(2)}%` +
      `     | ${b.n.toString().padStart(3)} ` +
      `| ${(predicted * 100).toFixed(1).padStart(8)}% ` +
      `| ${(actual * 100).toFixed(1).padStart(6)}% ` +
      `| ${diff >= 0 ? "+" : ""}${diff.toFixed(1)}pp${flag}`
    );
  }

  let totalBrier = 0, totalN = 0;
  for (const r of rows) {
    const av = [r.actual === "H" ? 1 : 0, r.actual === "D" ? 1 : 0, r.actual === "A" ? 1 : 0];
    const pv = [r.pH, r.pD, r.pA];
    let b = 0;
    for (let i = 0; i < 3; i++) b += Math.pow(pv[i] - av[i], 2);
    totalBrier += b / 3;
    totalN++;
  }
  console.log(`\nTotal matches: ${totalN}`);
  console.log(`Avg Brier score: ${(totalBrier / totalN).toFixed(4)} (lower is better, 0.25 = random)`);
}

async function analyzeMarketComparison() {
  const oddsSnap = await db.collection("closingOdds").get();
  const oddsByFixture = {};
  oddsSnap.forEach(d => { oddsByFixture[d.id] = d.data(); });

  const accSnap = await db.collection("accuracy").get();
  const rows = [];
  accSnap.forEach(d => {
    const data = d.data();
    if (!data.predicted || !data.actual) return;
    const odds = oddsByFixture[d.id];
    if (!odds) return;
    rows.push({
      pH: data.predicted.probHome,
      pD: data.predicted.probDraw,
      pA: data.predicted.probAway,
      mH: odds.impliedProbs.home,
      mD: odds.impliedProbs.draw,
      mA: odds.impliedProbs.away,
      actual: data.actual.outcome,
    });
  });

  if (rows.length === 0) {
    console.log("\n=== MARKET COMPARISON ===\nNo matches with both model + market data yet.");
    return;
  }

  const calcBrier = (pv, av) => {
    let b = 0;
    for (let i = 0; i < 3; i++) b += Math.pow(pv[i] - av[i], 2);
    return b / 3;
  };

  let modelBrier = 0, marketBrier = 0, blendBrier = 0;
  for (const r of rows) {
    const av = [r.actual === "H" ? 1 : 0, r.actual === "D" ? 1 : 0, r.actual === "A" ? 1 : 0];
    const mpv = [r.pH, r.pD, r.pA];
    const mkv = [r.mH, r.mD, r.mA];
    const bpv = mpv.map((p, i) => 0.3 * p + 0.7 * mkv[i]);
    modelBrier += calcBrier(mpv, av);
    marketBrier += calcBrier(mkv, av);
    blendBrier += calcBrier(bpv, av);
  }
  const n = rows.length;
  console.log(`\n=== MARKET COMPARISON (n=${n}) ===`);
  console.log(`Model Brier:   ${(modelBrier / n).toFixed(4)}`);
  console.log(`Market Brier:  ${(marketBrier / n).toFixed(4)}`);
  console.log(`Blend Brier:   ${(blendBrier / n).toFixed(4)}  (30% model / 70% market)`);

  if (marketBrier < modelBrier) {
    console.log(`\n✅ Market is better than model by ${((modelBrier - marketBrier) / n * 100).toFixed(2)}pp Brier`);
    console.log(`   Consider using market-blend for predictions or as calibration signal.`);
  } else {
    console.log(`\n⚠️ Model is close to or better than market — nice!`);
  }

  const marketTopCorrect = rows.filter(r => {
    const mPred = r.mH >= r.mD && r.mH >= r.mA ? "H" : r.mA >= r.mD ? "A" : "D";
    return mPred === r.actual;
  }).length;
  const modelTopCorrect = rows.filter(r => {
    const pPred = r.pH >= r.pD && r.pH >= r.pA ? "H" : r.pA >= r.pD ? "A" : "D";
    return pPred === r.actual;
  }).length;
  console.log(`\nTop-pick accuracy: model ${(modelTopCorrect / n * 100).toFixed(1)}% vs market ${(marketTopCorrect / n * 100).toFixed(1)}%`);
}

async function main() {
  await analyzeOutcomeCalibration();
  await analyzeMarketComparison();
  process.exit(0);
}

main().catch(e => {
  console.error("FATAL:", e);
  process.exit(1);
});