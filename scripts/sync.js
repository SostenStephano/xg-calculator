// ============================================================
// Daily Football Data Sync (CommonJS)
// - Fetches fixtures/results from football-data.org
// - Writes /predictions, /results, /syncMatches
// - Walk-forward predicts EVERY finished match per league,
//   grades all markets (1X2, DC, O/U 2.5, BTTS, Exact) and
//   stores in /accuracy/{fixtureId}
// - Heavy full backtest only Sundays or RUN_BACKTEST=1
// ============================================================

const admin = require("firebase-admin");
const axios = require("axios");
const crypto = require("crypto");

const FD_TOKEN = process.env.FOOTBALL_DATA_TOKEN;
const FD_BASE = "https://api.football-data.org/v4";
const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;

const LEAGUES = [
  { code: "PL",  id: 1,  name: "Premier League" },
  { code: "PD",  id: 2,  name: "La Liga" },
  { code: "SA",  id: 3,  name: "Serie A" },
  { code: "BL1", id: 4,  name: "Bundesliga" },
  { code: "FL1", id: 5,  name: "Ligue 1" },
  { code: "DED", id: 6,  name: "Eredivisie" },
  { code: "PPL", id: 7,  name: "Primeira Liga" },
  { code: "BSA", id: 8,  name: "Brasileirão Série A" },
  { code: "ELC", id: 9,  name: "Championship" },
  { code: "CL",  id: 10, name: "UEFA Champions League" },
  { code: "EC",  id: 11, name: "European Championship" },
  { code: "WC",  id: 12, name: "FIFA World Cup" }
];

const RHO = -0.13;
const MAX_GOALS = 9;
const MODEL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const API_DELAY_MS = 6500;
const BATCH_SIZE = 400;
const MIN_TRAIN_MATCHES = 15; // allow walk-forward from early season
const PREV_SEASON_WEIGHT = 0.3;
const DRAW_THRESHOLD = 0.15;

if (!FD_TOKEN) { console.error("Missing FOOTBALL_DATA_TOKEN"); process.exit(1); }
if (!SA_JSON) { console.error("Missing FIREBASE_SERVICE_ACCOUNT"); process.exit(1); }

let serviceAccount;
try { serviceAccount = JSON.parse(SA_JSON); }
catch (e) { serviceAccount = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }

if (!admin.apps.length) {
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
}
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

async function fd(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const url = `${FD_BASE}${path}${qs ? "?" + qs : ""}`;
  const res = await axios.get(url, {
    headers: { "X-Auth-Token": FD_TOKEN },
    timeout: 20000
  });
  return res.data;
}

function currentSeasonStart() {
  const d = new Date();
  return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

async function getCompetitionMatches(code, season) {
  const tries = [season, season + 1, season - 1];
  for (const s of tries) {
    try {
      const data = await fd(`/competitions/${code}/matches`, { season: s });
      const matches = (data.matches || []).map(m => ({
        fixtureId: m.id,
        home: m.homeTeam?.name,
        away: m.awayTeam?.name,
        homeGoals: m.score?.fullTime?.home,
        awayGoals: m.score?.fullTime?.away,
        status: m.status,
        utcDate: m.utcDate
      })).filter(m => m.home && m.away);
      if (matches.length > 5) return { matches, season: s };
    } catch (_) {}
  }
  return { matches: [], season };
}

// ---------- MATH ----------
function logFactorial(k) { let s = 0; for (let i = 2; i <= k; i++) s += Math.log(i); return s; }
function poissonPmf(k, l) { if (l <= 0) return k === 0 ? 1 : 0; return Math.exp(-l + k * Math.log(l) - logFactorial(k)); }
function dixonColesTau(k, h, xh, xa, rho) {
  if (k === 0 && h === 0) return 1 - xh * xa * rho;
  if (k === 0 && h === 1) return 1 + xh * rho;
  if (k === 1 && h === 0) return 1 + xa * rho;
  if (k === 1 && h === 1) return 1 - rho;
  return 1;
}
function buildScoreMatrix(xh, xa, mg, dc, rho) {
  const m = [];
  for (let k = 0; k <= mg; k++) {
    m[k] = [];
    for (let h = 0; h <= mg; h++) {
      let p = poissonPmf(k, xh) * poissonPmf(h, xa);
      if (dc) p *= dixonColesTau(k, h, xh, xa, rho);
      m[k][h] = Math.max(p, 0);
    }
  }
  let t = 0;
  for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) t += m[k][h];
  if (t > 0) for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) m[k][h] /= t;
  return m;
}
function outcomesFromMatrix(m, mg) {
  let pH = 0, pD = 0, pA = 0, pBTTS = 0, pO25 = 0;
  for (let k = 0; k <= mg; k++) {
    for (let h = 0; h <= mg; h++) {
      const p = m[k][h];
      if (k > h) pH += p; else if (k === h) pD += p; else pA += p;
      if (k > 0 && h > 0) pBTTS += p;
      if (k + h > 2.5) pO25 += p;
    }
  }
  return { pH, pD, pA, pBTTS, pO25 };
}
function topScorelines(m, mg, n) {
  const all = [];
  for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) all.push({ k, h, p: m[k][h] });
  all.sort((a, b) => b.p - a.p);
  return all.slice(0, n);
}

