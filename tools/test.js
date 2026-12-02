// Headless checks: maze generator, every AI file, multi-AI matches on both boards, and every screen renders.
//   node tools/test.js
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
Math.random = mulberry32(12345);

const fakeCtx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
global.document = { createElement: () => ({ getContext: () => fakeCtx, width: 0, height: 0 }) };
const TT = require(path.join(ROOT, 'game.js'));
global.TT = TT;
TT.ctx = fakeCtx;
const G = TT.G;

let fails = 0;
const check = (ok, msg) => { if (!ok) { fails++; console.log('FAIL', msg); } };
const warnings = [];
console.warn = (...a) => warnings.push(a.map(String).join(' '));

// ---- 1. mazes ----
function reachable(m, cols, rows) {
  const seen = new Set(['0,0']), q = [[0, 0]];
  while (q.length) {
    const [i, j] = q.shift();
    const open = [[1, 0, !m.g[i + 1][j].has('D')], [-1, 0, !m.g[i][j].has('D')], [0, 1, !m.g[i][j + 1].has('R')], [0, -1, !m.g[i][j].has('R')]];
    for (const [di, dj, ok] of open) {
      const ni = i + di, nj = j + dj, k = ni + ',' + nj;
      if (ok && ni >= 0 && nj >= 0 && ni < cols && nj < rows && !seen.has(k)) { seen.add(k); q.push([ni, nj]); }
    }
  }
  return seen.size;
}
const OPP = { U: 'D', D: 'U', L: 'R', R: 'L' }, DXY = { U: [0, -1], R: [1, 0], D: [0, 1], L: [-1, 0] };
let mazes = 0, bare = 0, walls = 0;
for (const [cols, rows] of [[9, 9], [9, 5]]) for (let n = 1; n <= 1000; n++) {
  const m = TT.genMaze(n, cols, rows);
  check(m.w === cols + 1 && m.h === rows + 1, `maze ${n} ${cols}x${rows} size`);
  check(reachable(m, cols, rows) === cols * rows, `maze ${n} ${cols}x${rows}: every cell reachable`);
  for (let x = 0; x <= cols; x++) for (let y = 0; y <= rows; y++) {
    for (const d of m.g[x][y]) {
      const [dx, dy] = DXY[d], o = m.g[x + dx] && m.g[x + dx][y + dy];
      if (!o || !o.has(OPP[d])) { check(false, `maze ${n} ${cols}x${rows}: one-sided wall at ${x},${y} ${d}`); }
    }
    walls += m.g[x][y].size;
    if (x > 0 && y > 0 && x < cols && y < rows && !m.g[x][y].size) bare++;
  }
  for (let x = 0; x < cols; x++) check(m.g[x][0].has('R') && m.g[x][rows].has('R'), `maze ${n}: closed top/bottom`);
  for (let y = 0; y < rows; y++) check(m.g[0][y].has('D') && m.g[cols][y].has('D'), `maze ${n}: closed left/right`);
  mazes++;
}
check(JSON.stringify([...TT.genMaze(7, 9, 9).g.flat()].map(s => [...s])) === JSON.stringify([...TT.genMaze(7, 9, 9).g.flat()].map(s => [...s])), 'same seed, same maze');
console.log(`mazes: ${mazes} generated, all connected and closed; ${(bare / mazes).toFixed(2)} bare inner posts per maze`);

// ---- 2. AI files ----
const fileOf = {};
for (const f of fs.readdirSync(path.join(ROOT, 'ai')).filter(f => f.endsWith('.js')).sort()) {
  const before = new Set(Object.keys(TT.CONTROLLERS));
  try { require(path.join(ROOT, 'ai', f)); } catch (e) { check(false, `${f} failed to load: ${e.message}`); continue; }
  const added = Object.keys(TT.CONTROLLERS).filter(n => !before.has(n));
  check(added.length === 1, `${f} registers exactly one AI (got ${added.join(',') || 'none'})`);
  for (const n of added) fileOf[n] = f;
}
const names = Object.keys(fileOf);
console.log(`AIs: ${names.map(n => `${n} (${fileOf[n]})`).join(', ')}`);

function play(slots, seconds, wide, powerups = true) {
  G.powerupsOn = powerups; G.wide = wide;
  TT.chooseMode(slots.length);                // fills every seat with the default AI line-up …
  for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9]) G.controllers[id] = slots[id - 1] || 'human';   // … so set the seats after it
  G.matchRounds = 0;
  G.keys = {}; G.keysPressed = {}; G.keysReleased = {};
  TT.startGame();
  const wins = {}; let rounds = 0, cur = TT.R;
  for (let f = 0; f < seconds * 60; f++) {
    TT.frame(1 / 60);
    if (f % 30 === 0) TT.render();
    if (TT.R !== cur) { rounds++; if (cur.winner) wins[cur.winner] = (wins[cur.winner] || 0) + 1; cur = TT.R; }
    else if (cur.time > 120 && !cur.ending) { TT.startRound(); cur = TT.R; rounds++; }
  }
  return { wins, rounds };
}
for (const n of names.filter(n => n !== 'chaser')) {
  warnings.length = 0;
  const r = play([n, 'chaser'], 60, false);
  check(!warnings.length, `${n}: ${warnings.length} errors, first: ${warnings[0]}`);
  console.log(`${n} vs chaser, 60 s: ${r.rounds} rounds, wins ${JSON.stringify(r.wins)}`);
}

