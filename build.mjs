#!/usr/bin/env node
// Builds the weekly quizzes (one per league) from the latest finished matchweek of each league, using API-Football.
//
//   node build.mjs [--leagues 39,140,135,78,61] [--season 2026] [--round 11] [--out latest.json]
//
// Every question is made by a template from the round's own results and goal events, and its answer is recomputed from those facts, so
// nothing is invented. A round is only used when all of its matches are finished (matches the league has postponed or cancelled are
// left out, and then the whole-round questions are skipped) and each match's goal events add up to its score; a match whose events do
// not add up gets no scorer questions. A league's quiz is only written when at least MIN_QUESTIONS questions survive; otherwise its
// previous quiz stays in the file for a while. Needs APISPORTS_KEY in the environment or in .env. Raw responses are cached in
// data/raw/weekly (git-ignored).
//
// This folder is self-contained so it can live in its own small repository, where .github/workflows/weekly.yml runs it each week.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { LEAGUES, LEAGUE_ORDER, decodeEntities, expandName, loadEnv, makeCodeFor, lastRound, roundDone, stopIfRefused } from './common.mjs';

loadEnv();

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const SEASON = Number(arg('season', 2026));
const OUT = arg('out', 'latest.json');
const LEAGUE_IDS = String(arg('leagues', LEAGUE_ORDER.join(',')))
  .split(',')
  .map(Number)
  .filter((id) => LEAGUES[id]);
const WANT_ROUND = arg('round', null);
const MIN_QUESTIONS = 8;
const TARGET = 10;
const KEEP_DAYS = 28; // a league whose new quiz cannot be built keeps its last one for this long

const KEY = process.env.APISPORTS_KEY;
if (!KEY) throw new Error('APISPORTS_KEY is not set (add it to .env or the environment).');
const BASE = 'https://v3.football.api-sports.io';
const CACHE = 'data/raw/weekly';
mkdirSync(CACHE, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = 0;

async function get(path, cacheFile) {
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

// a small seeded random source, so the same round always gives the same quiz
function rngFrom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const shuffled = (list, rng) => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const roundNo = (r) => Number(/(\d+)\s*$/.exec(r)?.[1] ?? 0);

const FINISHED = new Set(['FT', 'AET', 'PEN']);

/** Builds the quiz for one league's latest finished matchweek, or returns null when there is nothing good to publish. */
async function buildQuiz(LEAGUE) {
  const { short: SHORT, codeFix: CODE_FIX } = LEAGUES[LEAGUE];
  // ── the round ────────────────────────────────────────────────────────────────────────────

  const all = await get(`/fixtures?league=${LEAGUE}&season=${SEASON}`, null);
  const byRound = new Map();
  for (const f of all.response) (byRound.get(f.league.round) ?? byRound.set(f.league.round, []).get(f.league.round)).push(f);
  const regular = [...byRound.entries()].filter(([name]) => /Regular Season/i.test(name));
  const round = WANT_ROUND ? `Regular Season - ${WANT_ROUND}` : lastRound(regular)?.[0];
  if (!round || !byRound.has(round)) {
    console.log(`${SHORT}: no fully finished matchweek found.`);
    return null;
  }
  const allInRound = byRound.get(round);
  const fixtures = allInRound.filter((f) => FINISHED.has(f.fixture.status.short)).sort((a, b) => a.fixture.timestamp - b.fixture.timestamp);
  if (!roundDone(allInRound)) {
    console.log(`${SHORT}: ${round} still has unfinished matches.`);
    return null;
  }
  const missing = allInRound.length - fixtures.length; // matches of the round that were not played in it
  const MW = roundNo(round);

  // three-letter codes for the scorelines ("LIV 4 - 0 MUN"), from the league's own team list
  const teamList = await get(`/teams?league=${LEAGUE}&season=${SEASON}`, `${CACHE}/teams-${LEAGUE}-${SEASON}.json`);
  const codeFor = makeCodeFor(teamList, CODE_FIX);

  const matches = [];
  for (const f of fixtures) {
    const ev = await get(`/fixtures/events?fixture=${f.fixture.id}`, `${CACHE}/events-${f.fixture.id}.json`);
    const goals = ev.response
      .filter((e) => e.type === 'Goal' && e.detail !== 'Missed Penalty' && e.player?.name)
      .map((e) => ({ pid: e.player.id, player: decodeEntities(e.player.name), team: e.team.id === f.teams.home.id ? 'home' : 'away', minute: e.time.elapsed + (e.time.extra ?? 0), elapsed: e.time.elapsed, extra: e.time.extra ?? 0, own: e.detail === 'Own Goal', pen: e.detail === 'Penalty' }))
      .sort((a, b) => a.minute - b.minute);
    const reds = ev.response
      .filter((e) => e.type === 'Card' && /red|second yellow/i.test(e.detail ?? '') && e.player?.name)
      .map((e) => ({ pid: e.player.id, player: decodeEntities(e.player.name), team: e.team.id === f.teams.home.id ? 'home' : 'away', minute: e.time.elapsed + (e.time.extra ?? 0), elapsed: e.time.elapsed, extra: e.time.extra ?? 0 }));
    // everyone in either matchday squad (starting eleven and substitutes), with the side they were on
    const lu = await get(`/fixtures/lineups?fixture=${f.fixture.id}`, `${CACHE}/lineups-${f.fixture.id}.json`);
    const squad = [];
    for (const entry of lu.response) {
      const side = entry.team.id === f.teams.home.id ? 'home' : 'away';
      for (const x of entry.startXI ?? []) squad.push({ pid: x.player.id, name: decodeEntities(x.player.name), side, starter: true, pos: x.player.pos ?? null });
      for (const x of entry.substitutes ?? []) squad.push({ pid: x.player.id, name: decodeEntities(x.player.name), side, starter: false, pos: x.player.pos ?? null });
    }
    const gh = f.goals.home;
    const ga = f.goals.away;
    matches.push({ id: f.fixture.id, date: f.fixture.date.slice(0, 10), home: f.teams.home.name, away: f.teams.away.name, hc: codeFor(f.teams.home), ac: codeFor(f.teams.away), gh, ga, goals, reds, squad, reliable: goals.length === gh + ga && squad.length >= 22 });
  }
  const dates = matches.map((m) => m.date).sort();
  console.log(`${SHORT} MW${MW}: ${matches.length} matches (${dates[0]} to ${dates[dates.length - 1]}), ${matches.filter((m) => !m.reliable).length} with events that do not add up.`);

  // ── question templates ──────────────────────────────────────────────────────────────────

  const rng = rngFrom(SEASON * 1000 + LEAGUE * 31 + MW);
  const stamp = (g) => `${g.elapsed}${g.extra ? `+${g.extra}` : ''}'`;
  const line = (m, gh, ga) => `${m.hc} ${gh} - ${ga} ${m.ac}`;
  const fx = (m) => line(m, m.gh, m.ga);
  const tie = (m) => `${m.home} v ${m.away}`;
  const teamOf = (m, g) => (g.team === 'home' ? m.home : m.away);
  const oppOf = (m, g) => (g.team === 'home' ? m.away : m.home);
  // a player is written as a token (the id) until the end, when every name is looked up in one consistent style
  const tok = (pid) => `⟦${pid}⟧`;
  const rawName = new Map(); // pid -> the name the API gave

  /** Four distinct options with the right one placed at random; null when there are not enough wrong ones. */
  function make(kind, prompt, correct, wrongPool, explanation, fixtureIds, nearPool = []) {
    // wrong answers from the same match come first (they make the question fair), the rest of the round fills up
    const near = shuffled([...new Set(nearPool.filter((w) => w !== correct))], rng);
    const far = shuffled([...new Set(wrongPool.filter((w) => w !== correct && !near.includes(w)))], rng);
    if (near.length + far.length < 3) return null;
    const chosen = [...near, ...far].slice(0, 3);
    const options = shuffled([correct, ...chosen], rng);
    return { kind, prompt, choices: options, answerIndex: options.indexOf(correct), explanation, fixtureIds };
  }

  /**
   * Four numbers, ascending, where the right one is the lowest, second, third or highest at random. The others are random distinct values
   * within `reach` of it (between `lo` and `hi`), so "pick the middle one" does not work.
   */
  function makeNum(kind, prompt, correct, lo, hi, reach, explanation, fixtureIds) {
    const below = [];
    const above = [];
    for (let d = 1; d <= reach; d++) {
      if (correct - d >= lo) below.push(correct - d);
      if (correct + d <= hi) above.push(correct + d);
    }
    const ranks = [0, 1, 2, 3].filter((r) => r <= below.length && 3 - r <= above.length);
    if (ranks.length === 0) return null;
    const r = ranks[Math.floor(rng() * ranks.length)];
    const wrong = [...shuffled(below, rng).slice(0, r), ...shuffled(above, rng).slice(0, 3 - r)];
    const options = [correct, ...wrong].sort((a, b) => a - b).map(String);
    return { kind, prompt, choices: options, answerIndex: options.indexOf(String(correct)), explanation, fixtureIds };
  }

  const cand = [];
  const add = (q) => q && cand.push(q);

  for (const m of matches) {
    if (!m.reliable) continue;
    for (const x of m.squad) rawName.set(x.pid, x.name);
    for (const g of m.goals) rawName.set(g.pid, g.player);
    const real = m.goals.filter((g) => !g.own);
    const counts = new Map();
    for (const g of real) counts.set(g.pid, (counts.get(g.pid) ?? 0) + 1);

    /**
     * Wrong answers for a player question: only people who were in one of THIS match's two squads. Other scorers of the match come first,
     * then the same side's players (starters before substitutes), then the other side's. `banned` is everyone who would also be right.
     */
    const posOf = new Map(m.squad.map((x) => [x.pid, x.pos]));
    // Positions group as keeper / defender / midfielder / forward. A wrong answer is never a goalkeeper (unless the answer is one) and
    // comes from the answer's own group first, then the group next to it, so the position never gives the answer away.
    const NEXT = { D: ['M'], M: ['F', 'D'], F: ['M'], G: [] };
    const wrongFor = (sideOfAnswer, banned, answerPid) => {
      const mine = posOf.get(answerPid) ?? null;
      const squad = m.squad.filter((x) => !banned.has(x.pid) && (mine === 'G' ? x.pos === 'G' : x.pos !== 'G'));
      const grp = (x) => (mine ? (x.pos === mine ? 0 : (NEXT[mine] ?? []).includes(x.pos) ? 1 : 2) : 0);
      // tiers, best first: same side and group, same side and next group, other side and group, other side and next group, anything else
      const tiers = [[], [], [], [], []];
      for (const x of squad) {
        const same = x.side === sideOfAnswer;
        tiers[grp(x) === 0 ? (same ? 0 : 2) : grp(x) === 1 ? (same ? 1 : 3) : 4].push(x);
      }
      // scorers of the match come first inside a tier; the game's other scorers are the most believable wrong answers
      const order = (list) => [...shuffled(list.filter((x) => counts.has(x.pid)), rng), ...shuffled(list.filter((x) => !counts.has(x.pid)), rng)];
      const flat = tiers.flatMap(order).map((x) => tok(x.pid));
      // make() shuffles `near`, so it only gets the first three: the best three, never mixing in a worse tier while a better one has players
      return { near: flat.slice(0, 3), far: flat.slice(3) };
    };

    // a player who scored exactly twice, when only one player did
    const twice = [...counts].filter(([, n]) => n === 2).map(([p]) => p);
    if (twice.length === 1) {
      const p = twice[0];
      const g0 = real.find((g) => g.pid === p);
      const mins = real.filter((g) => g.pid === p).map(stamp).join(' and ');
      const w = wrongFor(g0.team, new Set([...counts].filter(([, n]) => n >= 2).map(([id]) => id)), p);
      add(make('brace', `Who scored twice for ${teamOf(m, g0)} in ${tie(m)}?`, tok(p), w.far, `${tok(p)} scored twice (${mins}) in ${fx(m)}.`, [m.id], w.near));
    }

    // the first goal, when it was a real goal and nobody else scored at the same minute
    if (m.goals.length > 0 && !m.goals[0].own && (m.goals.length === 1 || m.goals[1].minute !== m.goals[0].minute)) {
      const first = m.goals[0];
      const w = wrongFor(first.team, new Set([first.pid]), first.pid);
      add(make('opener', `Who scored the first goal in ${tie(m)}?`, tok(first.pid), w.far, `${tok(first.pid)} opened the scoring for ${teamOf(m, first)} on ${stamp(first)} in ${fx(m)}.`, [m.id], w.near));
    }

    // a goal in stoppage time, when only one player scored in stoppage time
    const late = real.filter((g) => g.extra > 0);
    const lateIds = [...new Set(late.map((g) => g.pid))];
    if (lateIds.length === 1) {
      const g0 = late[0];
      const w = wrongFor(g0.team, new Set(lateIds), lateIds[0]);
      add(make('stoppage', `Who scored in stoppage time for ${teamOf(m, g0)} against ${oppOf(m, g0)}?`, tok(lateIds[0]), w.far, `${tok(lateIds[0])} scored in stoppage time (${late.map(stamp).join(' and ')}) in ${fx(m)}.`, [m.id], w.near));
    }
  }

  // a player sent off, when only one was in the match
  for (const m of matches) {
    if (!m.reliable || m.reds.length !== 1) continue;
    const r = m.reds[0];
    if (!m.squad.some((x) => x.pid === r.pid)) continue;
    const posOf = m.squad.find((x) => x.pid === r.pid)?.pos ?? null;
    const squad = m.squad.filter((x) => x.pid !== r.pid && x.pos !== 'G' && posOf !== 'G');
    // sent off players are mostly defenders and midfielders: wrong answers share the position group so it is no clue
    const sameGroup = (x) => x.pos === posOf;
    const tok2 = (x) => tok(x.pid);
    const sameSide = squad.filter((x) => x.side === r.team);
    const near = [...shuffled(sameSide.filter(sameGroup), rng), ...shuffled(sameSide.filter((x) => !sameGroup(x)), rng)].map(tok2).slice(0, 3);
    const far = shuffled(squad.filter((x) => x.side !== r.team), rng).map(tok2);
    add(make('sentoff', `Who was sent off for ${r.team === 'home' ? m.home : m.away} in ${tie(m)}?`, tok(r.pid), far, `${tok(r.pid)} was sent off on ${r.elapsed}${r.extra ? `+${r.extra}` : ''}' in ${fx(m)}.`, [m.id], near));
  }

  // a team that was behind and still won, when that happened once in the round
  const comebacks = [];
  for (const m of matches) {
    if (!m.reliable || m.gh === m.ga) continue;
    const winner = m.gh > m.ga ? 'home' : 'away';
    let h = 0;
    let a = 0;
    let behind = false;
    for (const g of m.goals) {
      const scoringSide = g.own ? (g.team === 'home' ? 'away' : 'home') : g.team;
      if (scoringSide === 'home') h++;
      else a++;
      if ((winner === 'home' && h < a) || (winner === 'away' && a < h)) behind = true;
    }
    if (behind) comebacks.push(m);
  }
  if (!missing && comebacks.length === 1) {
    const m = comebacks[0];
    const win = m.gh > m.ga ? m.home : m.away;
    add(make('comeback', `In which match did a team come from behind to win in Matchweek ${MW}?`, tie(m), matches.filter((o) => o !== m).map(tie), `${win} trailed and won ${m.gh} - ${m.ga} (${fx(m)}).`, [m.id]));
  }

  // the scoreline of a match, written with the team codes: LIV 4 - 0 MUN
  for (const m of matches) {
    const right = line(m, m.gh, m.ga);
    // wrong scorelines: nudges of the right one, bigger changes, and real scores from the rest of the round, so the right one is not
    // simply the score the others are all a goal away from
    const variants = [[m.gh + 1, m.ga], [m.gh, m.ga + 1], [m.ga, m.gh], [m.gh - 1, m.ga], [m.gh, m.ga - 1], [m.gh + 1, m.ga + 1], [m.gh + 2, m.ga], [m.gh, m.ga + 2], [m.gh + 1, m.ga - 1], [m.gh - 1, m.ga + 1], [m.gh - 2, m.ga], [m.gh, m.ga - 2], ...matches.filter((o) => o !== m).map((o) => [o.gh, o.ga])];
    const wrong = [...new Set(variants.filter(([x, y]) => x >= 0 && y >= 0 && !(x === m.gh && y === m.ga)).map(([x, y]) => line(m, x, y)))];
    add(make('score', `What was the score in ${tie(m)}?`, right, wrong, `${fx(m)}.`, [m.id]));
  }

  // which match ended with a given score, when only one did
  const scoreCounts = new Map();
  for (const m of matches) scoreCounts.set(`${m.gh}-${m.ga}`, (scoreCounts.get(`${m.gh}-${m.ga}`) ?? 0) + 1);
  for (const m of matches) {
    const s = `${m.gh}-${m.ga}`;
    if (scoreCounts.get(s) !== 1) continue;
    const wrong = matches.filter((o) => `${o.gh}-${o.ga}` !== s).map(tie);
    add(make('ended', `Which match ended ${m.gh} - ${m.ga}?`, tie(m), wrong, `${fx(m)} was the only ${m.gh} - ${m.ga} of the week.`, [m.id]));
  }

  // whole-round questions
  const teams = new Map();
  const bump = (name, k, n) => teams.set(name, { ...(teams.get(name) ?? { for: 0, against: 0 }), [k]: (teams.get(name)?.[k] ?? 0) + n });
  for (const m of matches) {
    bump(m.home, 'for', m.gh);
    bump(m.home, 'against', m.ga);
    bump(m.away, 'for', m.ga);
    bump(m.away, 'against', m.gh);
  }
  const tally = [...teams].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.for - a.for);
  if (!missing && tally[0].for > tally[1].for) {
    const top = tally[0];
    add(make('mostgoals', `Which team scored the most goals in Matchweek ${MW}?`, top.name, tally.slice(1).filter((t) => t.for < top.for).map((t) => t.name), `${top.name} scored ${top.for}.`, matches.filter((m) => m.home === top.name || m.away === top.name).map((m) => m.id)));
  }
  const margin = (m) => Math.abs(m.gh - m.ga);
  const biggest = [...matches].sort((a, b) => margin(b) - margin(a));
  if (!missing && margin(biggest[0]) > margin(biggest[1])) {
    const m = biggest[0];
    const winner = m.gh > m.ga ? m.home : m.away;
    const winners = matches.filter((o) => margin(o) > 0 && margin(o) < margin(m)).map((o) => (o.gh > o.ga ? o.home : o.away));
    add(make('biggestwin', `Which team had the biggest win of Matchweek ${MW}?`, winner, winners, `${fx(m)}.`, [m.id]));
  }
    const draws = matches.filter((m) => m.gh === m.ga).length;
  if (!missing) add(makeNum('draws', `How many matches ended in a draw in Matchweek ${MW}?`, draws, 0, matches.length, 4, `${draws} of the ${matches.length} matches were drawn.`, matches.filter((m) => m.gh === m.ga).map((m) => m.id)));
  const total = matches.reduce((n, m) => n + m.gh + m.ga, 0);
  if (!missing) add(makeNum('totalgoals', `How many goals were scored in Matchweek ${MW} in total?`, total, 1, 999, 7, `${total} goals in ${matches.length} matches.`, matches.map((m) => m.id)));
  const clean = matches.reduce((n, m) => n + (m.ga === 0 ? 1 : 0) + (m.gh === 0 ? 1 : 0), 0);
  if (!missing) add(makeNum('cleansheets', `How many clean sheets were kept in Matchweek ${MW}?`, clean, 0, matches.length * 2, 4, `${clean} teams conceded no goals.`, matches.filter((m) => m.gh === 0 || m.ga === 0).map((m) => m.id)));

  // red cards over the round
  const redTotal = matches.reduce((n, m) => n + m.reds.length, 0);
  if (!missing && matches.every((m) => m.reliable)) add(makeNum('redcards', `How many red cards were shown in Matchweek ${MW}?`, redTotal, 0, 12, 4, `${redTotal} red card${redTotal === 1 ? '' : 's'} in ${matches.length} matches.`, matches.filter((m) => m.reds.length > 0).map((m) => m.id)));

  // the table and winning runs after the round, from every finished match of the season up to the end of the round
  const cutoff = Math.max(...fixtures.map((f) => f.fixture.timestamp));
  const played = all.response.filter((f) => FINISHED.has(f.fixture.status.short) && f.fixture.timestamp <= cutoff).sort((a, b) => a.fixture.timestamp - b.fixture.timestamp);
  const table = new Map();
  const rowOf = (name) => table.get(name) ?? table.set(name, { name, pts: 0, gf: 0, ga: 0, run: 0 }).get(name);
  for (const f of played) {
    const h = rowOf(f.teams.home.name);
    const a = rowOf(f.teams.away.name);
    h.gf += f.goals.home; h.ga += f.goals.away; a.gf += f.goals.away; a.ga += f.goals.home;
    h.pts += f.goals.home > f.goals.away ? 3 : f.goals.home === f.goals.away ? 1 : 0;
    a.pts += f.goals.away > f.goals.home ? 3 : f.goals.home === f.goals.away ? 1 : 0;
    h.run = f.goals.home > f.goals.away ? h.run + 1 : 0;
    a.run = f.goals.away > f.goals.home ? a.run + 1 : 0;
  }
  const standing = [...table.values()].sort((a, b) => b.pts - a.pts || b.gf - b.ga - (a.gf - a.ga) || b.gf - a.gf);
  if (!missing && standing.length >= 12) {
    const [lead, second] = standing;
    // only when the top of the table is clear without tie-breaks
    if (lead.pts > second.pts) add(make('leader', `Which team is top of the table after Matchweek ${MW}?`, lead.name, [], `${lead.name} lead the table on ${lead.pts} points after Matchweek ${MW}.`, [], standing.slice(1, 6).map((r) => r.name)));
    const best = [...standing].sort((a, b) => b.run - a.run);
    if (best[0].run >= 3 && best[0].run > best[1].run) {
      const at = standing.indexOf(best[0]);
      const lo = Math.max(0, Math.min(at - 3, standing.length - 8));
      const neighbours = standing.slice(lo, lo + 8).filter((r) => r !== best[0]).map((r) => r.name);
      add(make('streak', `Which team has the longest winning run in the league after Matchweek ${MW}?`, best[0].name, [], `${best[0].name} have won ${best[0].run} league games in a row.`, [], neighbours));
    }
  }

  // ── choose and write ────────────────────────────────────────────────────────────────────

  // a mix of kinds: at most two of the same kind (three for the scorer questions), whole-round questions kept to a few
  const LIMIT = { brace: 2, opener: 2, stoppage: 2, sentoff: 1, comeback: 1, score: 2, ended: 2, mostgoals: 1, biggestwin: 1, draws: 1, totalgoals: 1, cleansheets: 1, redcards: 1, leader: 1, streak: 1 };
  // every kind that has a question gets a turn before any kind gets a second one, and the order of kinds is random, so the ten
  // questions vary from week to week instead of being the same template list
  const kinds = shuffled([...new Set(cand.map((q) => q.kind))], rng);
  const firsts = kinds.map((k) => shuffled(cand.filter((q) => q.kind === k), rng)[0]);
  const order = [...firsts, ...shuffled(cand.filter((q) => !firsts.includes(q)), rng)];
  const picked = [];
  const used = new Map();
  for (const q of order) {
    if (picked.length >= TARGET) break;
    const n = used.get(q.kind) ?? 0;
    if (n >= (LIMIT[q.kind] ?? 1)) continue;
    // at most four whole-round questions (numbers, table), so most of the quiz is about the matches themselves
    if (q.fixtureIds.length !== 1 && picked.filter((p) => p.fixtureIds.length !== 1).length >= 4) continue;
    // one question per match for the match-level kinds, so the quiz is not all about two games
    if (q.fixtureIds.length === 1 && picked.filter((p) => p.fixtureIds.length === 1 && p.fixtureIds[0] === q.fixtureIds[0]).length >= 2) continue;
    // no two questions with the same answer (one player should not be the answer to a brace and a stoppage-time question)
    if (picked.some((p) => p.choices[p.answerIndex] === q.choices[q.answerIndex] && ['brace', 'opener', 'stoppage'].includes(p.kind))) continue;
    used.set(q.kind, n + 1);
    picked.push(q);
  }
  // whole-round questions go last, the rest in a stable but shuffled order
  const roundWide = picked.filter((q) => q.fixtureIds.length !== 1);
  const matchLevel = picked.filter((q) => q.fixtureIds.length === 1);
  const finalQs = [...matchLevel, ...roundWide];

  if (finalQs.length < MIN_QUESTIONS) {
    console.log(`Only ${finalQs.length} good questions (need ${MIN_QUESTIONS}): nothing published.`);
    return null;
  }

  // ── names: one consistent style for every option ───────────────────────────────────────
  // Lineups give abbreviated names ("E. Anderson") and events often give full ones, so every name that reaches the quiz is looked up by id
  // (/players gives the first name) and expanded the way the rest of the app does it. A question whose names still do not share one style
  // is written with initials for everyone, so the style never gives the answer away.
  const ids = [...new Set(finalQs.flatMap((q) => [...(q.choices.join(' ') + ' ' + q.explanation).matchAll(/⟦(\d+)⟧/g)].map((m) => Number(m[1]))))];
  const display = new Map();
  for (const id of ids) {
    let name = rawName.get(id) ?? String(id);
    try {
      const p = await get(`/players?id=${id}&season=${SEASON}`, `${CACHE}/player-${id}-${SEASON}.json`);
      const raw = p.response?.[0]?.player;
      if (raw) name = decodeEntities(expandName({ ...raw, name: decodeEntities(rawName.get(id) ?? raw.name) }));
    } catch {
      // keep the name the match data gave
    }
    display.set(id, name);
  }
  const ABBREV = /^[A-ZÀ-Þ]\.\s/u;
  const initials = (n) => (ABBREV.test(n) ? n : n.includes(' ') ? `${n[0]}. ${n.split(' ').slice(1).join(' ')}` : n);
  for (const q of finalQs) {
    const names = q.choices.map((c) => c.replace(/⟦(\d+)⟧/g, (_, id) => display.get(Number(id))));
    const playerQuestion = q.choices.every((c) => /^⟦\d+⟧$/.test(c));
    const mixed = playerQuestion && new Set(names.map((n) => ABBREV.test(n))).size > 1;
    q.choices = mixed ? names.map(initials) : names;
    q.explanation = q.explanation.replace(/⟦(\d+)⟧/g, (_, id) => (mixed ? initials(display.get(Number(id))) : display.get(Number(id))));
    q.answerIndex = q.answerIndex; // positions never change
  }

  const slug = SHORT.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const label = `${SHORT} - MW${MW}`;
  const today = new Date().toISOString().slice(0, 10);
  const quiz = {
    id: `${slug}-${SEASON}-mw${MW}`,
    leagueId: LEAGUE,
    label,
    league: fixtures[0].league.name,
    season: SEASON,
    round: MW,
    from: dates[0],
    to: dates[dates.length - 1],
    generatedAt: today,
    provenance: 'api',
    sourceRef: `API-Football fixtures and events, ${fixtures[0].league.name} ${SEASON}-${String(SEASON + 1).slice(2)}, ${round}`,
    questions: finalQs.map((q, i) => ({ id: `${slug}-mw${MW}-${i + 1}`, ...q, checkedAt: today })),
  };
  for (const q of quiz.questions) console.log(`  - [${q.kind}] ${q.prompt}  ->  ${q.choices[q.answerIndex]}   (${q.choices.join(' | ')})`);
  console.log(`${label}: ${quiz.questions.length} questions`);
  return quiz;
}

// ── run every league, keep the last quiz of a league that could not be rebuilt, write one file ─────

let previous = [];
try {
  previous = JSON.parse(readFileSync(OUT, 'utf8')).quizzes ?? [];
} catch {
  // no earlier file
}
const today = new Date().toISOString().slice(0, 10);
const recent = (q) => (Date.parse(today) - Date.parse(q.to)) / 86400000 <= KEEP_DAYS;
const quizzes = [];
let failed = 0;
for (const id of LEAGUE_IDS) {
  let quiz = null;
  try {
    quiz = await buildQuiz(id);
  } catch (e) {
    console.log(`${LEAGUES[id].short}: ${e.message}`);
  }
  if (!quiz) {
    failed++;
    quiz = previous.find((q) => q.leagueId === id && recent(q)) ?? null;
    if (quiz) console.log(`${LEAGUES[id].short}: keeping ${quiz.label} from the earlier file.`);
  }
  if (quiz) quizzes.push(quiz);
}
if (quizzes.length === 0) {
  console.log('Nothing to publish.');
  process.exit(1);
}
mkdirSync(dirname(OUT) || '.', { recursive: true });
writeFileSync(OUT, JSON.stringify({ version: 2, generatedAt: today, quizzes }, null, 2) + '\n');
console.log(`\n${quizzes.length} quizzes written to ${OUT} (${calls} requests used${failed ? `, ${failed} league(s) not rebuilt` : ''}).`);
