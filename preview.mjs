#!/usr/bin/env node
// Builds the "next matchweek" data for the five leagues from API-Football: the fixtures with kick-off and venue, the table position and
// form of every team, the last meetings of each pairing, and every team's squad (for the combined XI).
//
//   node preview.mjs [--leagues 39,140,135,78,61] [--season 2026] [--out preview.json]
//
// The upcoming round is the earliest round (by kick-off) in which at least half of the matches are still to be played (a postponed match
// that was given a new date does not make an old round "upcoming"). The Champions League is covered the same way, with its league-stage
// matchdays and knockout rounds; its clubs that are already in a domestic league reuse that squad. A league that cannot be built keeps its previous entry for up to
// KEEP_DAYS. Needs APISPORTS_KEY in the environment or in .env. About 1 + 1 + 1 + 20 + 10 requests per league (fixtures, teams, standings,
// squads, head-to-head); responses are cached per day in data/raw/weekly (git-ignored).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { LEAGUES, PREVIEW_ORDER, decodeEntities, loadEnv, makeCodeFor, mainRoles, rolesFromLineup, nextRound, catchUps, stopIfRefused } from './common.mjs';

loadEnv();
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const SEASON = Number(arg('season', 2026));
const OUT = arg('out', 'preview.json');
const LEAGUE_IDS = String(arg('leagues', PREVIEW_ORDER.join(',')))
  .split(',')
  .map(Number)
  .filter((id) => LEAGUES[id]);
const KEEP_DAYS = 14;

const KEY = process.env.APISPORTS_KEY;
if (!KEY) throw new Error('APISPORTS_KEY is not set (add it to .env or the environment).');
const BASE = 'https://v3.football.api-sports.io';
const CACHE = 'data/raw/weekly';
mkdirSync(CACHE, { recursive: true });
const today = new Date().toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = 0;

async function get(path, cacheName) {
  const cacheFile = cacheName ? `${CACHE}/${cacheName}-${today}.json` : null;
  if (cacheFile && existsSync(cacheFile)) return JSON.parse(readFileSync(cacheFile, 'utf8'));
  calls++;
  const res = await fetch(BASE + path, { headers: { 'x-apisports-key': KEY } });
  const j = await res.json();
  const e = j.errors;
  stopIfRefused(e);
  if (e && (Array.isArray(e) ? e.length : Object.keys(e).length)) throw new Error(`${path}: ${JSON.stringify(e)}`);
  if (cacheFile) writeFileSync(cacheFile, JSON.stringify(j));
  await sleep(300);
  return j;
}

// a lineup of a finished match never changes, so it is cached for good (build.mjs shares the same files)
async function lineupOf(fixtureId) {
  const file = `${CACHE}/lineups-${fixtureId}.json`;
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const j = await get(`/fixtures/lineups?fixture=${fixtureId}`, null);
  writeFileSync(file, JSON.stringify(j));
  return j;
}
const ROLE_MATCHES = 8; // each player's roles come from his team's last eight league matches

const roundNo = (r) => Number(/(\d+)\s*$/.exec(r)?.[1] ?? 0);
const TO_PLAY = new Set(['NS', 'TBD']);
const PLAYED = new Set(['FT', 'AET', 'PEN']);
const POS = { Goalkeeper: 'GK', Defender: 'DEF', Midfielder: 'MID', Attacker: 'FWD' };
const POS_ORDER = { GK: 0, DEF: 1, MID: 2, FWD: 3 };

async function buildLeague(LEAGUE, haveSquad) {
  const { short, codeFix, cup } = LEAGUES[LEAGUE];
  const all = await get(`/fixtures?league=${LEAGUE}&season=${SEASON}`, `fixtures-${LEAGUE}-${SEASON}`);
  const byRound = new Map();
  for (const f of all.response) {
    if (!cup && !/Regular Season/i.test(f.league.round)) continue; // domestic leagues: league rounds only
    (byRound.get(f.league.round) ?? byRound.set(f.league.round, []).get(f.league.round)).push(f);
  }
  const upcoming = nextRound([...byRound.entries()]);
  if (!upcoming) {
    console.log(`${short}: no upcoming matchweek found.`);
    return null;
  }
  const [round, own] = upcoming;
  const extra = cup ? [] : catchUps([...byRound.entries()], round, own);
  const fs = [...own, ...extra];
  const stage = /League Stage - (\d+)/i.exec(round);
  const MW = cup ? (stage ? Number(stage[1]) : 0) : roundNo(round);
  const label = cup ? (stage ? `${short} - MD${MW}` : `${short} - ${round}`) : `${short} - MW${MW}`;

  const teamList = await get(`/teams?league=${LEAGUE}&season=${SEASON}`, `teams-${LEAGUE}-${SEASON}`);
  const inRound = new Set(fs.flatMap((f) => [f.teams.home.id, f.teams.away.id]));
  const codeFor = makeCodeFor(teamList, codeFix, cup ? inRound : null);
  const standings = await get(`/standings?league=${LEAGUE}&season=${SEASON}`, `standings-${LEAGUE}-${SEASON}`);
  const table = new Map((standings.response?.[0]?.league?.standings?.[0] ?? []).map((r) => [r.team.id, r]));

  const teams = [];
  for (const x of teamList.response) {
    const t = x.team;
    if (cup && !inRound.has(t.id)) continue;
    const row = table.get(t.id);
    let squad = [];
    if (inRound.has(t.id) && !(cup && haveSquad.has(t.id))) {
      const sq = await get(`/players/squads?team=${t.id}`, `squad-${t.id}`);
      squad = (sq.response?.[0]?.players ?? [])
        .filter((p) => POS[p.position])
        .map((p) => ({ id: p.id, name: decodeEntities(p.name), num: p.number ?? null, pos: POS[p.position], age: p.age ?? null }))
        .sort((a, b) => POS_ORDER[a.pos] - POS_ORDER[b.pos] || (a.num ?? 99) - (b.num ?? 99));
      // minutes played this season in every competition, so the app can show a team's main players first (null when the API has none)
      if (squad.length > 0) {
        const mins = new Map();
        try {
          for (let page = 1, pages = 1; page <= pages && page <= 3; page++) {
            const pl = await get(`/players?team=${t.id}&season=${SEASON}&page=${page}`, `players-${t.id}-${page}`);
            pages = pl.paging?.total ?? 1;
            for (const x of pl.response ?? []) mins.set(x.player.id, (mins.get(x.player.id) ?? 0) + x.statistics.reduce((n, s) => n + (s.games?.minutes ?? 0), 0));
          }
        } catch (e) {
          console.log(`${short}: no minutes for ${t.name} (${e.message})`);
        }
        squad = squad.map((p) => ({ ...p, min: mins.has(p.id) ? mins.get(p.id) : null }));
      }
    }
    teams.push({ id: t.id, name: t.name, code: codeFor(t), pos: row?.rank ?? null, pts: row?.points ?? null, played: row?.all?.played ?? null, form: row?.form ? String(row.form).slice(-5) : null, squad });
  }

  // each player's main roles (LB, CB, LW, ST ...) from where he lined up in his team's last matches, read off the lineup grids
  const finished = all.response.filter((x) => PLAYED.has(x.fixture.status.short)).sort((a, b) => b.fixture.timestamp - a.fixture.timestamp);
  for (const team of teams) {
    if (team.squad.length === 0) continue;
    const seen = new Map();
    for (const m of finished.filter((x) => x.teams.home.id === team.id || x.teams.away.id === team.id).slice(0, ROLE_MATCHES)) {
      try {
        const lu = await lineupOf(m.fixture.id);
        const entry = (lu.response ?? []).find((e) => e.team.id === team.id);
        for (const [pid, role] of rolesFromLineup(entry?.startXI)) (seen.get(pid) ?? seen.set(pid, []).get(pid)).push(role);
      } catch (e) {
        console.log(`${short}: no lineup for fixture ${m.fixture.id} (${e.message})`);
      }
    }
    team.squad = team.squad.map((p) => {
      const r = mainRoles(seen.get(p.id) ?? []);
      return r.length ? { ...p, r } : p;
    });
  }

  const fixtures = [];
  for (const f of fs.sort((a, b) => a.fixture.timestamp - b.fixture.timestamp)) {
    let h2h = [];
    try {
      const h = await get(`/fixtures/headtohead?h2h=${f.teams.home.id}-${f.teams.away.id}&last=5`, `h2h-${f.teams.home.id}-${f.teams.away.id}`);
      h2h = h.response
        .filter((m) => m.goals.home != null && m.goals.away != null)
        .map((m) => ({ date: m.fixture.date.slice(0, 10), home: codeFor(m.teams.home), away: codeFor(m.teams.away), gh: m.goals.home, ga: m.goals.away, comp: m.league.name }))
        .sort((a, b) => (a.date < b.date ? 1 : -1));
    } catch (e) {
      console.log(`${short}: no head-to-head for ${f.teams.home.name} v ${f.teams.away.name} (${e.message})`);
    }
    fixtures.push({
      id: f.fixture.id,
      kickoff: f.fixture.date,
      venue: f.fixture.venue?.name ?? null,
      city: f.fixture.venue?.city ?? null,
      status: PLAYED.has(f.fixture.status.short) ? 'played' : TO_PLAY.has(f.fixture.status.short) ? 'upcoming' : 'other',
      gh: PLAYED.has(f.fixture.status.short) ? f.goals.home : null,
      ga: PLAYED.has(f.fixture.status.short) ? f.goals.away : null,
      homeId: f.teams.home.id,
      awayId: f.teams.away.id,
      h2h,
    });
  }
  // the dates are the round's own: the app only takes a download whose first day is not earlier than the one it has
  const ownIds = new Set(own.map((f) => f.fixture.id));
  const dates = fixtures.filter((x) => ownIds.has(x.id)).map((x) => x.kickoff.slice(0, 10)).sort();
  const thin = teams.filter((t) => inRound.has(t.id) && t.squad.length < 11 && !(cup && haveSquad.has(t.id))).map((t) => t.name);
  if (thin.length) console.log(`${short}: squads too small for a combined XI: ${thin.join(', ')}`);
  console.log(`${label}: ${fixtures.length} fixtures (${dates[0]} to ${dates[dates.length - 1]}), ${teams.length} teams, ${teams.reduce((n, t) => n + t.squad.length, 0)} squad players.`);
  return { leagueId: LEAGUE, short, name: all.response[0]?.league?.name ?? short, season: SEASON, round: MW, label, from: dates[0], to: dates[dates.length - 1], fixtures, teams };
}

let previous = [];
try {
  previous = JSON.parse(readFileSync(OUT, 'utf8')).leagues ?? [];
} catch {
  // no earlier file
}
const leagues = [];
for (const id of LEAGUE_IDS) {
  let entry = null;
  try {
    entry = await buildLeague(id, new Set(leagues.flatMap((l) => l.teams.filter((t) => t.squad.length >= 11).map((t) => t.id))));
  } catch (e) {
    console.log(`${LEAGUES[id].short}: ${e.message}`);
  }
  if (!entry) {
    const old = previous.find((l) => l.leagueId === id);
    if (old && (Date.parse(today) - Date.parse(old.from)) / 86400000 <= KEEP_DAYS) {
      console.log(`${LEAGUES[id].short}: keeping ${old.label} from the earlier file.`);
      entry = old;
    }
  }
  if (entry) leagues.push(entry);
}
if (leagues.length === 0) {
  console.log('Nothing to publish.');
  process.exit(1);
}
mkdirSync(dirname(OUT) || '.', { recursive: true });
writeFileSync(OUT, JSON.stringify({ version: 1, generatedAt: today, leagues }) + '\n');
console.log(`\n${leagues.length} leagues written to ${OUT} (${calls} requests used).`);