function getNextMatchday(scheduled) {
  const sorted = [...scheduled].sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  const seenTeams = new Set();
  const picked = [];
  for (const m of sorted) {
    if (seenTeams.has(m.home) || seenTeams.has(m.away)) continue;
    seenTeams.add(m.home);
    seenTeams.add(m.away);
    picked.push(m);
  }
  return picked;
}

function fitFromMatches(matches, opts = {}) {
  if (matches.length < 10) return null;
  const sorted = [...matches].sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  const n = sorted.length;
  const weights = sorted.map((m) => {
    let w = 1;
    if (opts.weightBySeasonFn) w *= opts.weightBySeasonFn(m);
    return w;
  });
  let wSum = 0, wHome = 0, wAway = 0;
  for (let i = 0; i < n; i++) {
    if (sorted[i].homeGoals == null || sorted[i].awayGoals == null) continue;
    wSum += weights[i];
    wHome += weights[i] * sorted[i].homeGoals;
    wAway += weights[i] * sorted[i].awayGoals;
  }
  if (wSum <= 0) return null;
  const avgH = wHome / wSum, avgA = wAway / wSum;
  const sl = x => Math.log(Math.max(x, 1e-9));
  const mu = sl(avgA);
  const muHome = sl(avgH) - sl(avgA);
  const ts = {};
  for (let i = 0; i < n; i++) {
    const m = sorted[i], w = weights[i];
    if (m.homeGoals == null || m.awayGoals == null) continue;
    if (!ts[m.home]) ts[m.home] = { fW: 0, aW: 0, w: 0 };
    if (!ts[m.away]) ts[m.away] = { fW: 0, aW: 0, w: 0 };
    ts[m.home].fW += w * m.homeGoals; ts[m.home].aW += w * m.awayGoals; ts[m.home].w += w;
    ts[m.away].fW += w * m.awayGoals; ts[m.away].aW += w * m.homeGoals; ts[m.away].w += w;
  }
  const teams = {};
  for (const nm in ts) {
    const s = ts[nm];
    if (s.w <= 0) continue;
    const shrink = 4;
    const sh = s.w / (s.w + shrink);
    teams[nm] = {
      att: sh * (sl(s.fW / s.w) - mu),
      def: sh * (sl(s.aW / s.w) - mu),
      matches: Math.round(s.w)
    };
  }
  return { mu, muHome, teams, matchesUsed: n };
}

function predictOutcome(model, home, away) {
  const h = model.teams[home], a = model.teams[away];
  if (!h || !a) return null;
  const xgHome = Math.exp(model.mu) * Math.exp(model.muHome) * Math.exp(h.att) * Math.exp(a.def);
  const xgAway = Math.exp(model.mu) * Math.exp(a.att) * Math.exp(h.def);
  const matrix = buildScoreMatrix(xgHome, xgAway, MAX_GOALS, true, RHO);
  const o = outcomesFromMatrix(matrix, MAX_GOALS);
  const top = topScorelines(matrix, MAX_GOALS, 1)[0];
  return {
    xgHome, xgAway,
    pH: o.pH, pD: o.pD, pA: o.pA,
    pBTTS: o.pBTTS, pO25: o.pO25,
    topScoreline: `${top.k}-${top.h}`,
    topScorelineProb: top.p
  };
}

