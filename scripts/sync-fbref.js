// ============================================================
// FBref scraper — free, no API key
// Politely rate-limited (3s/request), HTML cached 6h on disk.
// Scrapes current-season team stats + upcoming fixtures.
// Writes to /teamStats/{teamId} and /syncMatches
// ============================================================

const admin = require("firebase-admin");
const axios = require("axios");
const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");

const SA_JSON = process.env.FIREBASE_SERVICE_ACCOUNT;
const CACHE_DIR = path.join(__dirname, ".fbref-cache");
const DELAY_MS = 3000;

if (!SA_JSON) { console.error("Missing FIREBASE_SERVICE_ACCOUNT"); process.exit(1); }

let sa;
try { sa = JSON.parse(SA_JSON); }
catch (e) { sa = JSON.parse(Buffer.from(SA_JSON, "base64").toString("utf8")); }
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();
const Timestamp = admin.firestore.Timestamp;

const LEAGUES = [
  { fbrefId: "9",  name: "Premier League",   code: "PL"  },
  { fbrefId: "12", name: "La Liga",          code: "PD"  },
  { fbrefId: "20", name: "Bundesliga",       code: "BL1" },
  { fbrefId: "11", name: "Serie A",          code: "SA"  },
  { fbrefId: "13", name: "Ligue 1",          code: "FL1" },
  { fbrefId: "23", name: "Eredivisie",       code: "DED" },
  { fbrefId: "32", name: "Primeira Liga",    code: "PPL" },
  { fbrefId: "10", name: "Championship",     code: "ELC" },
  { fbrefId: "8",  name: "Ligue 2",          code: "FL2" },
  { fbrefId: "33", name: "2. Bundesliga",    code: "BL2" },
  { fbrefId: "18", name: "Champions League", code: "CL"  },
];

function currentSeason() {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  return m >= 7 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

async function politeFetch(url, cacheKey) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cachePath = path.join(CACHE_DIR, `${cacheKey}.html`);

  try {
    const stat = fs.statSync(cachePath);
    const ageH = (Date.now() - stat.mtimeMs) / 3600000;
    if (ageH < 6) return fs.readFileSync(cachePath, "utf8");
  } catch (_) {}

  await new Promise(r => setTimeout(r, DELAY_MS));
  const res = await axios.get(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; xg-calculator/1.0; +https://github.com/SostenStephano/xg-calculator)"
    },
    timeout: 20000
  });
  fs.writeFileSync(cachePath, res.data);
  return res.data;
}

async function scrapeTeamStats(league, season) {
  const slug = league.name.replace(/\s+/g, "-");
  const url = `https://fbref.com/en/comps/${league.fbrefId}/${season}/stats/${season}-${slug}-Stats`;
  const html = await politeFetch(url, `teamstats_${league.fbrefId}_${season}`);
  const $ = cheerio.load(html);

  const teams = [];
  $("#stats_squads_standard_for tbody tr").each((_, row) => {
    const $r = $(row);
    const name = $r.find("th a").first().text().trim();
    if (!name || name === "Squad") return;

    const parseNum = (sel) => {
      const val = $r.find(sel).text().trim();
      const n = parseFloat(val);
      return Number.isFinite(n) ? n : 0;
    };

    teams.push({
      name,
      matches: parseNum("[data-stat='games']"),
      goalsFor: parseNum("[data-stat='goals']"),
      goalsAgainst: parseNum("[data-stat='goals_against']"),
      xgFor: parseNum("[data-stat='xg_for']"),
      xgAgainst: parseNum("[data-stat='xg_against']"),
      xgDiff: parseNum("[data-stat='xg_diff']"),
    });
  });

  return teams;
}

async function scrapeTeamDefense(league, season) {
  const slug = league.name.replace(/\s+/g, "-");
  const url = `https://fbref.com/en/comps/${league.fbrefId}/${season}/defense/${season}-${slug}-Defense`;
  try {
    const html = await politeFetch(url, `defense_${league.fbrefId}_${season}`);
    const $ = cheerio.load(html);
    const teams = {};
    $("#stats_squads_defense tbody tr").each((_, row) => {
      const $r = $(row);
      const name = $r.find("th a").first().text().trim();
      if (!name) return;
      teams[name] = {
        tackles: parseInt($r.find("[data-stat='tackles']").text()) || 0,
        interceptions: parseInt($r.find("[data-stat='interceptions']").text()) || 0,
        blocks: parseInt($r.find("[data-stat='blocks']").text()) || 0,
        pressures: parseInt($r.find("[data-stat='pressures']").text()) || 0,
      };
    });
    return teams;
  } catch (e) {
    console.warn(`   Defense stats unavailable for ${league.name}: ${e.message}`);
    return {};
  }
}

