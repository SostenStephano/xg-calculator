// ============================================================
// Daily Football Data Sync (CommonJS)
// - Fetches fixtures/results from football-data.org
// - Walk-forward grades all finished matches across all markets
// - Uses SofaScore xG ratings (via /teamXg + /leagueXgBaseline)
//   when available for upcoming predictions; falls back to
//   goals-only Poisson otherwise
// - Quota-safe: skips already-graded, caps per run
// ============================================================

const admin = require("firebase-admin");
const axios = require("axios");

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
const API_DELAY_MS = 2000;
const BATCH_SIZE = 400;
const MIN_TRAIN_MATCHES = 15;
const PREV_SEASON_WEIGHT = 0.3;
const DRAW_THRESHOLD = 0.15;

const MAX_GRADES_PER_LEAGUE = 250;
const MAX_LEAGUES_PER_RUN = 6;

if (!FD_TOKEN) { console.error("Missing FOOTBALL_DATA_TOKEN"); process.exit(1); }
if (!SA_JSON) { console.error("Missing FIREBASE_SERVICE_ACCOUNT"); process.exit(1); }

let serviceAccount;
try { serviceAccount = JSON.parse(SA_JSON); }
catch (e) { serviceAccount = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }

if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

// ============================================================
// HELPERS
// ============================================================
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

// ============================================================
// MATH — Poisson / Dixon-Coles
// ============================================================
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

// ============================================================
// GOALS-ONLY MODEL FIT (fallback)
// ============================================================
function fitFromMatches(matches, opts = {}) {
  if (matches.length < 10) return null;
  const sorted = [...matches].sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  const n = sorted.length;
  const weights = sorted.map(m => {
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
    topScorelineProb: top.p,
    modelSource: "goals-poisson"
  };
}

// ============================================================
// SOFASCORE xG BRIDGE — loads /teamXg + /leagueXgBaseline
// ============================================================
function normalizeTeamName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(fc|afc|cf|sc|club|de|the|utd|united)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

async function loadTeamXgContext() {
  const teamSnap = await db.collection("teamXg").get();
  const byNormName = {};
  teamSnap.forEach(d => {
    const t = d.data();
    const key = normalizeTeamName(t.teamName);
    if (key) byNormName[key] = t;
  });

  const baseSnap = await db.collection("leagueXgBaseline").get();
  const baselineByCode = {};
  baseSnap.forEach(d => { baselineByCode[d.id] = d.data(); });

  return { byNormName, baselineByCode };
}

function xgAttackDefense(team, baseline) {
  if (!team || !baseline) return null;
  const shrink = Math.min(team.matches, 10) / 10;
  const att = (team.xgFor / baseline.avgXgFor) - 1;
  const def = (team.xgAgainst / baseline.avgXgAgainst) - 1;
  return {
    att: 1 + att * shrink,
    def: 1 + def * shrink
  };
}

function predictOutcomeWithXg(homeName, awayName, xgCtx) {
  const hKey = normalizeTeamName(homeName);
  const aKey = normalizeTeamName(awayName);
  const ht = xgCtx.byNormName[hKey];
  const at = xgCtx.byNormName[aKey];
  if (!ht || !at) return null;

  const baseline = xgCtx.baselineByCode[ht.leagueCode] || xgCtx.baselineByCode[at.leagueCode];
  if (!baseline) return null;

  const hAD = xgAttackDefense(ht, baseline);
  const aAD = xgAttackDefense(at, baseline);
  if (!hAD || !aAD) return null;

  const xgHomeRaw = baseline.avgXgFor * hAD.att * aAD.def;
  const xgAwayRaw = baseline.avgXgFor * aAD.att * hAD.def;

  const goalsHome = (ht.goalsFor || ht.xgFor) * 0.9;
  const goalsAway = (at.goalsFor || at.xgFor) * 0.9;

  const xgHome = 0.7 * xgHomeRaw + 0.3 * goalsHome;
  const xgAway = 0.7 * xgAwayRaw + 0.3 * goalsAway;

  if (!Number.isFinite(xgHome) || !Number.isFinite(xgAway)) return null;
  if (xgHome <= 0.15 || xgAway <= 0.15 || xgHome > 4.5 || xgAway > 4.5) return null;

  const matrix = buildScoreMatrix(xgHome, xgAway, MAX_GOALS, true, RHO);
  const o = outcomesFromMatrix(matrix, MAX_GOALS);
  const top = topScorelines(matrix, MAX_GOALS, 1)[0];

  return {
    xgHome, xgAway,
    pH: o.pH, pD: o.pD, pA: o.pA,
    pBTTS: o.pBTTS, pO25: o.pO25,
    topScoreline: `${top.k}-${top.h}`,
    topScorelineProb: top.p,
    modelSource: "sofascore-xg"
  };
}

// ============================================================
// GRADING
// ============================================================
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

  const dc1X = pred.pH + pred.pD, dcX2 = pred.pD + pred.pA, dc12 = pred.pH + pred.pA;
  let dcPred = "1X";
  if (dcX2 > dc1X && dcX2 >= dc12) dcPred = "X2";
  else if (dc12 > dc1X && dc12 > dcX2) dcPred = "12";
  const dcCorrect =
    (dcPred === "1X" && (ao === "H" || ao === "D")) ||
    (dcPred === "X2" && (ao === "A" || ao === "D")) ||
    (dcPred === "12" && (ao === "H" || ao === "A"));

  const ouPred = pred.pO25 >= 0.5 ? "O25" : "U25";
  const ouCorrect = ouPred === "O25" ? (actualH + actualA) > 2.5 : (actualH + actualA) < 2.5;

  const bttsPred = pred.pBTTS >= 0.5 ? "Y" : "N";
  const bttsCorrect = bttsPred === "Y" ? (actualH > 0 && actualA > 0) : !(actualH > 0 && actualA > 0);

  const actualScore = `${actualH}-${actualA}`;
  const scorelineCorrect = pred.topScoreline === actualScore;

  const av = [ao === "H" ? 1 : 0, ao === "D" ? 1 : 0, ao === "A" ? 1 : 0];
  const pv = [pred.pH, pred.pD, pred.pA];
  let brier = 0;
  for (let i = 0; i < 3; i++) brier += Math.pow(pv[i] - av[i], 2);
  brier /= 3;
  const pActual = Math.max(ao === "H" ? pred.pH : ao === "D" ? pred.pD : pred.pA, 1e-15);
  const logLoss = -Math.log(pActual);

  return { outcomeCorrect, dcCorrect, ouCorrect, bttsCorrect, scorelineCorrect, brier, logLoss, po, dcPred, ouPred, bttsPred };
}

async function commitChunked(ops) {
  let written = 0;
  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const chunk = ops.slice(i, i + BATCH_SIZE);
    const batch = db.batch();
    for (const op of chunk) {
      if (op.type === "set") batch.set(op.ref, op.data, op.options || { merge: true });
      else if (op.type === "delete") batch.delete(op.ref);
    }
    try {
      await batch.commit();
      written += chunk.length;
    } catch (e) {
      if (e.message && e.message.includes("RESOURCE_EXHAUSTED")) {
        console.warn(`⚠️ Firestore quota exceeded after ${written} writes — stopping early.`);
        return written;
      }
      throw e;
    }
  }
  return written;
}

async function getExistingGradedIds(leagueCode) {
  const snap = await db.collection("accuracy")
    .where("leagueCode", "==", leagueCode)
    .select()
    .get();
  const ids = new Set();
  snap.forEach(d => ids.add(d.id));
  return ids;
}

async function gradeAllFinishedMatches(league, finishedCurrent, finishedPrev) {
  const existingIds = await getExistingGradedIds(league.code);
  console.log(`   Already graded: ${existingIds.size} matches`);

  const sorted = [...finishedCurrent].sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  const ops = [];
  let gradedCount = 0, skippedAlready = 0;

  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i];
    if (m.homeGoals == null || m.awayGoals == null) continue;
    if (existingIds.has(String(m.fixtureId))) { skippedAlready++; continue; }
    if (gradedCount >= MAX_GRADES_PER_LEAGUE) break;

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

    ops.push({
      type: "set",
      ref: db.collection("accuracy").doc(docId),
      data: {
        fixtureId: docId, source: "sync",
        homeTeam: m.home, awayTeam: m.away,
        leagueId: league.id, leagueCode: league.code, leagueName: league.name,
        kickoff: Timestamp.fromDate(new Date(m.utcDate)),
        predicted: {
          xgHome: pred.xgHome, xgAway: pred.xgAway,
          probHome: pred.pH, probDraw: pred.pD, probAway: pred.pA,
          pBTTS: pred.pBTTS, pO25: pred.pO25,
          topScoreline: pred.topScoreline, topScorelineProb: pred.topScorelineProb
        },
        actual: {
          homeGoals: m.homeGoals, awayGoals: m.awayGoals,
          outcome: outcomeOf(m.homeGoals, m.awayGoals),
          scoreline: `${m.homeGoals}-${m.awayGoals}`
        },
        graded: {
          outcomeCorrect: grade.outcomeCorrect,
          scorelineCorrect: grade.scorelineCorrect,
          dcCorrect: grade.dcCorrect,
          ouCorrect: grade.ouCorrect,
          bttsCorrect: grade.bttsCorrect,
          brierScore: grade.brier, logLoss: grade.logLoss,
          predictedOutcome: grade.po, predictedDC: grade.dcPred,
          predictedOU: grade.ouPred, predictedBTTS: grade.bttsPred
        },
        gradedAt: Timestamp.fromDate(new Date(m.utcDate)),
        syncedAt: Timestamp.now()
      }
    });

    ops.push({
      type: "set",
      ref: db.collection("results").doc(String(m.fixtureId)),
      data: {
        fixtureId: m.fixtureId,
        homeTeam: m.home, awayTeam: m.away,
        homeGoals: m.homeGoals, awayGoals: m.awayGoals,
        leagueId: league.id, leagueCode: league.code, leagueName: league.name,
        kickoff: Timestamp.fromDate(new Date(m.utcDate)),
        status: m.status,
        predictedScore: pred.topScoreline,
        predictedScoreProb: pred.topScorelineProb,
        predictedHomeProb: pred.pH, predictedDrawProb: pred.pD, predictedAwayProb: pred.pA,
        predictedOutcome: grade.po,
        fetchedAt: Timestamp.now()
      }
    });

    gradedCount++;
    if (ops.length >= BATCH_SIZE) {
      const w = await commitChunked(ops.splice(0, ops.length));
      if (w === 0) break;
    }
  }

  if (ops.length > 0) await commitChunked(ops);
  console.log(`   Graded ${gradedCount} new (skipped ${skippedAlready} already graded)`);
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

  // Load SofaScore xG context once
  let xgCtx = { byNormName: {}, baselineByCode: {} };
  try {
    xgCtx = await loadTeamXgContext();
  } catch (e) { console.warn("Could not load teamXg:", e.message); }
  const hasXg = Object.keys(xgCtx.byNormName).length > 0;
  console.log(`SofaScore xG context loaded: ${Object.keys(xgCtx.byNormName).length} teams, ${Object.keys(xgCtx.baselineByCode).length} baselines`);

  const modelsByLeague = {};
  const seasonsUsed = {};
  let totalPred = 0, totalGraded = 0, totalPredFromXg = 0;
  let leaguesProcessed = 0;

  for (const league of LEAGUES) {
    if (leaguesProcessed >= MAX_LEAGUES_PER_RUN) {
      console.log(`\n⏸ Reached MAX_LEAGUES_PER_RUN (${MAX_LEAGUES_PER_RUN})`);
      break;
    }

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

      // Cache previous season
      let finishedPrev = [];
      try {
        const cached = await db.collection("prevSeasonCache").doc(`${league.code}_${baseSeason - 1}`).get();
        if (cached.exists && cached.data().matches && cached.data().matches.length > 20) {
          finishedPrev = cached.data().matches;
          console.log(`   ${finishedPrev.length} prev season (cached)`);
        } else {
          const { matches: prevMatches } = await getCompetitionMatches(league.code, baseSeason - 1);
          finishedPrev = prevMatches.filter(m =>
            m.homeGoals != null && m.awayGoals != null && ["FINISHED", "AWARDED"].includes(m.status)
          );
          try {
            await db.collection("prevSeasonCache").doc(`${league.code}_${baseSeason - 1}`).set({
              matches: finishedPrev, cachedAt: Timestamp.now()
            });
          } catch (e) { console.warn("   Cache write failed:", e.message); }
          console.log(`   ${finishedPrev.length} prev season (fetched + cached)`);
        }
      } catch (e) { console.log("   Prev season error:", e.message); }

      // Grade all finished matches (walk-forward)
      const graded = await gradeAllFinishedMatches(league, finishedCurrent, finishedPrev);
      totalGraded += graded;

      // Fit final model (goals-based, still needed for fallback + accuracy grading)
      const prevIds = new Set(finishedPrev.map(m => m.fixtureId));
      const finalModel = fitFromMatches(
        [...finishedPrev, ...finishedCurrent],
        { weightBySeasonFn: (m) => prevIds.has(m.fixtureId) ? PREV_SEASON_WEIGHT : 1.0 }
      ) || fitFromMatches(finishedCurrent, {});
      if (!finalModel) { console.log("   Could not fit final model"); await sleep(API_DELAY_MS); continue; }
      modelsByLeague[league.code] = finalModel;
      seasonsUsed[league.code] = baseSeason;

      // Upcoming predictions — prefer SofaScore xG model when available
      const upcoming = getNextMatchday(scheduled);
      if (upcoming.length > 0) {
        const ops = [];
        let usedXg = 0;
        for (const fx of upcoming) {
          let pred = null;
          if (hasXg) {
            pred = predictOutcomeWithXg(fx.home, fx.away, xgCtx);
            if (pred) usedXg++;
          }
          if (!pred) pred = predictOutcome(finalModel, fx.home, fx.away);
          if (!pred) continue;
          if (!Number.isFinite(pred.xgHome) || !Number.isFinite(pred.xgAway)
              || pred.xgHome > 4.5 || pred.xgAway > 4.5
              || pred.xgHome <= 0.15 || pred.xgAway <= 0.15) continue;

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
              modelSource: pred.modelSource || "goals-poisson",
              generatedAt: Timestamp.now()
            }
          });
        }
        if (ops.length > 0) {
          const n = await commitChunked(ops);
          totalPred += n;
          totalPredFromXg += usedXg;
          console.log(`   ${n} upcoming predictions (${usedXg} via SofaScore xG)`);
        }
      }

      leaguesProcessed++;
      await sleep(API_DELAY_MS);
    } catch (err) {
      console.error(`   Failed: ${err.message}`);
      await sleep(API_DELAY_MS);
    }
  }

  try {
    await db.collection("models").doc("current").set({
      leagues: modelsByLeague, seasons: seasonsUsed,
      updatedAt: Timestamp.now(), version: Date.now()
    });
  } catch (e) { console.warn("Models save failed:", e.message); }

  try { await recomputeAccuracyStats(); } catch (e) { console.error("Stats recompute failed:", e.message); }

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`\n✅ Done in ${elapsed}s — ${totalPred} predictions (${totalPredFromXg} xG-based), ${totalGraded} graded`);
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
      leagueId: l.leagueId, leagueName: l.leagueName, total: l.total,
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
    outcomeCorrect: oc, scorelineCorrect: sc,
    outcomeAccuracy: total ? oc / total : 0,
    scorelineAccuracy: total ? sc / total : 0,
    dcAccuracy: total ? dcOk / total : 0,
    ouAccuracy: total ? ouOk / total : 0,
    bttsAccuracy: total ? bttsOk / total : 0,
    avgBrierScore: total ? bs / total : 0,
    avgLogLoss: total ? ll / total : 0,
    byLeague: ls, windowDays: 30,
    updatedAt: Timestamp.now()
  });
  console.log(`📈 Accuracy stats: ${total} in window, ${Object.keys(ls).length} leagues`);
}