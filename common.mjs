// Pieces shared by build.mjs (the weekly quizzes) and preview.mjs (the next-matchweek data).
import { existsSync, readFileSync } from 'node:fs';

/** Reads KEY=VALUE lines from .env without overwriting anything already in the environment. */
export function loadEnv(path = '.env') {
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, 'utf8').split('\n')) {
    const line = raw.trim();
    const eq = line.indexOf('=');
    if (!line || line.startsWith('#') || eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, '$2');
    if (!(key in process.env)) process.env[key] = value;
  }
}

/**
 * A refused key, a lapsed plan or a used-up daily allowance stops the whole run, so the job fails and GitHub sends an email.
 * Otherwise every league would quietly keep its old data and the run would look fine.
 */
export function stopIfRefused(errors) {
  const why = errors?.token ?? errors?.access ?? errors?.requests;
  if (!why) return;
  console.error(`API-Football refused the request: ${why}\nCheck the APISPORTS_KEY value and the subscription.`);
  process.exit(1);
}

/** The API HTML-escapes some names ("N&apos;Golo Kanté"). */
export const decodeEntities = (s) =>
  String(s ?? '')
    .replace(/&apos;|&#0?39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
/** "H. Kane" + first names "Harry Edward" -> "Harry Kane"; kept abbreviated when no first name matches the initial. */
export function expandName(player) {
  const m = /^([A-ZÀ-Þ])\.\s+(.+)$/u.exec(player.name ?? '');
  if (!m) return player.name;
  const first = (player.firstname ?? '').trim().split(/\s+/).filter(Boolean).find((g) => g[0].toUpperCase() === m[1]);
  return first ? `${first} ${m[2]}` : player.name;
}

const HOUR = 3600000;
/** A round's matches can run Friday to Monday; further back than this, what is left of it is a match that was moved. */
const ROUND_SPAN = 4 * 24 * HOUR;

const middle = (fs) => fs.map((f) => f.fixture.timestamp * 1000).sort((a, b) => a - b)[Math.floor(fs.length / 2)];
const toCome = (f, now) => (f.fixture.status.short === 'NS' || f.fixture.status.short === 'TBD') && f.fixture.timestamp * 1000 > now - 3 * HOUR;
const PLAYED = new Set(['FT', 'AET', 'PEN']);
const CALLED_OFF = new Set(['PST', 'CANC', 'ABD', 'AWD', 'WO']); // postponed, cancelled, abandoned, awarded, walkover: no match to quiz

/**
 * A round counts as finished when every match is played, called off or moved well past the round, and at least two thirds
 * were played.
 */
export function roundDone(fs) {
  const moved = (f) => f.fixture.timestamp * 1000 > middle(fs) + ROUND_SPAN;
  const over = fs.every((f) => PLAYED.has(f.fixture.status.short) || CALLED_OFF.has(f.fixture.status.short) || moved(f));
  return over && fs.filter((f) => PLAYED.has(f.fixture.status.short)).length * 3 >= fs.length * 2;
}

/** The finished round played most recently. Not the highest number: rounds are sometimes played out of order, midweek. */
export function lastRound(rounds) {
  return rounds.filter(([, fs]) => roundDone(fs)).sort((a, b) => middle(b[1]) - middle(a[1]))[0];
}

/** Matches moved from other rounds that are played before this round ends, so a midweek catch-up game is listed too. */
export function catchUps(rounds, name, fs, now = Date.now()) {
  const end = Math.max(...fs.map((f) => f.fixture.timestamp));
  return rounds
    .filter(([other]) => other !== name)
    .flatMap(([, list]) => list.filter((f) => toCome(f, now) && f.fixture.timestamp <= end && f.fixture.timestamp * 1000 > middle(list) + ROUND_SPAN));
}

/**
 * The matchweek to show as next, as [name, fixtures]: the earliest one (by where most of its matches fall) that still has a
 * match to come. So it stays current until its last game, Sunday and Monday included, and a game moved weeks away does not
 * hold its old round open.
 */
export function nextRound(rounds, now = Date.now()) {
  return rounds
    .filter(([, fs]) => fs.some((f) => toCome(f, now)) && middle(fs) >= now - ROUND_SPAN)
    .sort((a, b) => middle(a[1]) - middle(b[1]))[0];
}

/** The leagues quizzed, with the short name used on the home card. Team codes the API gets wrong are fixed per league. */
export const LEAGUES = {
  39: { short: 'Prem', codeFix: { 'Aston Villa': 'AVL', 'Nottingham Forest': 'NFO', Brighton: 'BHA', 'Manchester United': 'MNU' } },
  140: { short: 'La Liga', codeFix: { 'Athletic Club': 'ATH', 'Real Madrid': 'RMA', 'Racing Santander': 'RAC', 'Deportivo La Coruna': 'DEP' } },
  135: { short: 'Serie A', codeFix: {} },
  78: { short: 'Bundesliga', codeFix: { 'Bayer Leverkusen': 'LEV', 'Eintracht Frankfurt': 'SGE', 'FSV Mainz 05': 'M05', 'Borussia Dortmund': 'BVB', 'Borussia Mönchengladbach': 'BMG', '1. FC Köln': 'KOE', 'RB Leipzig': 'RBL', 'Union Berlin': 'UNB', 'FC Schalke 04': 'S04', 'Hamburger SV': 'HSV', 'VfB Stuttgart': 'VFB', 'SC Freiburg': 'SCF', 'SC Paderborn 07': 'SCP' } },
  61: { short: 'Ligue 1', codeFix: { 'Paris FC': 'PFC', 'Le Havre': 'HAC', Lens: 'RCL', 'Le Mans': 'LEM' } },
  // the Champions League: a cup, so it is previewed (fixtures, squads) but never quizzed. Clubs keep the codes they have in their own league.
  2: { short: 'UCL', cup: true, codeFix: {} },
};
/** The order leagues are listed in everywhere. */
export const LEAGUE_ORDER = [39, 140, 135, 78, 61]; // the leagues that get a weekly quiz
/** What the next-matchweek data covers: the leagues, then the Champions League. */
export const PREVIEW_ORDER = [...LEAGUE_ORDER, 2];

// the Champions League reuses every domestic fix
LEAGUES[2].codeFix = Object.assign({}, ...LEAGUE_ORDER.map((id) => LEAGUES[id].codeFix));

/**
 * Three-letter team codes ("LIV", "MNU") from a league's team list, with the league's fixes applied. Throws when two teams of one league
 * end up with the same code, so a bad code never reaches the app. `only` limits that check to the teams actually playing.
 */
export function makeCodeFor(teamList, codeFix, only = null) {
  const codeOf = new Map(teamList.response.map((x) => [x.team.id, (x.team.code ?? '').toUpperCase()]));
  const codeFor = (team) => codeFix[team.name] ?? (codeOf.get(team.id) || team.name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase());
  const seen = new Map();
  for (const x of teamList.response) {
    if (only && !only.has(x.team.id)) continue; // a cup's team list holds qualifiers who are long gone
    const c = codeFor(x.team);
    if (seen.has(c)) throw new Error(`team code ${c} is used by both ${seen.get(c)} and ${x.team.name}: add one to codeFix`);
    seen.set(c, x.team.name);
  }
  return codeFor;
}

/**
 * The role each starter played in one match, from the lineup grid ("row:column": row 1 is the goalkeeper, rows rise towards the attack,
 * column 1 is the left of the pitch for both home and away teams). The roles use the same labels as the formation slots:
 * GK LB CB RB LWB RWB DM CM AM LM RM LW RW ST. Returns a Map of player id -> role.
 */
export function rolesFromLineup(startXI) {
  const rows = new Map();
  for (const x of startXI ?? []) {
    const [r, c] = String(x.player?.grid ?? '').split(':').map(Number);
    if (!r || !c) continue;
    (rows.get(r) ?? rows.set(r, []).get(r)).push({ id: x.player.id, col: c });
  }
  const out = new Map();
  const keys = [...rows.keys()].sort((a, b) => a - b);
  if (keys.length < 3) return out;
  const gkRow = keys[0];
  const line = keys.slice(1); // defence first, attack last
  const back = rows.get(line[0]).length;
  const wingBacks = back === 3 || back === 5; // a back three or five has its wide players in the next row (or the first row for five)
  for (const p of rows.get(gkRow)) out.set(p.id, 'GK');
  line.forEach((key, i) => {
    const members = rows.get(key);
    const n = members.length;
    const first = i === 0;
    const last = i === line.length - 1;
    const midRows = line.length - 2; // rows between defence and attack
    const midIndex = i - 1;
    for (const p of members) {
      const left = p.col === 1;
      const right = p.col === n;
      let role;
      if (first) role = n === 5 ? (left ? 'LWB' : right ? 'RWB' : 'CB') : n === 4 ? (left ? 'LB' : right ? 'RB' : 'CB') : 'CB';
      else if (last) role = n >= 3 && left ? 'LW' : n >= 3 && right ? 'RW' : 'ST';
      else if (midRows >= 2 && midIndex === 0) role = n <= 2 ? 'DM' : 'CM'; // the deeper of two midfield rows
      else if (midRows >= 2) role = n === 3 ? (left ? 'LW' : right ? 'RW' : 'AM') : n >= 4 ? (left ? 'LM' : right ? 'RM' : 'CM') : 'AM';
      else if (n >= 4 && wingBacks && back === 3) role = left ? 'LWB' : right ? 'RWB' : 'CM';
      else if (n >= 4) role = left ? 'LM' : right ? 'RM' : 'CM';
      else role = 'CM';
      out.set(p.id, role);
    }
  });
  return out;
}

/** From the roles a player had over his starts: the roles he played in at least a quarter of them, most frequent first (at most three). */
export function mainRoles(roles) {
  const n = roles.length;
  if (n === 0) return [];
  const count = new Map();
  for (const r of roles) count.set(r, (count.get(r) ?? 0) + 1);
  return [...count].filter(([, c]) => c / n >= 0.25).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([r]) => r);
}