async function scrapeFixtures(league, season) {
  const slug = league.name.replace(/\s+/g, "-");
  const url = `https://fbref.com/en/comps/${league.fbrefId}/${season}/scores-fixtures/${season}-${slug}-Scores-and-Fixtures`;
  const html = await politeFetch(url, `fixtures_${league.fbrefId}_${season}`);
  const $ = cheerio.load(html);

  const matches = [];
  $("table.stats_table tbody tr").each((_, row) => {
    const $r = $(row);
    const dateStr = $r.find("th[data-stat='date']").text().trim();
    const home = $r.find("td[data-stat='home_team'] a").text().trim() || $r.find("td[data-stat='home_team']").text().trim();
    const away = $r.find("td[data-stat='away_team'] a").text().trim() || $r.find("td[data-stat='away_team']").text().trim();
    if (!home || !away) return;

    const scoreText = $r.find("td[data-stat='score']").text().trim();
    let homeGoals = null, awayGoals = null;
    if (scoreText && scoreText.includes("–")) {
      const parts = scoreText.split("–").map(s => parseInt(s.trim(), 10));
      if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
        homeGoals = parts[0];
        awayGoals = parts[1];
      }
    }

    matches.push({ home, away, homeGoals, awayGoals, dateStr });
  });

  return matches;
}

async function main() {
  console.log("FBref sync started at", new Date().toISOString());
  const season = currentSeason();
  console.log(`Season: ${season}`);

  let totalStats = 0;
  let totalFixtures = 0;

  for (const league of LEAGUES) {
    console.log(`\n─── ${league.name} (${league.fbrefId}) ───`);
    try {
      const teams = await scrapeTeamStats(league, season);
      const defenses = await scrapeTeamDefense(league, season);
      console.log(`   ${teams.length} teams parsed`);

      const ops = [];
      for (const t of teams) {
        const def = defenses[t.name] || {};
        const matches = Math.max(t.matches, 1);
        const docId = `${league.code}__${t.name.replace(/[^a-zA-Z0-9]/g, "_")}`;
        ops.push({
          type: "set",
          ref: db.collection("teamStats").doc(docId),
          data: {
            teamName: t.name,
            leagueCode: league.code,
            leagueName: league.name,
            season,
            matches: t.matches,
            goalsFor: t.goalsFor,
            goalsAgainst: t.goalsAgainst,
            xgFor: t.xgFor,
            xgAgainst: t.xgAgainst,
            xgDiff: t.xgDiff,
            per90: {
              xgFor: t.xgFor / matches,
              xgAgainst: t.xgAgainst / matches,
              goalsFor: t.goalsFor / matches,
              goalsAgainst: t.goalsAgainst / matches,
            },
            defense: def,
            source: "fbref",
            updatedAt: Timestamp.now()
          }
        });
      }

      const fixtures = await scrapeFixtures(league, season);
      console.log(`   ${fixtures.length} fixtures parsed`);

      for (const fx of fixtures) {
        const docId = `fbref_${league.code}_${fx.home}_${fx.away}_${fx.dateStr}`.replace(/[^a-zA-Z0-9_-]/g, "_");
        ops.push({
          type: "set",
          ref: db.collection("syncMatches").doc(docId),
          data: {
            fixtureId: docId,
            home: fx.home,
            away: fx.away,
            homeGoals: fx.homeGoals,
            awayGoals: fx.awayGoals,
            date: fx.dateStr,
            status: fx.homeGoals != null ? "FINISHED" : "SCHEDULED",
            source: "fbref",
            leagueCode: league.code,
            leagueName: league.name,
            updatedAt: Timestamp.now()
          }
        });
      }

      for (let i = 0; i < ops.length; i += 400) {
        const chunk = ops.slice(i, i + 400);
        const b = db.batch();
        chunk.forEach(op => b.set(op.ref, op.data, { merge: true }));
        await b.commit();
      }

      totalStats += teams.length;
      totalFixtures += fixtures.length;
    } catch (e) {
      console.error(`   ${league.name} failed: ${e.message}`);
    }
  }

  console.log(`\n✅ FBref sync: ${totalStats} teams, ${totalFixtures} fixtures`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });