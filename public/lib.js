// lib.js — shared math & utilities for the app

export function logFactorial(k) {
  let s = 0;
  for (let i = 2; i <= k; i++) s += Math.log(i);
  return s;
}
export function poissonPmf(k, lambda) {
  if (lambda <= 0) return k === 0 ? 1 : 0;
  return Math.exp(-lambda + k * Math.log(lambda) - logFactorial(k));
}
export function dixonColesTau(k, h, xh, xa, rho) {
  if (k === 0 && h === 0) return 1 - xh * xa * rho;
  if (k === 0 && h === 1) return 1 + xh * rho;
  if (k === 1 && h === 0) return 1 + xa * rho;
  if (k === 1 && h === 1) return 1 - rho;
  return 1;
}
export function buildScoreMatrix(xh, xa, mg = 8, rho = -0.13) {
  const m = [];
  for (let k = 0; k <= mg; k++) {
    m[k] = [];
    for (let h = 0; h <= mg; h++) {
      let p = poissonPmf(k, xh) * poissonPmf(h, xa);
      p *= dixonColesTau(k, h, xh, xa, rho);
      m[k][h] = Math.max(p, 0);
    }
  }
  let total = 0;
  for (let k = 0; k <= mg; k++)
    for (let h = 0; h <= mg; h++)
      total += m[k][h];
  if (total > 0)
    for (let k = 0; k <= mg; k++)
      for (let h = 0; h <= mg; h++)
        m[k][h] /= total;
  return m;
}

export function computeStats(xh, xa, mg = 8, rho = -0.13) {
  const matrix = buildScoreMatrix(xh, xa, mg, rho);
  let pH = 0, pD = 0, pA = 0;
  let pBTTS_yes = 0;
  let pO15 = 0, pO25 = 0, pO35 = 0, pO45 = 0;
  const scores = [];

  for (let k = 0; k <= mg; k++) {
    for (let h = 0; h <= mg; h++) {
      const p = matrix[k][h];
      const total = k + h;
      if (k > h) pH += p;
      else if (k === h) pD += p;
      else pA += p;
      if (k > 0 && h > 0) pBTTS_yes += p;
      if (total > 1.5) pO15 += p;
      if (total > 2.5) pO25 += p;
      if (total > 3.5) pO35 += p;
      if (total > 4.5) pO45 += p;
      scores.push({ k, h, p });
    }
  }
  scores.sort((a, b) => b.p - a.p);
  return {
    pH, pD, pA, pBTTS_yes,
    pO15, pO25, pO35, pO45,
    top5: scores.slice(0, 5),
    matrix, maxGoals: mg
  };
}

export const ALL_TIPS = [
  { id: "1X",     label: "1X (Home or Draw)",   icon: "🛡️", prob: s => s.pH + s.pD },
  { id: "X2",     label: "X2 (Draw or Away)",   icon: "🛡️", prob: s => s.pD + s.pA },
  { id: "12",     label: "12 (Home or Away)",   icon: "🛡️", prob: s => s.pH + s.pA },
  { id: "1",      label: "Home Win (1)",        icon: "🏠", prob: s => s.pH },
  { id: "X",      label: "Draw (X)",            icon: "🤝", prob: s => s.pD },
  { id: "2",      label: "Away Win (2)",        icon: "✈️", prob: s => s.pA },
  { id: "O15",    label: "Over 1.5 goals",      icon: "⬆️", prob: s => s.pO15 },
  { id: "O25",    label: "Over 2.5 goals",      icon: "⬆️", prob: s => s.pO25 },
  { id: "O35",    label: "Over 3.5 goals",      icon: "⬆️", prob: s => s.pO35 },
  { id: "U25",    label: "Under 2.5 goals",     icon: "⬇️", prob: s => 1 - s.pO25 },
  { id: "U35",    label: "Under 3.5 goals",     icon: "⬇️", prob: s => 1 - s.pO35 },
  { id: "U45",    label: "Under 4.5 goals",     icon: "⬇️", prob: s => 1 - s.pO45 },
  { id: "BTTS_Y", label: "BTTS — Yes",          icon: "⚽", prob: s => s.pBTTS_yes },
  { id: "BTTS_N", label: "BTTS — No",           icon: "🚫", prob: s => 1 - s.pBTTS_yes }
];

function tipFitsScoreline(id, k, h) {
  const total = k + h;
  switch (id) {
    case "1X":     return k >= h;
    case "X2":     return k <= h;
    case "12":     return k !== h;
    case "1":      return k > h;
    case "X":      return k === h;
    case "2":      return k < h;
    case "O15":    return total > 1.5;
    case "O25":    return total > 2.5;
    case "O35":    return total > 3.5;
    case "U25":    return total < 2.5;
    case "U35":    return total < 3.5;
    case "U45":    return total < 4.5;
    case "BTTS_Y": return k > 0 && h > 0;
    case "BTTS_N": return k === 0 || h === 0;
  }
  return true;
}

export function buildTips(stats) {
  const top5 = stats.top5;
  const compatible = ALL_TIPS.filter(t =>
    top5.every(s => tipFitsScoreline(t.id, s.k, s.h))
  );
  return compatible
    .map(t => ({ id: t.id, label: t.label, icon: t.icon, p: t.prob(stats) }))
    .filter(t => t.p >= 0.45)
    .sort((a, b) => b.p - a.p)
    .slice(0, 8);
}

export function stars(p) {
  if (p >= 0.75) return "★★★";
  if (p >= 0.60) return "★★☆";
  return "★☆☆";
}
export function confidenceClass(p) {
  if (p >= 0.75) return "high";
  if (p >= 0.60) return "medium";
  return "low";
}