function decideOutcome(pred) {
  const top = Math.max(pred.pH, pred.pA);
  if (pred.pD + DRAW_THRESHOLD >= top) return "D";
  return pred.pH >= pred.pA ? "H" : "A";
}

function outcomeOf(h, a) { return h > a ? "H" : h < a ? "A" : "D"; }

function gradeAllMarkets(pred, actualH, actualA) {
  const ao = outcomeOf(actualH, actualA);
  const po = decideOutcome(pred);
  const outcomeCorrect = po === ao;

  // Double chance predicted from probabilities
  const dc1X = pred.pH + pred.pD, dcX2 = pred.pD + pred.pA, dc12 = pred.pH + pred.pA;
  let dcPred = "1X";
  if (dcX2 > dc1X && dcX2 >= dc12) dcPred = "X2";
  else if (dc12 > dc1X && dc12 > dcX2) dcPred = "12";
  const dcCorrect =
    (dcPred === "1X" && (ao === "H" || ao === "D")) ||
    (dcPred === "X2" && (ao === "A" || ao === "D")) ||
    (dcPred === "12" && (ao === "H" || ao === "A"));

  // O/U 2.5
  const ouPred = pred.pO25 >= 0.5 ? "O25" : "U25";
  const ouCorrect = ouPred === "O25" ? (actualH + actualA) > 2.5 : (actualH + actualA) < 2.5;

  // BTTS
  const bttsPred = pred.pBTTS >= 0.5 ? "Y" : "N";
  const bttsCorrect = bttsPred === "Y" ? (actualH > 0 && actualA > 0) : !(actualH > 0 && actualA > 0);

  // Exact scoreline
  const actualScore = `${actualH}-${actualA}`;
  const scorelineCorrect = pred.topScoreline === actualScore;

  // Brier / Log loss on 1X2
  const av = [ao === "H" ? 1 : 0, ao === "D" ? 1 : 0, ao === "A" ? 1 : 0];
  const pv = [pred.pH, pred.pD, pred.pA];
  let brier = 0;
  for (let i = 0; i < 3; i++) brier += Math.pow(pv[i] - av[i], 2);
  brier /= 3;
  const pActual = Math.max(ao === "H" ? pred.pH : ao === "D" ? pred.pD : pred.pA, 1e-15);
  const logLoss = -Math.log(pActual);

  return { outcomeCorrect, dcCorrect, ouCorrect, bttsCorrect, scorelineCorrect, brier, logLoss, po, dcPred, ouPred, bttsPred };
}

// Commit ops in 400-item batches
async function commitChunked(ops) {
  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const chunk = ops.slice(i, i + BATCH_SIZE);
    const batch = db.batch();
    for (const op of chunk) {
      if (op.type === "set") batch.set(op.ref, op.data, op.options || { merge: true });
      else if (op.type === "delete") batch.delete(op.ref);
    }
    await batch.commit();
  }
  return ops.length;
}