// ---- 3. full house on both boards ----
const field = names.filter(n => n !== 'chaser').slice(0, 9);
while (field.length < 9) field.push('chaser');
for (const wide of [false, true]) {
  warnings.length = 0;
  const r = play(field, 90, wide);
  check(!warnings.length, `9-AI ${wide ? 'wide' : 'classic'}: ${warnings.length} errors, first: ${warnings[0]}`);
  check(TT.COLS === 9 && TT.ROWS === (wide ? 5 : 9), `board is ${TT.COLS}x${TT.ROWS}`);
  console.log(`9 AIs, ${wide ? 'wide 9×5' : 'classic 9×9'}, 90 s: ${r.rounds} rounds, wins ${JSON.stringify(r.wins)}`);
}

// ---- 4. every weapon fires and every screen renders ----
warnings.length = 0;
play(['chaser', 'chaser'], 1, false);
for (const w of TT.POWERUP_WEAPON) {
  const t = TT.tankById(1);
  if (!t.alive) TT.startRound();
  TT.setWeapon(TT.tankById(1), w);
  TT.fire(TT.tankById(1));
  for (let f = 0; f < 30; f++) { TT.frame(1 / 60); TT.render(); }
}
for (let k = 0; k < 3; k++) TT.spawnPowerup();
TT.render();
G.paused = true; TT.render(); G.paused = false;
G.screen = 'results'; TT.render();
for (const n of [1, 2, 4, 7]) { TT.chooseMode(n); TT.render(); }
G.screen = 'difficulty'; TT.render();
G.screen = 'menu'; TT.render();
check(!warnings.length, `weapons/screens: ${warnings[0]}`);

// ---- 5. 1 player: a human against a contest AI, driven by arrows / WASD / mouse ----
warnings.length = 0;
G.screen = 'menu'; G.wide = false;
for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9]) G.controllers[id] = 'human';
TT.chooseMode(1);
check(G.controllers[1] === 'human', '1P: seat 1 is the human');
check(G.controllers[2] !== 'chaser' && !!TT.CONTROLLERS[G.controllers[2]], `1P: seat 2 is a contest AI (${G.controllers[2]})`);
G.powerupsOn = true; G.matchRounds = 0;
function humanRound(scheme) {
  G.inputs[1] = scheme;
  TT.startGame();
  const me = TT.tankById(1), x0 = me.x, y0 = me.y, a0 = me.a;
  return { me, x0, y0, a0 };
}
for (const [scheme, keys] of [['arrows', [38, 77]], ['wasd', [87, 32]]]) {
  const { me, x0, y0 } = humanRound(scheme);
  G.keys = { [keys[0]]: true }; G.keysPressed = { [keys[0]]: true };
  for (let f = 0; f < 20; f++) { TT.frame(1 / 60); G.keys = { [keys[0]]: true }; }
  G.keys = {};
  const moved = Math.hypot(me.x - x0, me.y - y0);
  const shots = TT.R.bullets.filter(b => b.owner === 1).length;
  G.keysPressed = { [keys[1]]: true }; TT.frame(1 / 60);
  check(moved > 5 || !me.alive, `1P ${scheme}: forward key moves the tank (${moved.toFixed(1)} px)`);
  check(!me.alive || TT.R.bullets.filter(b => b.owner === 1).length > shots, `1P ${scheme}: fire key shoots`);
}
{
  const { me } = humanRound('mouse');
  const want = (me.a + 90) % 360;
  G.mouse.seen = true; G.mouse.x = me.x + Math.cos(want * Math.PI / 180) * 300; G.mouse.y = me.y + Math.sin(want * Math.PI / 180) * 300;
  for (let f = 0; f < 30; f++) TT.frame(1 / 60);
  const off = Math.abs(((Math.atan2(G.mouse.y - me.y, G.mouse.x - me.x) * 180 / Math.PI - me.a) % 360 + 540) % 360 - 180);
  check(!me.alive || off < 15, `1P mouse: tank turns toward the pointer (off by ${off.toFixed(1)}°)`);
  const shots = TT.R.bullets.filter(b => b.owner === 1).length;
  G.mouse.click = true; TT.frame(1 / 60);
  check(!me.alive || TT.R.bullets.filter(b => b.owner === 1).length > shots, '1P mouse: click shoots');
}
TT.render();
check(!warnings.length, `1P: ${warnings[0]}`);
console.log(`1 player vs ${G.controllers[2]}: arrows, WASD and mouse all drive and shoot`);

// ---- 6. 1-vs-many (versus.html): no friendly fire, teammates hidden from each other, lives and respawns ----
warnings.length = 0;
{
  const many = names.filter(n => n !== 'chaser' && n !== 'fable').slice(0, 5);
  let friendly = 0, respawns = 0, games = 0, loneWins = 0, manyWins = 0;
  G.onKill = (victim, killer) => { if (killer && killer !== victim && G.teams[killer] === G.teams[victim]) friendly++; };
  for (const n of [2, 5]) {
    G.teams = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => [i, i === 1 ? 1 : 2]));
    G.lives = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => [i, i === 1 ? 3 : 1]));
    G.teamLabel = { 1: 'lone', 2: 'many' };
    const lone = names.includes('fable') ? 'fable' : names[0];
    for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9]) G.controllers[id] = id === 1 ? lone : many[(id - 2) % many.length];
    G.mode = n + 1; G.powerupsOn = true; G.wide = false; G.matchRounds = 0;
    G.keys = {}; G.keysPressed = {}; G.keysReleased = {};
    TT.startGame();
    const o = TT.observe(TT.tankById(2));
    check(o.tanks.length === 2 && o.tanks.every(t => t.id === 1 || t.id === 2) && o.mode === 2, `1v${n}: a besieger sees only itself and the lone tank`);
    check(TT.observe(TT.tankById(1)).tanks.length === n + 1, `1v${n}: the lone tank sees everyone`);
    let cur = TT.R, lives = TT.tankById(1).lives;
    for (let f = 0; f < 150 * 60; f++) {
      TT.frame(1 / 60);
      if (f % 30 === 0) TT.render();
      if (TT.R === cur && TT.tankById(1).lives < lives) { respawns++; lives = TT.tankById(1).lives; }
      if (TT.R !== cur) {
        games++; if (cur.winner === 1) loneWins++; else if (cur.winner) manyWins++;
        check(!cur.winner || cur.winner === 1 || cur.winner === 2, `1v${n}: winner is a side`);
        cur = TT.R; lives = TT.tankById(1).lives;
      } else if (cur.time > 120 && !cur.ending) { TT.startRound(); cur = TT.R; lives = TT.tankById(1).lives; }
    }
  }
  check(!friendly, `1-vs-many: ${friendly} friendly-fire kills`);
  check(respawns > 0, '1-vs-many: the lone tank used a spare life at least once');
  check(!warnings.length, `1-vs-many: ${warnings.length} errors, first: ${warnings[0]}`);
  console.log(`1-vs-many (1v2, 1v5, 3 lives): ${games} games, lone side won ${loneWins}, besiegers ${manyWins}, ${respawns} respawns, no friendly fire`);
  G.onKill = null; G.teams = null; G.lives = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => [i, 1]));
}

// Shared browser loader must expose every shipped AI on both pages.
{
  const vm = require('vm'), loaded = [];
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'ai-loader.js'), 'utf8'), {
    document: { write: html => {
      const match = html.match(/src="([^"]+)"/);
      check(!!match, 'AI loader emits a script source');
      if (match) vm.runInNewContext(fs.readFileSync(path.join(ROOT, match[1]), 'utf8'), {
        TT: { registerAI: name => loaded.push(name) }, console,
      });
    } },
  });
  for (const page of ['index.html', 'versus.html']) {
    check(fs.readFileSync(path.join(ROOT, page), 'utf8').includes('<script src="ai-loader.js"></script>'), `${page}: shared AI loader`);
  }
  for (const name of names) check(loaded.includes(name), `browser loader includes ${name}`);
  warnings.length = 0;
  for (const lone of [true, false]) {
    G.mode = 3; G.teams = {1: 1, 2: 2, 3: 2};
    G.controllers[1] = lone ? 'fablev2' : 'chaser';
    G.controllers[2] = lone ? 'chaser' : 'fablev2';
    G.controllers[3] = 'chaser';
    TT.startGame();
    check(TT.tankById(lone ? 1 : 2).ctrl.name === 'fablev2', 'Fable v2 assigned in 1-vs-many');
    for (let f = 0; f < 600; f++) TT.frame(1 / 60);
    TT.render();
  }
  check(!warnings.length, `Fable v2 1-vs-many: ${warnings[0]}`);
  console.log('Shared loader and Fable v2 on both sides of 1-vs-many checked');
}

console.log(fails ? `\n${fails} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
process.exit(fails ? 1 : 0);