export function fmtDate(d) {
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}
export function fmtTime(d) {
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

export function renderScoreMatrixTable(matrix, maxGoals, highlight = true) {
  let maxP = -1, maxK = 0, maxH = 0;
  if (highlight) {
    for (let k = 0; k <= maxGoals; k++)
      for (let h = 0; h <= maxGoals; h++)
        if (matrix[k][h] > maxP) { maxP = matrix[k][h]; maxK = k; maxH = h; }
  }
  let html = '<thead><tr><th>H \\ A</th>';
  for (let h = 0; h <= maxGoals; h++) html += `<th>${h}</th>`;
  html += '</tr></thead><tbody>';
  for (let k = 0; k <= maxGoals; k++) {
    html += `<tr><td class="corner">${k}</td>`;
    for (let h = 0; h <= maxGoals; h++) {
      const p = matrix[k][h] * 100;
      const isMax = highlight && k === maxK && h === maxH;
      const cls = isMax ? "highlight" : "";
      const txt = p >= 0.05 ? p.toFixed(2) : (p > 0 ? p.toFixed(3) : "0");
      html += `<td class="${cls}">${txt}</td>`;
    }
    html += "</tr>";
  }
  html += "</tbody>";
  return html;
}

// ============================================================
// MODEL FITTING (for custom leagues)
// ============================================================
export function fitModel(matches) {
  if (!matches || matches.length < 10) return null;
  const valid = matches.filter(m => m.homeGoals != null && m.awayGoals != null);
  if (valid.length < 10) return null;

  const sorted = [...valid].sort((a, b) => new Date(a.date) - new Date(b.date));
  const n = sorted.length;

  let hg = 0, ag = 0;
  for (const m of sorted) { hg += m.homeGoals; ag += m.awayGoals; }
  const avgH = hg / n;
  const avgA = ag / n;
  const sl = x => Math.log(Math.max(x, 1e-9));
  const mu = sl(avgA);
  const muHome = sl(avgH) - sl(avgA);

  const ts = {};
  for (const m of sorted) {
    if (!ts[m.home]) ts[m.home] = { fW: 0, aW: 0, w: 0 };
    if (!ts[m.away]) ts[m.away] = { fW: 0, aW: 0, w: 0 };
    ts[m.home].fW += m.homeGoals;
    ts[m.home].aW += m.awayGoals;
    ts[m.home].w += 1;
    ts[m.away].fW += m.awayGoals;
    ts[m.away].aW += m.homeGoals;
    ts[m.away].w += 1;
  }

  const teams = {};
  for (const nm in ts) {
    const s = ts[nm];
    teams[nm] = {
      att: sl(s.fW / s.w) - mu,
      def: sl(s.aW / s.w) - mu,
      matches: s.w
    };
  }
  return { mu, muHome, teams, matchesUsed: n, avgHome: avgH, avgAway: avgA };
}

export function predictFromModel(model, home, away) {
  if (!model) return null;
  const h = model.teams[home];
  const a = model.teams[away];
  if (!h || !a) return null;
  const xgHome = Math.exp(model.mu) * Math.exp(model.muHome) * Math.exp(h.att) * Math.exp(a.def);
  const xgAway = Math.exp(model.mu) * Math.exp(a.att) * Math.exp(h.def);
  return { xgHome, xgAway };
}

// ============================================================
// CSV PARSING
// ============================================================
export function parseLeagueCsv(text) {
  const lines = text.trim().split(/\r?\n/).filter(l => l.trim());
  if (lines.length < 2) throw new Error("CSV must have a header row");

  const splitLine = (line) => {
    const out = [];
    let cur = "", inQ = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') { inQ = !inQ; continue; }
      if (c === ',' && !inQ) { out.push(cur); cur = ""; continue; }
      cur += c;
    }
    out.push(cur);
    return out.map(s => s.trim());
  };

  const header = splitLine(lines[0]).map(h =>
    h.toLowerCase().replace(/[^a-z0-9]/g, "")
  );
  const find = (aliases) => header.findIndex(h => aliases.includes(h));

  const idx = {
    season:     find(["season", "seasonyear", "year"]),
    date:       find(["date", "matchdate", "kickoff", "datetime"]),
    home:       find(["home", "hometeam", "h"]),
    away:       find(["away", "awayteam", "a"]),
    homeGoals:  find(["homegoals", "hg", "homescore", "fthg"]),
    awayGoals:  find(["awaygoals", "ag", "awayscore", "ftag"]),
    result:     find(["result", "score", "ftscore", "fulltime", "scoreline"])
  };

  if (idx.home < 0 || idx.away < 0) {
    throw new Error("CSV must have home/away columns (found: " + header.join(", ") + ")");
  }
  if (idx.homeGoals < 0 && idx.result < 0) {
    throw new Error("CSV must have either homeGoals/awayGoals columns OR a combined Result column");
  }

  const matches = [];
  let skipped = 0;

  for (let i = 1; i < lines.length; i++) {
    const parts = splitLine(lines[i]);
    const home = parts[idx.home] || "";
    const away = parts[idx.away] || "";
    if (!home || !away) { skipped++; continue; }

    let homeGoals = null, awayGoals = null;

    if (idx.homeGoals >= 0 && idx.awayGoals >= 0) {
      const pg = (v) => {
        if (v == null || v === "") return null;
        const n = parseInt(v, 10);
        return Number.isFinite(n) ? n : null;
      };
      homeGoals = pg(parts[idx.homeGoals]);
      awayGoals = pg(parts[idx.awayGoals]);
    } else if (idx.result >= 0) {
      const raw = (parts[idx.result] || "").trim();
      if (raw) {
        const m = raw.match(/(\d+)\s*[-:–]\s*(\d+)/);
        if (m) {
          homeGoals = parseInt(m[1], 10);
          awayGoals = parseInt(m[2], 10);
        }
      }
    }

    let dateStr = "";
    if (idx.date >= 0) {
      const rawDate = (parts[idx.date] || "").trim();
      dateStr = normalizeDate(rawDate);
    }

    matches.push({
      season: idx.season >= 0 ? (parts[idx.season] || "") : "",
      date: dateStr,
      home: normalizeTeamName(home),
      away: normalizeTeamName(away),
      homeGoals,
      awayGoals
    });
  }

  return { matches, skipped, header };
}

function normalizeDate(raw) {
  if (!raw) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw;
  const m = raw.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (m) {
    const [, dd, mm, yyyy, hh = "00", min = "00"] = m;
    const d = String(dd).padStart(2, "0");
    const mo = String(mm).padStart(2, "0");
    const h = String(hh).padStart(2, "0");
    return `${yyyy}-${mo}-${d}T${h}:${min}:00`;
  }
  return raw;
}