// ============================================================
// WALK-FORWARD GRADING OF ALL FINISHED MATCHES IN A LEAGUE
// Trains on prior matches, predicts the next, grades all markets.
// ============================================================
async function gradeAllFinishedMatches(league, finishedCurrent, finishedPrev) {
  const sorted = [...finishedCurrent].sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  const ops = [];
  let gradedCount = 0;

  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i];
    if (m.homeGoals == null || m.awayGoals == null) continue;

    // Train ONLY on prior matches in same season (no leakage) + previous season with lower weight
    const priorCurrent = sorted.slice(0, i);
    if (priorCurrent.length < 5 && finishedPrev.length < 20) continue;

    const prevIds = new Set(finishedPrev.map(x => x.fixtureId));
    const trainSet = [...finishedPrev, ...priorCurrent];
    const model = fitFromMatches(trainSet, {
      weightBySeasonFn: (x) => prevIds.has(x.fixtureId) ? PREV_SEASON_WEIGHT : 1.0
    });
    if (!model) continue;

    const pred = predictOutcome(model, m.home, m.away);
    if (!pred) continue;

    const grade = gradeAllMarkets(pred, m.homeGoals, m.awayGoals);
    const docId = String(m.fixtureId);

    // Write to /accuracy/{fixtureId}
    ops.push({
      type: "set",
      ref: db.collection("accuracy").doc(docId),
      data: {
        fixtureId: docId,
        source: "sync",
        homeTeam: m.home,
        awayTeam: m.away,
        leagueId: league.id,
        leagueCode: league.code,
        leagueName: league.name,
        kickoff: Timestamp.fromDate(new Date(m.utcDate)),
        predicted: {
          xgHome: pred.xgHome,
          xgAway: pred.xgAway,
          probHome: pred.pH,
          probDraw: pred.pD,
          probAway: pred.pA,
          pBTTS: pred.pBTTS,
          pO25: pred.pO25,
          topScoreline: pred.topScoreline,
          topScorelineProb: pred.topScorelineProb
        },
        actual: {
          homeGoals: m.homeGoals,
          awayGoals: m.awayGoals,
          outcome: outcomeOf(m.homeGoals, m.awayGoals),
          scoreline: `${m.homeGoals}-${m.awayGoals}`
        },
        graded: {
          outcomeCorrect: grade.outcomeCorrect,
          scorelineCorrect: grade.scorelineCorrect,
          dcCorrect: grade.dcCorrect,
          ouCorrect: grade.ouCorrect,
          bttsCorrect: grade.bttsCorrect,
          brierScore: grade.brier,
          logLoss: grade.logLoss,
          predictedOutcome: grade.po,
          predictedDC: grade.dcPred,
          predictedOU: grade.ouPred,
          predictedBTTS: grade.bttsPred
        },
        gradedAt: Timestamp.fromDate(new Date(m.utcDate)), // ordering = match date (newest first)
        syncedAt: Timestamp.now()
      }
    });

    // Also store prediction on /results/{fixtureId} so Last Gameweek/Results can show Predicted vs Final
    ops.push({
      type: "set",
      ref: db.collection("results").doc(String(m.fixtureId)),
      data: {
        fixtureId: m.fixtureId,
        homeTeam: m.home,
        awayTeam: m.away,
        homeGoals: m.homeGoals,
        awayGoals: m.awayGoals,
        leagueId: league.id,
        leagueCode: league.code,
        leagueName: league.name,
        kickoff: Timestamp.fromDate(new Date(m.utcDate)),
        status: m.status,
        predictedScore: pred.topScoreline,
        predictedScoreProb: pred.topScorelineProb,
        predictedHomeProb: pred.pH,
        predictedDrawProb: pred.pD,
        predictedAwayProb: pred.pA,
        predictedOutcome: grade.po,
        fetchedAt: Timestamp.now()
      }
    });

    gradedCount++;
    // Flush batches periodically so memory stays small
    if (ops.length >= BATCH_SIZE) {
      await commitChunked(ops.splice(0, ops.length));
    }
  }

  if (ops.length > 0) await commitChunked(ops);
  return gradedCount;
}

// ============================================================
// MAIN
// ============================================================
async function main() {
  const start = Date.now();
  console.log("sync.js started at", new Date().toISOString());
  const baseSeason = currentSeasonStart();
  console.log(`Base season: ${baseSeason}`);

  const runBacktest = process.env.RUN_BACKTEST === "1" || new Date().getUTCDay() === 0;
  console.log(`Backtest enabled: ${runBacktest ? "YES (Sunday or RUN_BACKTEST=1)" : "NO"}`);

  const modelsByLeague = {};
  const seasonsUsed = {};
  let totalPred = 0, totalRes = 0, totalGraded = 0, totalSkippedXg = 0;

  for (const league of LEAGUES) {
    console.log(`\n═══ ${league.name} (${league.code}) ═══`);
    try {
      const { matches: currentMatches } = await getCompetitionMatches(league.code, baseSeason);
      if (currentMatches.length === 0) { console.log("   No data"); await sleep(API_DELAY_MS); continue; }

      const finishedCurrent = currentMatches.filter(m =>
        m.homeGoals != null && m.awayGoals != null && ["FINISHED", "AWARDED"].includes(m.status)
      );
      const scheduled = currentMatches.filter(m =>
        ["SCHEDULED", "TIMED"].includes(m.status) && new Date(m.utcDate) > new Date()
      );

      console.log(`   ${finishedCurrent.length} finished, ${scheduled.length} upcoming`);

      // Save finished matches to syncMatches
      try {
        const ops = finishedCurrent.map(m => ({
          type: "set",
          ref: db.collection("syncMatches").doc(league.code + "__" + m.fixtureId),
          data: {
            leagueCode: league.code, leagueId: league.id, leagueName: league.name,
            fixtureId: m.fixtureId, home: m.home, away: m.away,
            homeGoals: m.homeGoals, awayGoals: m.awayGoals,
            date: m.utcDate, status: m.status
          }
        }));
        const written = await commitChunked(ops);
        if (written > 0) console.log("   💾 Wrote " + written + " matches to syncMatches");
      } catch (e) { console.error("   syncMatches failed:", e.message); }

      // Previous season matches for blending
      let finishedPrev = [];
      try {
        const { matches: prevMatches } = await getCompetitionMatches(league.code, baseSeason - 1);
        finishedPrev = prevMatches.filter(m =>
          m.homeGoals != null && m.awayGoals != null && ["FINISHED", "AWARDED"].includes(m.status)
        );
        console.log(`   ${finishedPrev.length} previous season matches`);
      } catch (e) { console.log("   No previous season:", e.message); }

      // ---- WALK-FORWARD GRADE ALL FINISHED MATCHES ----
      const graded = await gradeAllFinishedMatches(league, finishedCurrent, finishedPrev);
      totalGraded += graded;
      console.log(`   Graded ${graded} finished matches (walk-forward, all markets)`);

      // Final model: blend previous season + current season (with shrinkage)
      const prevIds = new Set(finishedPrev.map(m => m.fixtureId));
      const finalModel = fitFromMatches(
        [...finishedPrev, ...finishedCurrent],
        { weightBySeasonFn: (m) => prevIds.has(m.fixtureId) ? PREV_SEASON_WEIGHT : 1.0 }
      ) || fitFromMatches(finishedCurrent, {});
      if (!finalModel) { console.log("   Could not fit final model"); await sleep(API_DELAY_MS); continue; }
      modelsByLeague[league.code] = finalModel;
      seasonsUsed[league.code] = baseSeason;

      // Delete old predictions for this league (only future ones should remain)
      try {
        const oldSnap = await db.collection("predictions").where("leagueId", "==", league.id).get();
        if (!oldSnap.empty) {
          const delOps = oldSnap.docs.map(d => ({ type: "delete", ref: d.ref }));
          await commitChunked(delOps);
          console.log(`   🧹 Cleared ${oldSnap.size} stale predictions`);
        }
      } catch (e) { console.error("   Cleanup failed:", e.message); }

      // Predict upcoming (next matchday)
      const upcoming = getNextMatchday(scheduled);
      if (upcoming.length > 0) {
        const ops = [];
        for (const fx of upcoming) {
          const pred = predictOutcome(finalModel, fx.home, fx.away);
          if (!pred) continue;
          if (!Number.isFinite(pred.xgHome) || !Number.isFinite(pred.xgAway)
              || pred.xgHome > 4.5 || pred.xgAway > 4.5
              || pred.xgHome <= 0.15 || pred.xgAway <= 0.15) {
            totalSkippedXg++;
            continue;
          }
          ops.push({
            type: "set",
            ref: db.collection("predictions").doc(String(fx.fixtureId)),
            data: {
              fixtureId: fx.fixtureId,
              homeTeam: fx.home, awayTeam: fx.away,
              leagueId: league.id, leagueCode: league.code, leagueName: league.name,
              kickoff: Timestamp.fromDate(new Date(fx.utcDate)),
              xgHome: pred.xgHome, xgAway: pred.xgAway,
              probHome: pred.pH, probDraw: pred.pD, probAway: pred.pA,
              topScoreline: pred.topScoreline, topScorelineProb: pred.topScorelineProb,
              generatedAt: Timestamp.now()
            }
          });
        }
        if (ops.length > 0) {
          const n = await commitChunked(ops);
          totalPred += n;
          console.log(`   ${n} upcoming predictions`);
        }
      }

      await sleep(API_DELAY_MS);
    } catch (err) {
      console.error(`   Failed: ${err.message}`);
      await sleep(API_DELAY_MS);
    }
  }

  await db.collection("models").doc("current").set({
    leagues: modelsByLeague,
    seasons: seasonsUsed,
    updatedAt: Timestamp.now(),
    version: Date.now()
  });

  try { await recomputeAccuracyStats(); } catch (e) { console.error("Stats recompute failed:", e.message); }

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`\n✅ Done in ${elapsed}s — ${totalPred} upcoming predictions, ${totalGraded} graded`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

main().catch(err => { console.error("💥 Fatal:", err); process.exit(1); });

// ============================================================
// RECOMPUTE ROLLING 30-DAY ACCURACY STATS (all markets)
// ============================================================
async function recomputeAccuracyStats() {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 30);
  console.log(`📊 Recomputing accuracy stats...`);

  const snap = await db.collection("accuracy").get();
  console.log(`   Found ${snap.size} docs in accuracy`);

  const cutoffMs = cutoff.getTime();
  const byLeague = {};
  let total = 0, oc = 0, sc = 0, bs = 0, ll = 0;
  let dcOk = 0, ouOk = 0, bttsOk = 0;

  snap.forEach(ds => {
    const d = ds.data();
    const g = d.graded;
    if (!g) return;

    // Use actual match date for rolling window
    let tsMs = 0;
    const t = d.kickoff;
    if (t) {
      if (typeof t.toDate === "function") tsMs = t.toDate().getTime();
      else if (t.seconds) tsMs = t.seconds * 1000;
      else if (typeof t === "string") tsMs = new Date(t).getTime();
      else if (typeof t === "number") tsMs = t;
    }
    if (tsMs && tsMs < cutoffMs) return;

    total++;
    if (g.outcomeCorrect) oc++;
    if (g.scorelineCorrect) sc++;
    if (g.dcCorrect) dcOk++;
    if (g.ouCorrect) ouOk++;
    if (g.bttsCorrect) bttsOk++;
    bs += g.brierScore || 0;
    ll += g.logLoss || 0;

    const key = String(d.leagueId || "unknown");
    if (!byLeague[key]) byLeague[key] = {
      leagueId: d.leagueId, leagueName: d.leagueName,
      total: 0, oc: 0, sc: 0, dc: 0, ou: 0, btts: 0, bs: 0, ll: 0
    };
    const l = byLeague[key];
    l.total++;
    if (g.outcomeCorrect) l.oc++;
    if (g.scorelineCorrect) l.sc++;
    if (g.dcCorrect) l.dc++;
    if (g.ouCorrect) l.ou++;
    if (g.bttsCorrect) l.btts++;
    l.bs += g.brierScore || 0;
    l.ll += g.logLoss || 0;
  });

  const ls = {};
  for (const k in byLeague) {
    const l = byLeague[k];
    ls[k] = {
      leagueId: l.leagueId,
      leagueName: l.leagueName,
      total: l.total,
      outcomeAccuracy: l.total ? l.oc / l.total : 0,
      scorelineAccuracy: l.total ? l.sc / l.total : 0,
      dcAccuracy: l.total ? l.dc / l.total : 0,
      ouAccuracy: l.total ? l.ou / l.total : 0,
      bttsAccuracy: l.total ? l.btts / l.total : 0,
      avgBrierScore: l.total ? l.bs / l.total : 0,
      avgLogLoss: l.total ? l.ll / l.total : 0
    };
  }

  await db.collection("accuracyStats").doc("rolling30d").set({
    totalPredictions: total,
    outcomeCorrect: oc,
    scorelineCorrect: sc,
    outcomeAccuracy: total ? oc / total : 0,
    scorelineAccuracy: total ? sc / total : 0,
    dcAccuracy: total ? dcOk / total : 0,
    ouAccuracy: total ? ouOk / total : 0,
    bttsAccuracy: total ? bttsOk / total : 0,
    avgBrierScore: total ? bs / total : 0,
    avgLogLoss: total ? ll / total : 0,
    byLeague: ls,
    windowDays: 30,
    updatedAt: Timestamp.now()
  });

  console.log(`📈 Accuracy stats: ${total} in window, ${Object.keys(ls).length} leagues`);
}