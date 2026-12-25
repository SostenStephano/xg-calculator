// ============================================================
// FBref scraper — 36 leagues
// Writes:
//   /teamXg/{leagueCode}__{team}   — season xG per team
//   /syncMatches/fbref_{code}_{id} — fixtures & results
// Falls back gracefully if a league page 404s.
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

// FBref competition IDs — find at https://fbref.com/en/comps/
const LEAGUES = [
  // Top 5 + seconds
  { id: "9",   code: "PL",    name: "Premier League",       slug: "Premier-League" },
  { id: "12",  code: "PD",    name: "La Liga",              slug: "La-Liga" },
  { id: "11",  code: "SA",    name: "Serie A",              slug: "Serie-A" },
  { id: "20",  code: "BL1",   name: "Bundesliga",           slug: "Bundesliga" },
  { id: "13",  code: "FL1",   name: "Ligue 1",              slug: "Ligue-1" },
  { id: "10",  code: "ELC",   name: "Championship",         slug: "Championship" },
  { id: "17",  code: "PD2",   name: "Segunda División",     slug: "Segunda-Division" },
  { id: "18",  code: "SA2",   name: "Serie B",              slug: "Serie-B" },
  { id: "33",  code: "BL2",   name: "2. Bundesliga",        slug: "2-Bundesliga" },
  { id: "60",  code: "FL2",   name: "Ligue 2",              slug: "Ligue-2" },
  // Europe
  { id: "23",  code: "DED",   name: "Eredivisie",           slug: "Eredivisie" },
  { id: "32",  code: "PPL",   name: "Primeira Liga",        slug: "Primeira-Liga" },
  { id: "37",  code: "BPL",   name: "Jupiler Pro League",   slug: "Belgian-First-Division-A" },
  { id: "26",  code: "TSL",   name: "Süper Lig",            slug: "Super-Lig" },
  { id: "40",  code: "SPFL",  name: "Scottish Premiership", slug: "Scottish-Premiership" },
  { id: "35",  code: "AUT",   name: "Austrian Bundesliga",  slug: "Austrian-Bundesliga" },
  { id: "27",  code: "SSL",   name: "Swiss Super League",   slug: "Swiss-Super-League" },
  { id: "50",  code: "SLD",   name: "Superliga",            slug: "Danish-Superliga" },
  { id: "28",  code: "NOR",   name: "Eliteserien",          slug: "Eliteserien" },
  { id: "29",  code: "SWE",   name: "Allsvenskan",          slug: "Allsvenskan" },
  { id: "31",  code: "POL",   name: "Ekstraklasa",          slug: "Ekstraklasa" },
  { id: "48",  code: "CZE",   name: "Czech First League",   slug: "Czech-First-League" },
  { id: "36",  code: "GRE",   name: "Greek Super League",   slug: "Super-League-Greece" },
  { id: "47",  code: "ROM",   name: "SuperLiga",            slug: "Liga-I" },
  { id: "30",  code: "RUS",   name: "Russian Premier League", slug: "Russian-Premier-League" },
  { id: "56",  code: "UKR",   name: "Ukrainian Premier League", slug: "Ukrainian-Premier-League" },
  // Americas
  { id: "24",  code: "BSA",   name: "Brasileirão Série A",  slug: "Serie-A" },
  { id: "38",  code: "BSB",   name: "Brasileirão Série B",  slug: "Serie-B" },
  { id: "21",  code: "ARG",   name: "Liga Profesional",     slug: "Liga-Profesional" },
  { id: "22",  code: "MLS",   name: "MLS",                  slug: "Major-League-Soccer" },
  { id: "31",  code: "LIGAMX", name: "Liga MX",             slug: "Liga-MX" },
  // Asia
  { id: "25",  code: "J1",    name: "J1 League",            slug: "J1-League" },
  { id: "55",  code: "K1",    name: "K League 1",           slug: "K-League-1" },
  { id: "70",  code: "SLL",   name: "Saudi Pro League",     slug: "Saudi-Professional-League" },
  // UEFA Cups
  { id: "8",   code: "CL",    name: "Champions League",     slug: "Champions-League" },
  { id: "19",  code: "EL",    name: "Europa League",        slug: "Europa-League" },
  { id: "882", code: "UECL",  name: "Conference League",    slug: "Europa-Conference-League" }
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
    if ((Date.now() - stat.mtimeMs) / 3600000 < 6) return fs.readFileSync(cachePath, "utf8");
  } catch (_) {}
  await new Promise(r => setTimeout(r, DELAY_MS));
  const res = await axios.get(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 13_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml",
      "Accept-Language": "en-US,en;q=0.9"
    },
    timeout: 25000
  });
  fs.writeFileSync(cachePath, res.data);
  return res.data;
}