const TEAM_ALIASES = {
  "st. louis city sc": "st. louis",
  "st louis city sc": "st. louis",
  "charlotte fc": "charlotte",
  "fc cincinnati": "cincinnati",
  "atlanta united": "atlanta",
  "atlanta united fc": "atlanta",
  "d.c. united": "d.c.",
  "dc united": "d.c.",
  "philadelphia union": "philadelphia",
  "orlando city": "orlando",
  "orlando city sc": "orlando",
  "red bull new york": "new york",
  "new york red bulls": "new york",
  "vancouver whitecaps fc": "vancouver",
  "vancouver whitecaps": "vancouver",
  "real salt lake": "salt lake",
  "austin fc": "austin",
  "minnesota united fc": "minnesota",
  "minnesota united": "minnesota",
  "fc dallas": "dallas",
  "toronto fc": "toronto",
  "houston dynamo fc": "houston",
  "houston dynamo": "houston",
  "chicago fire fc": "chicago",
  "chicago fire": "chicago",
  "nashville sc": "nashville",
  "new england revolution": "new england",
  "los angeles football club": "lafc",
  "inter miami cf": "miami",
  "inter miami": "miami",
  "portland timbers": "portland",
  "portland timbers fc": "portland",
  "columbus crew": "columbus",
  "columbus crew sc": "columbus",
  "san diego fc": "san diego",
  "cf montréal": "montréal",
  "cf montreal": "montreal",
  "san jose earthquakes": "san jose",
  "sporting kansas city": "kansas city",
  "sporting kc": "kansas city",
  "la galaxy": "la",
  "new york city football club": "new york city",
  "new york city fc": "new york city",
  "seattle sounders fc": "seattle",
  "seattle sounders": "seattle",
  "colorado rapids": "colorado",
  "manchester city fc": "manchester city",
  "manchester united fc": "manchester united",
  "arsenal fc": "arsenal",
  "chelsea fc": "chelsea",
  "liverpool fc": "liverpool",
  "tottenham hotspur": "tottenham",
  "spurs": "tottenham",
  "wolverhampton wanderers": "wolves",
  "brighton and hove albion": "brighton",
  "nottingham forest": "nottm forest"
};

export function normalizeTeamName(name) {
  if (!name) return name;
  const key = String(name).toLowerCase().trim();
  return TEAM_ALIASES[key] || name.trim();
}

// ============================================================
// TUNABLE MODEL FIT
// ============================================================
export function fitTunableModel(matches, { rho = -0.13, xi = 0.003, shrink = 8 } = {}) {
  if (matches.length < 15) return null;
  const sorted = [...matches].sort((a, b) => new Date(a.date || a.utcDate) - new Date(b.date || b.utcDate));
  const n = sorted.length;

  const weights = sorted.map((_, i) => Math.exp(-xi * (n - 1 - i)));

  let wSum = 0, wHome = 0, wAway = 0;
  for (let i = 0; i < n; i++) {
    wSum += weights[i];
    wHome += weights[i] * sorted[i].homeGoals;
    wAway += weights[i] * sorted[i].awayGoals;
  }
  const avgH = wHome / wSum;
  const avgA = wAway / wSum;

  const sl = x => Math.log(Math.max(x, 1e-9));
  const mu = sl(avgA);
  const muHome = sl(avgH) - sl(avgA);

  const ts = {};
  for (let i = 0; i < n; i++) {
    const m = sorted[i], w = weights[i];
    if (!ts[m.home]) ts[m.home] = { fW: 0, aW: 0, w: 0 };
    if (!ts[m.away]) ts[m.away] = { fW: 0, aW: 0, w: 0 };
    ts[m.home].fW += w * m.homeGoals;
    ts[m.home].aW += w * m.awayGoals;
    ts[m.home].w += w;
    ts[m.away].fW += w * m.awayGoals;
    ts[m.away].aW += w * m.homeGoals;
    ts[m.away].w += w;
  }

  const teams = {};
  for (const nm in ts) {
    const s = ts[nm];
    const rawAtt = sl(s.fW / s.w) - mu;
    const rawDef = sl(s.aW / s.w) - mu;
    const k = shrink;
    const sh = s.w / (s.w + k);
    teams[nm] = { att: sh * rawAtt, def: sh * rawDef };
  }

  return { mu, muHome, teams, matchesUsed: n, params: { rho, xi, shrink } };
}

export function predictStatsWithRho(model, home, away, rho = -0.13) {
  const h = model.teams[home], a = model.teams[away];
  if (!h || !a) return null;
  const xgHome = Math.exp(model.mu) * Math.exp(model.muHome) * Math.exp(h.att) * Math.exp(a.def);
  const xgAway = Math.exp(model.mu) * Math.exp(a.att) * Math.exp(h.def);
  return computeStatsWithRho(xgHome, xgAway, rho);
}

export function computeStatsWithRho(xh, xa, rho = -0.13) {
  const mg = 8;
  const matrix = buildScoreMatrixRho(xh, xa, mg, rho);
  let pH = 0, pD = 0, pA = 0;
  let pBTTS_yes = 0, pO15 = 0, pO25 = 0, pO35 = 0, pO45 = 0;
  const scores = [];
  for (let k = 0; k <= mg; k++) {
    for (let h = 0; h <= mg; h++) {
      const p = matrix[k][h];
      const total = k + h;
      if (k > h) pH += p; else if (k === h) pD += p; else pA += p;
      if (k > 0 && h > 0) pBTTS_yes += p;
      if (total > 1.5) pO15 += p;
      if (total > 2.5) pO25 += p;
      if (total > 3.5) pO35 += p;
      if (total > 4.5) pO45 += p;
      scores.push({ k, h, p });
    }
  }
  scores.sort((a, b) => b.p - a.p);
  return { pH, pD, pA, pBTTS_yes, pO15, pO25, pO35, pO45, top5: scores.slice(0, 5) };
}

function buildScoreMatrixRho(xh, xa, mg, rho) {
  const m = [];
  for (let k = 0; k <= mg; k++) {
    m[k] = [];
    for (let h = 0; h <= mg; h++) {
      let p = poissonPmf(k, xh) * poissonPmf(h, xa);
      p *= dixonColesTau(k, h, xh, xa, rho);
      m[k][h] = Math.max(p, 0);
    }
  }
  let t = 0;
  for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) t += m[k][h];
  if (t > 0) for (let k = 0; k <= mg; k++) for (let h = 0; h <= mg; h++) m[k][h] /= t;
  return m;
}

// ============================================================
// Market comparison & ensemble helpers
// ============================================================

export function compareToMarket(modelProbs, marketProbs) {
  if (!marketProbs) return null;
  return {
    home: (modelProbs.pH - marketProbs.home) * 100,
    draw: (modelProbs.pD - marketProbs.draw) * 100,
    away: (modelProbs.pA - marketProbs.away) * 100,
  };
}

export function blendWithMarket(modelProbs, marketProbs, modelWeight = 0.3) {
  if (!marketProbs) return modelProbs;
  const mw = modelWeight;
  const kw = 1 - mw;
  return {
    pH: mw * modelProbs.pH + kw * marketProbs.home,
    pD: mw * modelProbs.pD + kw * marketProbs.draw,
    pA: mw * modelProbs.pA + kw * marketProbs.away,
  };
}

export function findValueBet(modelProbs, marketProbs, threshold = 10) {
  if (!marketProbs) return null;
  const diffs = compareToMarket(modelProbs, marketProbs);
  let best = null;
  for (const side of ["home", "draw", "away"]) {
    const d = diffs[side];
    // Ignore gaps > 25pp — those indicate bad xG data, not real value
    if (d >= threshold && d <= 25) {
      if (!best || d > best.edge) {
        best = { side, edge: d };
      }
    }
  }
  return best;
}

export function findMarketFavourite(marketProbs) {
  if (!marketProbs) return null;
  const entries = [
    { side: "home", prob: marketProbs.home },
    { side: "draw", prob: marketProbs.draw },
    { side: "away", prob: marketProbs.away },
  ];
  entries.sort((a, b) => b.prob - a.prob);
  const top = entries[0];
  if (top.prob >= 0.55) {
    return { side: top.side, prob: top.prob };
  }
  return null;
}

export function calibrateProb(p, factor = 0.85) {
  return 0.5 + (p - 0.5) * factor;
}