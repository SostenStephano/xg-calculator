// ============================================================
// SofaScore sync — free, no API key
// Covers 18 leagues + UEFA cups + Brazil, MLS, Saudi.
// Writes:
//   /syncMatches/{ss_<eventId>}   — fixtures + results + per-match xG
//   /teamXg/{ss_<teamId>}         — rolling team xG (5, 10, season) + goals
// Uses 2.5s delay + 20-minute disk cache to be polite.
// ============================================================

const admin = require("firebase-admin");
const axios = require("axios");
const fs = require("fs");
const path = require("path");

const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;
const BASE = "https://api.sofascore.com/api/v1";
const CACHE_DIR = path.join(__dirname, ".sofascore-cache");
const DELAY_MS = 2500;

if (!SA_JSON) { console.error("Missing FIREBASE_SERVICE_ACCOUNT"); process.exit(1); }
let sa;
try { sa = JSON.parse(SA_JSON); }
catch (e) { sa = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

// SofaScore unique-tournament IDs
const TOURNAMENTS = [
  { id: 17, code: "PL",   name: "Premier League" },
  { id: 18, code: "ELC",  name: "Championship" },
  { id: 8,  code: "PD",   name: "La Liga" },
  { id: 54, code: "PD2",  name: "Segunda División" },
  { id: 23, code: "SA",   name: "Serie A" },
  { id: 53, code: "SA2",  name: "Serie B" },
  { id: 35, code: "BL1",  name: "Bundesliga" },
  { id: 44, code: "BL2",  name: "2. Bundesliga" },
  { id: 34, code: "FL1",  name: "Ligue 1" },
  { id: 182, code: "FL2", name: "Ligue 2" },
  { id: 37, code: "DED",  name: "Eredivisie" },
  { id: 238, code: "PPL", name: "Primeira Liga" },
  { id: 7,  code: "CL",   name: "Champions League" },
  { id: 679, code: "EL",  name: "Europa League" },
  { id: 17015, code: "UECL", name: "Conference League" },
  { id: 325, code: "BSA", name: "Brasileirão Série A" },
  { id: 242, code: "MLS", name: "MLS" },
  { id: 955, code: "SLL", name: "Saudi Pro League" }
];

async function politeGet(url, cacheKey) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cachePath = path.join(CACHE_DIR, `${cacheKey}.json`);

  try {
    const stat = fs.statSync(cachePath);
    const ageM = (Date.now() - stat.mtimeMs) / 60000;
    if (ageM < 20) return JSON.parse(fs.readFileSync(cachePath, "utf8"));
  } catch (_) {}

  await new Promise(r => setTimeout(r, DELAY_MS));
  const res = await axios.get(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36",
      "Accept": "application/json",
      "Referer": "https://www.sofascore.com/"
    },
    timeout: 20000
  });
  fs.writeFileSync(cachePath, JSON.stringify(res.data));
  return res.data;
}

async function getCurrentSeasonId(tournamentId) {
  const data = await politeGet(`${BASE}/unique-tournament/${tournamentId}/seasons`, `seasons_${tournamentId}`);
  const seasons = data.seasons || [];
  return seasons[0]?.id || null;
}

async function fetchEvents(tournamentId, seasonId, dir) {
  try {
    const data = await politeGet(
      `${BASE}/unique-tournament/${tournamentId}/season/${seasonId}/events/${dir}/0`,
      `events_${tournamentId}_${seasonId}_${dir}`
    );
    return data.events || [];
  } catch (e) {
    console.warn(`   events/${dir} failed for t=${tournamentId}: ${e.message}`);
    return [];
  }
}

async function fetchEventStats(eventId) {
  try {
    const data = await politeGet(`${BASE}/event/${eventId}/statistics`, `stats_${eventId}`);
    const stats = data.statistics || [];
    const all = stats[0]?.groups || [];
    const out = {};
    for (const g of all) {
      for (const item of (g.statisticsItems || [])) {
        const h = parseFloat(item.home);
        const a = parseFloat(item.away);
        if (Number.isFinite(h)) out[item.name] = { home: h, away: Number.isFinite(a) ? a : null };
      }
    }
    return out;
  } catch (e) {
    return null;
  }
}

function normalizeEvent(ev, tournament) {
  const home = ev.homeTeam?.name;
  const away = ev.awayTeam?.name;
  if (!home || !away) return null;
  const statusMap = {
    finished: "FINISHED",
    notstarted: "SCHEDULED",
    inprogress: "LIVE",
    postponed: "POSTPONED",
    canceled: "CANCELED"
  };
  const hs = ev.homeScore?.current;
  const as = ev.awayScore?.current;
  return {
    fixtureId: `ss_${ev.id}`,
    ssEventId: ev.id,
    home, away,
    homeTeamId: ev.homeTeam?.id,
    awayTeamId: ev.awayTeam?.id,
    homeGoals: typeof hs === "number" ? hs : null,
    awayGoals: typeof as === "number" ? as : null,
    status: statusMap[ev.status?.type] || "SCHEDULED",
    utcDate: new Date(ev.startTimestamp * 1000).toISOString(),
    leagueId: `ss_${tournament.id}`,
    leagueCode: tournament.code,
    leagueName: tournament.name,
    source: "sofascore"
  };
}

async function main() {
  console.log("SofaScore sync started at", new Date().toISOString());
  let totalMatches = 0, totalXg = 0, totalTeams = 0;

  for (const t of TOURNAMENTS) {
    console.log(`\n─── ${t.name} (${t.code}) ───`);
    try {
      const seasonId = await getCurrentSeasonId(t.id);
      if (!seasonId) { console.log(`   No current season`); continue; }
      console.log(`   seasonId: ${seasonId}`);

      const lastEvents = await fetchEvents(t.id, seasonId, "last");
      const nextEvents = await fetchEvents(t.id, seasonId, "next");
      console.log(`   ${lastEvents.length} recent, ${nextEvents.length} upcoming`);

      const allEvents = [...lastEvents, ...nextEvents].map(ev => normalizeEvent(ev, t)).filter(Boolean);

      // ---- Write matches to /syncMatches ----
      const ops = allEvents.map(m => ({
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
      totalMatches += allEvents.length;

      // ---- Fetch per-match xG for finished matches ----
      const finished = allEvents.filter(m => m.status === "FINISHED");
      const xgOps = [];
      const teamAgg = {};

      for (const m of finished) {
        const s = await fetchEventStats(m.ssEventId);
        if (!s) continue;
        const xgStat = s["Expected goals"];
        if (!xgStat || xgStat.home == null || xgStat.away == null) continue;
        const xgH = xgStat.home, xgA = xgStat.away;
        if (!Number.isFinite(xgH) || !Number.isFinite(xgA)) continue;

        xgOps.push({
          type: "set",
          ref: db.collection("syncMatches").doc(m.fixtureId),
          data: {
            xgHome: xgH,
            xgAway: xgA,
            xgFetchedAt: Timestamp.now()
          }
        });
        totalXg++;

        // Aggregate per-team xG
        const hId = m.homeTeamId, aId = m.awayTeamId;
        if (hId && aId) {
          teamAgg[hId] = teamAgg[hId] || {
            name: m.home, leagueCode: t.code, leagueName: t.name, seasonId,
            matches: 0, xgFor: 0, xgAgainst: 0, goalsFor: 0, goalsAgainst: 0, recent: []
          };
          teamAgg[aId] = teamAgg[aId] || {
            name: m.away, leagueCode: t.code, leagueName: t.name, seasonId,
            matches: 0, xgFor: 0, xgAgainst: 0, goalsFor: 0, goalsAgainst: 0, recent: []
          };

          teamAgg[hId].matches++; teamAgg[hId].xgFor += xgH; teamAgg[hId].xgAgainst += xgA;
          teamAgg[hId].goalsFor += m.homeGoals || 0; teamAgg[hId].goalsAgainst += m.awayGoals || 0;
          teamAgg[hId].recent.push({ d: m.utcDate, xgF: xgH, xgA: xgA });

          teamAgg[aId].matches++; teamAgg[aId].xgFor += xgA; teamAgg[aId].xgAgainst += xgH;
          teamAgg[aId].goalsFor += m.awayGoals || 0; teamAgg[aId].goalsAgainst += m.homeGoals || 0;
          teamAgg[aId].recent.push({ d: m.utcDate, xgF: xgA, xgA: xgH });
        }
      }

      // Write xG updates to syncMatches
      for (let i = 0; i < xgOps.length; i += 400) {
        const chunk = xgOps.slice(i, i + 400);
        const b = db.batch();
        chunk.forEach(op => b.set(op.ref, op.data, { merge: true }));
        await b.commit();
      }

      // ---- Write team aggregates to /teamXg ----
      const teamOps = [];
      for (const [teamId, agg] of Object.entries(teamAgg)) {
        if (agg.matches < 3) continue;
        agg.recent.sort((a, b) => new Date(b.d) - new Date(a.d));
        const r5 = agg.recent.slice(0, 5);
        const r10 = agg.recent.slice(0, 10);
        const mean = (arr, key) => arr.length ? arr.reduce((s, x) => s + x[key], 0) / arr.length : 0;

        teamOps.push({
          type: "set",
          ref: db.collection("teamXg").doc(`ss_${teamId}`),
          data: {
            teamId: `ss_${teamId}`,
            ssTeamId: teamId,
            teamName: agg.name,
            leagueCode: agg.leagueCode,
            leagueName: agg.leagueName,
            seasonId: agg.seasonId,
            matches: agg.matches,
            xgFor: agg.xgFor / agg.matches,
            xgAgainst: agg.xgAgainst / agg.matches,
            goalsFor: agg.goalsFor / agg.matches,
            goalsAgainst: agg.goalsAgainst / agg.matches,
            rolling5: { xgFor: mean(r5, "xgF"), xgAgainst: mean(r5, "xgA") },
            rolling10: { xgFor: mean(r10, "xgF"), xgAgainst: mean(r10, "xgA") },
            source: "sofascore",
            updatedAt: Timestamp.now()
          }
        });
        totalTeams++;
      }
      for (let i = 0; i < teamOps.length; i += 400) {
        const chunk = teamOps.slice(i, i + 400);
        const b = db.batch();
        chunk.forEach(op => b.set(op.ref, op.data, { merge: true }));
        await b.commit();
      }

      console.log(`   xG recorded: ${xgOps.length} matches · teams: ${teamOps.length}`);

    } catch (e) {
      console.error(`   ${t.name} failed: ${e.message}`);
    }
  }

  console.log(`\n✅ SofaScore sync: ${totalMatches} matches · ${totalXg} xG · ${totalTeams} teams`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });