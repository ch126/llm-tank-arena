// Headless AI tournament.
// Loads every ai/*.js, then plays
//   1. a 1v1 round robin (each pair: half the rounds with powerups, half without; slots swapped halfway)
//   2. a free-for-all with up to 9 AIs per game (all 9-AI combinations if there are more; slots rotated)
// and prints win / draw / suicide / error / speed tables. Fixed seeds, so runs are reproducible.
//
//   node tools/tournament.js                    # default: 100 rounds per pair, 200 FFA rounds
//   node tools/tournament.js --rounds 40 --ffa 80 --only chatgpt,claude,gemini,deepseek --seed 7
//   node tools/tournament.js --wide              # play on the wide 9×5 board
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const ROUNDS = +opt('rounds', 100), FFA = +opt('ffa', 200), SEED = +opt('seed', 1);
const ROUND_CAP = 120;           // seconds of game time before a round is called a draw (timeout)
const DT = 1 / 60;

// ---- seeded Math.random (the game and the AIs all use it) ----
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const seedRandom = s => { Math.random = mulberry32(s); };

// ---- load the game headless ----
const fakeCtx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
global.document = { createElement: () => ({ getContext: () => fakeCtx, width: 0, height: 0 }) };
const TT = require(path.join(ROOT, 'game.js'));
global.TT = TT;
TT.ctx = fakeCtx;
const G = TT.G;

// ---- load every AI file, remember which file registered which name ----
const fileOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'ai')).filter(f => f.endsWith('.js')).sort()) {
  const before = new Set(Object.keys(TT.CONTROLLERS));
  try { require(path.join(ROOT, 'ai', f)); } catch (e) { console.log(`!! ${f} failed to load: ${e.message}`); continue; }
  const added = Object.keys(TT.CONTROLLERS).filter(n => !before.has(n));
  if (!added.length) console.log(`!! ${f} did not call TT.registerAI (or reused an existing name)`);
  for (const n of added) fileOf[n] = f;
}
let names = Object.keys(fileOf);
if (opt('only')) names = opt('only').split(',').filter(n => fileOf[n] || console.log(`!! no AI named ${n}`));
if (names.length < 2) { console.log('need at least 2 AIs, found:', names); process.exit(1); }

// ---- instrumentation: time spent in act(), errors, suicides ----
const stat = {};
for (const n of names) stat[n] = { ms: 0, calls: 0, maxMs: 0, errors: 0, suicides: 0, deaths: 0, kills: 0 };
for (const n of names) {
  const spec = TT.CONTROLLERS[n], act = spec.act;
  spec.act = function (...a) {
    const t0 = performance.now();
    try { return act.apply(this, a); }
    finally { const d = performance.now() - t0; stat[n].ms += d; stat[n].calls++; if (d > stat[n].maxMs) stat[n].maxMs = d; }
  };
}
console.warn = (...a) => { const m = String(a[0]).match(/^AI (.+?)( init)?:/); if (m && stat[m[1]]) stat[m[1]].errors++; };
let slotName = {};
G.onKill = (victim, owner) => {
  const v = slotName[victim];
  if (!v) return;
  stat[v].deaths++;
  if (owner === victim) stat[v].suicides++;
  else if (slotName[owner]) stat[slotName[owner]].kills++;
};

// play `rounds` rounds with the given slot assignment; returns per-slot wins, draws, timeouts
function play(slots, rounds, powerups, seed) {
  seedRandom(seed);
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9]) G.controllers[id] = slots[id - 1] || 'human';
  slotName = Object.fromEntries(slots.map((n, i) => [i + 1, n]));
  G.powerupsOn = powerups;
  G.wide = args.includes('--wide');
  TT.chooseMode(slots.length);
  G.matchRounds = 0;
  G.keys = {}; G.keysPressed = {}; G.keysReleased = {};
  TT.startGame();
  const wins = {}, res = { wins, draws: 0, timeouts: 0, time: 0 };
  let done = 0, cur = TT.R;
  while (done < rounds) {
    TT.frame(DT);
    if (TT.R !== cur) {                         // a new round started: score the old one
      if (cur.winner) wins[cur.winner] = (wins[cur.winner] || 0) + 1; else res.draws++;
      res.time += cur.endTime || cur.time;
      cur = TT.R; done++;
    } else if (cur.time > ROUND_CAP && !cur.ending) {
      res.timeouts++; res.draws++; res.time += cur.time;
      TT.startRound(); cur = TT.R; done++;
    }
  }
  return res;
}

const pct = (a, b) => (b ? (100 * a / b).toFixed(0) + '%' : '-');
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);
const t0 = Date.now();
console.log(`AIs: ${names.map(n => `${n} (${fileOf[n]})`).join(', ')}`);
console.log(`seed ${SEED}; 1v1: ${ROUNDS} rounds per pair; FFA: ${FFA} rounds; a round longer than ${ROUND_CAP}s counts as a draw\n`);

// ---- 1. round robin ----
const h2h = {}, tot = {};
for (const n of names) { h2h[n] = {}; tot[n] = { w: 0, l: 0, d: 0 }; }
let seed = SEED * 1000;
for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
  const a = names[i], b = names[j], q = Math.max(1, Math.floor(ROUNDS / 4));
  let wa = 0, wb = 0, d = 0, to = 0;
  for (const [s1, s2, pu] of [[a, b, true], [b, a, true], [a, b, false], [b, a, false]]) {
    const r = play([s1, s2], q, pu, ++seed);
    const w1 = r.wins[1] || 0, w2 = r.wins[2] || 0;
    if (s1 === a) { wa += w1; wb += w2; } else { wa += w2; wb += w1; }
    d += r.draws; to += r.timeouts;
  }
  h2h[a][b] = { w: wa, l: wb, d }; h2h[b][a] = { w: wb, l: wa, d };
  tot[a].w += wa; tot[a].l += wb; tot[a].d += d; tot[b].w += wb; tot[b].l += wa; tot[b].d += d;
  console.log(`${pad(a, 12)} ${lpad(wa, 3)} : ${pad(wb, 3)} ${pad(b, 12)} draws ${d}${to ? ` (timeouts ${to})` : ''}`);
}
const W = Math.max(8, ...names.map(n => n.length)) + 2;
console.log('\n1v1 head-to-head (row vs column: wins-losses-draws)');
console.log(pad('', W) + names.map(n => pad(n, W)).join(''));
for (const a of names) console.log(pad(a, W) + names.map(b => pad(a === b ? '—' : `${h2h[a][b].w}-${h2h[a][b].l}-${h2h[a][b].d}`, W)).join(''));

// ---- 2. free-for-all ----
// up to 9 tanks per game; with more AIs than that, every 9-AI combination plays in turn, so each AI
// gets the same number of games. Slots are rotated inside each group, half the rounds with powerups.
let ffa = null;
if (FFA > 0 && names.length >= 3) {
  let pool = names.filter(x => x !== 'chaser');
  if (pool.length < 3) pool = names.slice();
  const size = Math.min(9, pool.length), groups = [];
  const pick = (start, cur) => { if (cur.length === size) { groups.push(cur); return; } for (let i = start; i < pool.length; i++) pick(i + 1, [...cur, pool[i]]); };
  pick(0, []);
  ffa = {}; const played = {};
  for (const x of pool) { ffa[x] = 0; played[x] = 0; }
  let draws = 0, to = 0, total = 0;
  const per = Math.max(1, Math.round(FFA / (groups.length * size * 2)));
  for (const field of groups) for (let rot = 0; rot < size; rot++) for (const pu of [true, false]) {
    const slots = field.map((_, k) => field[(k + rot) % size]);
    const r = play(slots, per, pu, ++seed);
    for (const [id, w] of Object.entries(r.wins)) ffa[slots[id - 1]] += w;
    for (const x of slots) played[x] += per;
    draws += r.draws; to += r.timeouts; total += per;
  }
  console.log(`\n${size}-player free-for-all, ${total} rounds${groups.length > 1 ? ` (${groups.length} groups of ${size}, every AI plays ${played[pool[0]]})` : ''}, slots rotated, half with powerups: draws ${draws}${to ? ` (timeouts ${to})` : ''}`);
  for (const x of [...pool].sort((p, q) => ffa[q] / played[q] - ffa[p] / played[p])) console.log(`  ${pad(x, 12)} ${lpad(ffa[x], 4)} wins / ${played[x]}  ${pct(ffa[x], played[x])}`);
}

// ---- 3. summary ----
console.log('\nsummary');
console.log(pad('AI', 12) + ['1v1 W-L-D', '1v1 win%', ffa ? 'FFA wins' : '', 'kills', 'deaths', 'suicide%', 'errors', 'avg ms', 'max ms'].map(h => lpad(h, 11)).join(''));
const rank = [...names].sort((a, b) => (tot[b].w - tot[b].l) - (tot[a].w - tot[a].l) || (ffa ? (ffa[b] || 0) - (ffa[a] || 0) : 0));
for (const n of rank) {
  const s = stat[n], g = tot[n].w + tot[n].l + tot[n].d;
  console.log(pad(n, 12) + [`${tot[n].w}-${tot[n].l}-${tot[n].d}`, pct(tot[n].w, g), ffa ? (ffa[n] ?? '-') : '', s.kills, s.deaths, pct(s.suicides, s.deaths), s.errors,
    (s.ms / Math.max(1, s.calls)).toFixed(3), s.maxMs.toFixed(1)].map(v => lpad(v, 11)).join(''));
}
console.log(`\n(${((Date.now() - t0) / 1000).toFixed(0)}s wall time)`);