async function scrapeTeamStats(league, season) {
  const url = `https://fbref.com/en/comps/${league.id}/${season}/stats/${season}-${league.slug}-Stats`;
  const html = await politeFetch(url, `teamstats_${league.code}_${season}`);
  const $ = cheerio.load(html);
  const teams = [];
  $("#stats_squads_standard_for tbody tr").each((_, row) => {
    const $r = $(row);
    const name = $r.find("th a").first().text().trim();
    if (!name || name === "Squad") return;
    const num = (sel) => {
      const v = parseFloat($r.find(sel).text().trim());
      return Number.isFinite(v) ? v : 0;
    };
    teams.push({
      name,
      matches: num("[data-stat='games']"),
      goalsFor: num("[data-stat='goals']"),
      goalsAgainst: num("[data-stat='goals_against']"),
      xgFor: num("[data-stat='xg_for']"),
      xgAgainst: num("[data-stat='xg_against']"),
      xgDiff: num("[data-stat='xg_diff']")
    });
  });
  return teams;
}

async function scrapeFixtures(league, season) {
  const url = `https://fbref.com/en/comps/${league.id}/${season}/scores-fixtures/${season}-${league.slug}-Scores-and-Fixtures`;
  const html = await politeFetch(url, `fixtures_${league.code}_${season}`);
  const $ = cheerio.load(html);
  const matches = [];
  $("table.stats_table tbody tr").each((_, row) => {
    const $r = $(row);
    const home = $r.find("td[data-stat='home_team'] a").text().trim() ||
                 $r.find("td[data-stat='home_team']").text().trim();
    const away = $r.find("td[data-stat='away_team'] a").text().trim() ||
                 $r.find("td[data-stat='away_team']").text().trim();
    if (!home || !away) return;
    const dateStr = $r.find("th[data-stat='date']").text().trim() ||
                    $r.find("[data-stat='date']").text().trim();
    const scoreText = $r.find("td[data-stat='score']").text().trim();
    let homeGoals = null, awayGoals = null;
    if (scoreText && scoreText.includes("–")) {
      const parts = scoreText.split("–").map(s => parseInt(s.trim(), 10));
      if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
        homeGoals = parts[0]; awayGoals = parts[1];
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

  let totalTeams = 0, totalFixtures = 0;

  for (const league of LEAGUES) {
    console.log(`\n─── ${league.name} (${league.code}) ───`);
    try {
      // ---- Team xG ----
      const teams = await scrapeTeamStats(league, season);
      console.log(`   ${teams.length} teams (xG)`);

      const teamOps = [];
      for (const t of teams) {
        const matches = Math.max(t.matches, 1);
        const docId = `${league.code}__${t.name.replace(/[^a-zA-Z0-9]/g, "_")}`;
        teamOps.push({
          type: "set",
          ref: db.collection("teamXg").doc(docId),
          data: {
            teamId: docId, teamName: t.name,
            leagueCode: league.code, leagueName: league.name,
            season, matches: t.matches,
            goalsFor: t.goalsFor, goalsAgainst: t.goalsAgainst,
            xgFor: t.xgFor, xgAgainst: t.xgAgainst, xgDiff: t.xgDiff,
            per90: {
              xgFor: t.xgFor / matches, xgAgainst: t.xgAgainst / matches,
              goalsFor: t.goalsFor / matches, goalsAgainst: t.goalsAgainst / matches
            },
            source: "fbref",
            updatedAt: Timestamp.now()
          }
        });
      }
      for (let i = 0; i < teamOps.length; i += 400) {
        const chunk = teamOps.slice(i, i + 400);
        const b = db.batch();
        chunk.forEach(op => b.set(op.ref, op.data, { merge: true }));
        await b.commit();
      }
      totalTeams += teams.length;

      // ---- Fixtures ----
      const fixtures = await scrapeFixtures(league, season);
      console.log(`   ${fixtures.length} fixtures`);

      const fixtureOps = [];
      let idx = 0;
      for (const fx of fixtures) {
        const docId = `fbref_${league.code}_${fx.home.replace(/[^a-zA-Z0-9]/g, "")}_${fx.away.replace(/[^a-zA-Z0-9]/g, "")}_${fx.dateStr}`.replace(/[^a-zA-Z0-9_-]/g, "_");
        let utcDate = fx.dateStr || new Date().toISOString();
        // Try parse FBref date format like "2026-12-21"
        const m = (fx.dateStr || "").match(/(\d{4}-\d{2}-\d{2})/);
        if (m) utcDate = `${m[1]}T15:00:00Z`;
        const isFinished = fx.homeGoals != null && fx.awayGoals != null;
        fixtureOps.push({
          type: "set",
          ref: db.collection("syncMatches").doc(docId),
          data: {
            fixtureId: docId,
            home: fx.home,
            away: fx.away,
            homeGoals: fx.homeGoals,
            awayGoals: fx.awayGoals,
            status: isFinished ? "FINISHED" : "SCHEDULED",
            utcDate,
            leagueId: `fbref_${league.code}`,
            leagueCode: league.code,
            leagueName: league.name,
            source: "fbref",
            updatedAt: Timestamp.now()
          }
        });
        idx++;
      }
      for (let i = 0; i < fixtureOps.length; i += 400) {
        const chunk = fixtureOps.slice(i, i + 400);
        const b = db.batch();
        chunk.forEach(op => b.set(op.ref, op.data, { merge: true }));
        await b.commit();
      }
      totalFixtures += fixtures.length;

    } catch (e) {
      console.error(`   ${league.name} failed: ${e.message}`);
    }
  }

  console.log(`\n✅ FBref sync: ${totalTeams} teams, ${totalFixtures} fixtures across ${LEAGUES.length} leagues`);
  process.exit(0);
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });