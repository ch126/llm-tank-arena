/*
 * SPDX-License-Identifier: GPL-3.0-only
 * Original Author: ch126
 * Douyin: 20989472016
 * https://github.com/ch126/llm-tank-arena
 *
 * Additional attribution terms under GPL-3.0
 * Section 7(b): see ADDITIONAL_TERMS.md.
 */
/* LLM Tank Arena — a 2D maze tank game whose tanks are driven by AIs written by large language models.
 *
 * Everything on screen is drawn with canvas shapes, the sound effects are synthesised with WebAudio
 * and every maze is generated from a seed, so the game needs no image, sound or level files.
 *
 * Author on Douyin (抖音号): 20989472016
 *
 * Serve this folder over HTTP and open it:
 *   python3 -m http.server 8000   →   http://localhost:8000/
 */
'use strict';
const TT = (function () {

// ───────────────────────────── constants ─────────────────────────────
const W = 965, H = 644;               // menu layout size (menus are drawn in these coordinates)
// Board geometry: 72 px cells, 3 px walls. Everything below derives from TILE.
const BX = 198.4593505859375, BY = 31.57548522949219, TILE = 72;   // board position, cell size
const WALL_HALF = 1.5;                         // walls are 3 px thick
const FIRE_GAP = 0.1;   // min seconds between normal shots (ammo is unlimited)
// board bounds (death ray / RC missile): the outer wall posts ±1 px
// Two board layouts: 'classic' = a 9×9 maze; 'wide' = a 9×5 maze, laid out ~2:1 for phones in landscape. Game units
// (TILE, tank size, speeds) are identical in both — the wide view is just smaller, so fit() blows it up.
// COLS/ROWS and the screen layout below are `let`s that applyLayout() recomputes.
let COLS = 9, ROWS = 9;
let INNER, BOARD_W, BOARD_H, FRAME_K, FRAME_PAD, FRAME_PAD_Y, FRAME_W, PLAY_OX, PLAY_OY, PANEL_X, CANVAS_W, TOT_Y, VH, MENU_OX, MENU_OY, MENU_S;
let LAYOUT = null, onLayout = null;
const WIDE_PAD = 8;                                 // plain border around the wide board (the frame art is square)
function applyLayout(wide) {
  const name = wide ? 'wide' : 'classic';
  if (LAYOUT === name) return;
  LAYOUT = name;
  COLS = 9; ROWS = wide ? 5 : 9;
  // board bounds (death ray / RC missile): the outer wall posts ±1 px
  INNER = { x0: BX + TILE / 2 - 1, y0: BY + TILE / 2 - 1, x1: BX + TILE / 2 + COLS * TILE + 1, y1: BY + TILE / 2 + ROWS * TILE + 1 };
  BOARD_W = INNER.x1 - INNER.x0; BOARD_H = INNER.y1 - INNER.y0;
  if (!wide) {
    // screen layout of the play view: board on the left, SCORE panel on the right
    // margin around the board, scaled with it
    FRAME_K = BOARD_W / 515;
    FRAME_PAD = 33 * FRAME_K; FRAME_PAD_Y = 32 * FRAME_K; FRAME_W = 580 * FRAME_K;
    PLAY_OX = 20 - (INNER.x0 - FRAME_PAD); PLAY_OY = 52 - (INNER.y0 - FRAME_PAD_Y);
    PANEL_X = 20 + FRAME_W + 18;                    // SCORE panel
    CANVAS_W = PANEL_X + 327 + 20;                  // canvas width
    TOT_Y = 52 + FRAME_W + 12;                      // MATCH TOTAL row
    VH = TOT_Y + 56;                                // canvas height
  } else {
    PLAY_OX = 20 + WIDE_PAD - INNER.x0; PLAY_OY = 70 + WIDE_PAD - INNER.y0;
    PANEL_X = 20 + BOARD_W + 2 * WIDE_PAD + 16;
    CANVAS_W = PANEL_X + 327 + 20;
    TOT_Y = 70 + BOARD_H + 2 * WIDE_PAD + 8;
    VH = TOT_Y + 56;
  }
  // menus / pause / results use fixed 965×644 (results 965×700) layouts, centred and shrunk if needed
  MENU_S = Math.min(1, CANVAS_W / W, VH / H);
  MENU_OX = (CANVAS_W - W * MENU_S) / 2; MENU_OY = (VH - H * MENU_S) / 2;
  if (onLayout) onLayout();
}
applyLayout(false);
const DEG = Math.PI / 180;
const DOUYIN = '20989472016';   // the author's Douyin account, shown on the menu and setup pages

const COLORS = { 1: [0, 100, 0], 2: [100, 0, 0], 3: [0, 0, 100], 4: [100, 70, 0], 5: [60, 0, 80], 6: [0, 62, 62], 7: [55, 35, 15], 8: [45, 45, 45], 9: [70, 45, 60] };  // seat colours in percent (R, G, B)
// how a human drives: each human seat picks one of these on the setup page. Seats 1–4 can be human,
// seats 5–7 are AI-only.
const SCHEMES = {
  arrows: { label: 'Arrows + M', keys: { up: 38, left: 37, down: 40, right: 39, fire: 77 } },
  wasd:   { label: 'WASD + Space', keys: { up: 87, left: 65, down: 83, right: 68, fire: 32 } },
  mouse:  { label: 'Mouse', mouse: true },     // turn toward the pointer, drive while it is away, click = fire
  numpad: { label: 'Numpad 8/4/5/6 + 0', keys: { up: 104, left: 100, down: 101, right: 102, fire: 96 } },
  ijkl:   { label: 'IJKL + Y', keys: { up: 73, left: 74, down: 75, right: 76, fire: 89 } },
};
const NO_KEYS = { up: false, down: false, left: false, right: false, fire: false };
const SEAT_SCHEME = { 1: 'arrows', 2: 'wasd', 3: 'numpad', 4: 'ijkl' };
const humanSeat = id => !!SEAT_SCHEME[id];
const schemeChoices = id => [...new Set(['arrows', 'wasd', 'mouse', SEAT_SCHEME[id]])];
// arrows and WASD both drive the same tank unless another human in this match has picked the other one
function twinScheme(id) {
  const tw = { arrows: 'wasd', wasd: 'arrows' }[G.inputs[id]];
  if (!tw) return null;
  for (let o = 1; o <= G.mode; o++) if (o !== id && humanSeat(o) && !isAISlot(o) && G.inputs[o] === tw) return null;
  return tw;
}
// keyboard event → keyCode from the physical key, so letter keys still work while a Chinese IME is on (keyCode 229)
function eventKey(e) {
  const c = e.code || '', m = /^Key([A-Z])$/.exec(c) || /^Digit(\d)$/.exec(c), n = /^Numpad(\d)$/.exec(c);
  if (m) return m[1].charCodeAt(0);
  if (n) return 96 + +n[1];
  return { Space: 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Enter: 13, NumpadEnter: 13, Escape: 27, ShiftLeft: 16, ShiftRight: 16, BracketLeft: 219, BracketRight: 221, Minus: 189, Equal: 187 }[c] || e.keyCode;
}
const MAX_PLAYERS = 9;
const SLOTS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const perSlot = v => Object.fromEntries(SLOTS.map(i => [i, typeof v === 'function' ? v(i) : v]));
// powerup index → weapon; index 0 (Laser) is never spawned
const POWERUP_WEAPON = ['Laser', 'FragBomb', 'GatlingGun', 'HomingMissile', 'DeathRay', 'Mines', 'RCMissile', 'WallBreaker', 'Tribullet'];

// bullet speeds from impulse, size and density: v = impulse / (density·πr²), world scale 0.02
function physicsSpeed(impulse, size, density) {
  const r = size / 2 * 0.02;
  return impulse / (density * Math.PI * r * r) / 0.02;
}
const BULLETS = {
  med:   { sprite: 'bulletMed',   size: 7,   speed: physicsSpeed(0.06, 7, 1),            life: 10 },
  ai:    { sprite: 'bulletAI',    size: 4.2, speed: physicsSpeed(0.06, 4.2, 2.77777777), life: 10 },
  small: { sprite: 'bulletSmall', size: 4,   speed: physicsSpeed(0.02, 4, 1),            life: 5 },
  large: { sprite: 'bulletLarge', size: 10,  speed: physicsSpeed(0.08, 10, 1),           life: 5 },
};

// ───────────────────────────── small helpers ─────────────────────────────
const rand = (a, b) => a + Math.random() * (b - a);
const choose = (...xs) => xs[Math.floor(Math.random() * xs.length)];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist = (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1);
const angleTo = (x1, y1, x2, y2) => Math.atan2(y2 - y1, x2 - x1) / DEG;
const normDeg = a => ((a % 360) + 360) % 360;
function angleDiff(a, b) { let d = normDeg(b - a); if (d > 180) d -= 360; return d; }
function rotateToward(a, target, step) {
  const d = angleDiff(a, target);
  return Math.abs(d) <= step ? target : a + Math.sign(d) * step;
}
const postX = i => BX + TILE / 2 + TILE * i;
const postY = j => BY + TILE / 2 + TILE * j;
const cellX = i => BX + TILE * i + TILE;            // TileToPositionX(i) + 28.5
const cellY = j => BY + TILE * j + TILE;

// ───────────────────────────── maze ─────────────────────────────
// A maze is a grid of wall posts (cols+1)×(rows+1); g[x][y] = the set of wall segments leaving post
// (x,y): U R D L. Mazes are generated from a seed: a random depth-first spanning tree (every cell can
// reach every other), then a share of the remaining inner walls is knocked out so there are loops.
const DXY = { U: [0, -1], R: [1, 0], D: [0, 1], L: [-1, 0] };
const OPP = { U: 'D', D: 'U', L: 'R', R: 'L' };
function seededRandom(a) {
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function genMaze(seed, cols, rows) {
  const rnd = seededRandom(Math.imul(seed, 2654435761) ^ (cols * 977 + rows)), pick = n => Math.floor(rnd() * n);
  // top[x][y]: wall along the top of cell (x,y), y = 0..rows; left[x][y]: wall along its left side, x = 0..cols
  const top = Array.from({ length: cols }, () => new Array(rows + 1).fill(true));
  const left = Array.from({ length: cols + 1 }, () => new Array(rows).fill(true));
  const seen = new Uint8Array(cols * rows), stack = [[pick(cols), pick(rows)]];
  seen[stack[0][0] * rows + stack[0][1]] = 1;
  while (stack.length) {
    const [x, y] = stack[stack.length - 1];
    const nb = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([dx, dy]) => {
      const nx = x + dx, ny = y + dy;
      return nx >= 0 && ny >= 0 && nx < cols && ny < rows && !seen[nx * rows + ny];
    });
    if (!nb.length) { stack.pop(); continue; }
    const [dx, dy] = nb[pick(nb.length)];
    if (dx === 1) left[x + 1][y] = false; else if (dx === -1) left[x][y] = false;
    else if (dy === 1) top[x][y + 1] = false; else top[x][y] = false;
    seen[(x + dx) * rows + y + dy] = 1;
    stack.push([x + dx, y + dy]);
  }
  // knock out 3–11 % of the inner walls that are left (about as dense as hand-made mazes); a post may
  // end up bare (an open 2×2 room) only now and then
  const share = 0.03 + rnd() * 0.08, inner = [];
  for (let x = 0; x < cols; x++) for (let y = 1; y < rows; y++) if (top[x][y]) inner.push(['t', x, y]);
  for (let x = 1; x < cols; x++) for (let y = 0; y < rows; y++) if (left[x][y]) inner.push(['l', x, y]);
  const segsAt = (px, py) => (px > 0 && top[px - 1][py] ? 1 : 0) + (px < cols && top[px][py] ? 1 : 0)
    + (py > 0 && left[px][py - 1] ? 1 : 0) + (py < rows && left[px][py] ? 1 : 0);
  for (let i = inner.length - 1; i > 0; i--) { const j = pick(i + 1); [inner[i], inner[j]] = [inner[j], inner[i]]; }
  let remove = Math.round(inner.length * share);
  for (const [k, x, y] of inner) {
    if (remove <= 0) break;
    const ends = k === 't' ? [[x, y], [x + 1, y]] : [[x, y], [x, y + 1]];
    if (ends.some(([px, py]) => segsAt(px, py) === 1) && rnd() < 0.9) continue;
    if (k === 't') top[x][y] = false; else left[x][y] = false;
    remove--;
  }
  const g = Array.from({ length: cols + 1 }, () => Array.from({ length: rows + 1 }, () => new Set()));
  for (let x = 0; x < cols; x++) for (let y = 0; y <= rows; y++) if (top[x][y]) { g[x][y].add('R'); g[x + 1][y].add('L'); }
  for (let x = 0; x <= cols; x++) for (let y = 0; y < rows; y++) if (left[x][y]) { g[x][y].add('D'); g[x][y + 1].add('U'); }
  return { w: cols + 1, h: rows + 1, g };
}

function buildWalls(maze) {
  const rects = [], segs = [];
  for (let x = 0; x < maze.w; x++) for (let y = 0; y < maze.h; y++) {
    const px = postX(x), py = postY(y), d = maze.g[x][y];
    rects.push({ x0: px - WALL_HALF, y0: py - WALL_HALF, x1: px + WALL_HALF, y1: py + WALL_HALF, post: [x, y] });
    if (d.has('R') && x + 1 < maze.w) {
      const r = { x0: px - WALL_HALF, y0: py - WALL_HALF, x1: px + TILE + WALL_HALF, y1: py + WALL_HALF, seg: [x, y, 'R'] };
      rects.push(r); segs.push(r);
    }
    if (d.has('D') && y + 1 < maze.h) {
      const r = { x0: px - WALL_HALF, y0: py - WALL_HALF, x1: px + WALL_HALF, y1: py + TILE + WALL_HALF, seg: [x, y, 'D'] };
      rects.push(r); segs.push(r);
    }
  }
  // every post is a tile (tile 0 = a lone 3×3 dot), so every post is solid and drawn
  return { rects, segs };
}

// ───────────────────────────── geometry ─────────────────────────────
// Tank collision poly (Default frame) in px relative to hotspot: x -12.4..11.5, y -9.84..9.52
const TANK_BOX = { cx: -0.45, cy: -0.16, hw: 11.95, hh: 9.68 };
const TURRET_BOX = { cx: 15, cy: 0, hw: 3, hh: 3.5 };    // turretp1 pinned 15px ahead of the tank

function obbOf(x, y, angDeg, box) {
  const c = Math.cos(angDeg * DEG), s = Math.sin(angDeg * DEG);
  return { x: x + box.cx * c - box.cy * s, y: y + box.cx * s + box.cy * c, c, s, hw: box.hw, hh: box.hh };
}
function obbCorners(o) {
  const pts = [];
  for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const lx = sx * o.hw, ly = sy * o.hh;
    pts.push([o.x + lx * o.c - ly * o.s, o.y + lx * o.s + ly * o.c]);
  }
  return pts;
}
// SAT OBB vs AABB → minimum translation {nx, ny, depth} pushing the OBB out, or null
function obbVsRect(o, r) {
  const axes = [[1, 0], [0, 1], [o.c, o.s], [-o.s, o.c]];
  const pts = obbCorners(o);
  const rp = [[r.x0, r.y0], [r.x1, r.y0], [r.x1, r.y1], [r.x0, r.y1]];
  let best = null;
  for (const [ax, ay] of axes) {
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const [px, py] of pts) { const v = px * ax + py * ay; a0 = Math.min(a0, v); a1 = Math.max(a1, v); }
    for (const [px, py] of rp) { const v = px * ax + py * ay; b0 = Math.min(b0, v); b1 = Math.max(b1, v); }
    const o1 = b1 - a0, o2 = a1 - b0;
    if (o1 <= 0 || o2 <= 0) return null;
    const depth = Math.min(o1, o2), sign = o1 < o2 ? 1 : -1;
    if (!best || depth < best.depth) best = { nx: ax * sign, ny: ay * sign, depth };
  }
  return best;
}
function circleVsOBB(cx, cy, r, o) {
  const dx = cx - o.x, dy = cy - o.y;
  const lx = dx * o.c + dy * o.s, ly = -dx * o.s + dy * o.c;
  const qx = clamp(lx, -o.hw, o.hw), qy = clamp(ly, -o.hh, o.hh);
  return (lx - qx) ** 2 + (ly - qy) ** 2 <= r * r;
}
function circleVsRect(cx, cy, r, R) {
  const qx = clamp(cx, R.x0, R.x1), qy = clamp(cy, R.y0, R.y1);
  const dx = cx - qx, dy = cy - qy, d2 = dx * dx + dy * dy;
  if (d2 > r * r) return null;
  if (d2 > 1e-9) { const d = Math.sqrt(d2); return { nx: dx / d, ny: dy / d, depth: r - d }; }
  // centre inside the rect: push out along the shallowest side
  const opts = [[cx - R.x0, -1, 0], [R.x1 - cx, 1, 0], [cy - R.y0, 0, -1], [R.y1 - cy, 0, 1]].sort((a, b) => a[0] - b[0]);
  return { nx: opts[0][1], ny: opts[0][2], depth: r + opts[0][0] };
}
// SAT OBB vs OBB → {nx, ny, depth} pushing a away from b, or null
function obbMTV(a, b) {
  let best = null;
  for (const [ax, ay] of [[a.c, a.s], [-a.s, a.c], [b.c, b.s], [-b.s, b.c]]) {
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const [px, py] of obbCorners(a)) { const v = px * ax + py * ay; a0 = Math.min(a0, v); a1 = Math.max(a1, v); }
    for (const [px, py] of obbCorners(b)) { const v = px * ax + py * ay; b0 = Math.min(b0, v); b1 = Math.max(b1, v); }
    const o1 = b1 - a0, o2 = a1 - b0;
    if (o1 <= 0 || o2 <= 0) return null;
    const depth = Math.min(o1, o2), sign = o1 < o2 ? 1 : -1;   // a sits on the + side when o1 < o2
    if (!best || depth < best.depth) best = { nx: ax * sign, ny: ay * sign, depth };
  }
  return best;
}
function obbVsOBB(a, b) {
  for (const [ax, ay] of [[a.c, a.s], [-a.s, a.c], [b.c, b.s], [-b.s, b.c]]) {
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const [px, py] of obbCorners(a)) { const v = px * ax + py * ay; a0 = Math.min(a0, v); a1 = Math.max(a1, v); }
    for (const [px, py] of obbCorners(b)) { const v = px * ax + py * ay; b0 = Math.min(b0, v); b1 = Math.max(b1, v); }
    if (a1 <= b0 || b1 <= a0) return false;
  }
  return true;
}
// ray vs AABB (slab) → {t, nx, ny} or null
function rayRect(ox, oy, dx, dy, r, maxT) {
  let t0 = 0, t1 = maxT, nx = 0, ny = 0;
  for (const [o, d, lo, hi, ax] of [[ox, dx, r.x0, r.x1, 0], [oy, dy, r.y0, r.y1, 1]]) {
    if (Math.abs(d) < 1e-12) { if (o < lo || o > hi) return null; continue; }
    let ta = (lo - o) / d, tb = (hi - o) / d, n = -1;
    if (ta > tb) { [ta, tb] = [tb, ta]; n = 1; }
    if (ta > t0) { t0 = ta; nx = ax === 0 ? n : 0; ny = ax === 1 ? n : 0; }
    t1 = Math.min(t1, tb);
    if (t0 > t1) return null;
  }
  return t0 > 1e-6 ? { t: t0, nx, ny } : null;
}

// ───────────────────────────── state ─────────────────────────────
let ctx = null;

const G = {
  screen: 'loading',     // loading | menu | controls | play | results
  mode: 2, menuSel: -1,
  inputs: { ...SEAT_SCHEME },   // per human seat: a SCHEMES key
  mouse: { x: 0, y: 0, down: false, click: false, seen: false },   // pointer in board coordinates
  scores: perSlot(0),
  stats: { kills: perSlot(0), deaths: perSlot(0) },
  ready: {},
  matchRounds: 20, roundNo: 0, history: [],
  powerupsOn: true,
  wide: false,           // optional wide 9×5 board for phones (controls page "Map", &map=wide)
  showDecisions: true,   // AI DECISIONS panel + planned paths on the board (V toggles)
  controllers: perSlot('human'),   // per slot: 'human' or a registered AI name
  colors: perSlot(i => [...COLORS[i]]),   // arena UI: game N/M and the round log
  keys: {}, keysPressed: {}, keysReleased: {}, names: perSlot(i => `Player ${i}`),
  paused: false, time: 0,
  // 1-vs-many (versus.html): teams[id] = side number, or null for every-tank-for-itself; lives[id] = lives per game;
  // teamLabel[side] = name in the round log; onMenu = the page's own setup screen instead of the menu
  teams: null, lives: perSlot(1), teamLabel: {}, onMenu: null,
};
// two different tanks on the same side (never true in a normal free-for-all)
const ally = (a, b) => !!G.teams && a !== b && a > 0 && b > 0 && G.teams[a] != null && G.teams[a] === G.teams[b];
let R = null;            // current round

// ───────────────────────────── timers ─────────────────────────────
function later(sec, fn) { R.timers.push({ t: R.time + sec, fn }); }
function runTimers() {
  const due = R.timers.filter(t => t.t <= R.time);
  R.timers = R.timers.filter(t => t.t > R.time);
  for (const t of due) t.fn();
}

// ───────────────────────────── round setup ─────────────────────────────
function pickMaze() {
  // maze number 1–1000 = the generator seed (same number, same maze, for each board size)
  const n = pickMaze.forced != null ? pickMaze.forced : Math.round(rand(1, 1000));
  return { n, maze: genMaze(n, COLS, ROWS) };
}

function newTank(id) {
  return {
    id, x: cellX(Math.floor(Math.random() * COLS)), y: cellY(Math.floor(Math.random() * ROWS)),
    a: Math.floor(rand(0, 359)), m: 0, s: 0,
    alive: true, anim: 'Default', frame: 0, playing: false, animSpeed: 5, animT: 0,
    hudFrame: 0, fired: 0, reloadPending: false, rcm: false, color: G.colors[id],
    gatT: 0, lives: G.lives[id] || 1, respawning: false, shieldT: 0,
  };
}

function startRound() {
  const { n, maze } = pickMaze();
  R = {
    time: 0, timers: [], mazeN: n, maze, walls: buildWalls(maze),
    tanks: [], bullets: [], missiles: [], mines: [], powerups: [], frags: [], debris: [], rays: [],
    lasers: [], wbLines: {}, shake: 0, shakeT: 0, ending: false, frozen: false,
    drawActive: false, rayTarget: 2, rayTargetPos: [0, 0], powerupT: 0,
    ai: null, pathGrids: {}, kills: perSlot(0), winner: null,
  };
  G.roundNo++;
  const n2 = Math.max(G.mode, 2);
  for (let i = 1; i <= n2; i++) R.tanks.push(newTank(i));
  spreadSpawns(R.tanks, maze);
  for (const t of R.tanks) t.m = t.a;
  attachControllers();
}

// Spread the spawn cells: every tank after the first goes to a random cell that is as far as possible
// from the tanks already placed — measured both along the maze path and in a straight line
// (2 × cell distance, so a wall between neighbouring cells doesn't count as "far") — capped at
// SPAWN_STEPS so spawns stay varied.
const SPAWN_STEPS = 6;
function mazeSteps(maze, from) {
  const g = maze.g, d = new Array(COLS * ROWS).fill(Infinity), q = [from];
  d[from] = 0;
  for (let h = 0; h < q.length; h++) {
    const k = q[h], i = Math.floor(k / ROWS), j = k % ROWS;
    const open = [[1, 0, !g[i + 1][j].has('D')], [-1, 0, !g[i][j].has('D')], [0, 1, !g[i][j + 1].has('R')], [0, -1, !g[i][j].has('R')]];
    for (const [di, dj, ok] of open) {
      const ni = i + di, nj = j + dj, nk = ni * ROWS + nj;
      if (ok && ni >= 0 && nj >= 0 && ni < COLS && nj < ROWS && d[nk] === Infinity) { d[nk] = d[k] + 1; q.push(nk); }
    }
  }
  return d;
}
function spreadSpawns(tanks, maze) {
  const placed = [];
  for (const t of tanks) {
    let k;
    if (!placed.length) k = Math.floor(Math.random() * COLS * ROWS);
    else {
      const dists = placed.map(p => mazeSteps(maze, p));
      const straight = (a, b) => 2 * Math.hypot(Math.floor(a / ROWS) - Math.floor(b / ROWS), a % ROWS - b % ROWS);
      const near = Array.from({ length: COLS * ROWS }, (_, c) => (placed.includes(c) ? -1
        : Math.min(...placed.map((p, i) => Math.min(dists[i][c], straight(p, c))))));
      const best = Math.max(...near.map(v => (v === Infinity ? 99 : v)));
      const need = Math.min(SPAWN_STEPS, best);
      const ok = near.map((v, c) => [v, c]).filter(([v]) => v >= need).map(([, c]) => c);
      k = ok[Math.floor(Math.random() * ok.length)];
    }
    placed.push(k);
    t.x = cellX(Math.floor(k / ROWS)); t.y = cellY(k % ROWS);
  }
}
const tankById = id => R.tanks[id - 1];
const aliveTanks = () => R.tanks.filter(t => t.alive);

// ───────────────────────────── animation ─────────────────────────────
// per weapon: one entry per animation frame = muzzle offset [ahead, sideways] in px from the tank centre
// (the barrel recoils while the Default shot animation plays)
const TANK_ANIMS = {
  Default: [[18.304761737585068, 0.0], [14.171428527434667, 0.0], [15.647619329180037, 0.0], [18.304761737585068, 0.0]],
  Mines: [[0.0, 0.0]],
  DeathRay: [[18.5999998152256, 0.31746089458465576], [18.5999998152256, 0.31746089458465576], [18.5999998152256, 0.31746089458465576], [18.5999998152256, 0.31746089458465576]],
  FragBomb: [[18.89523843839055, 0.0], [19.190476753598166, 0.0], [19.190476753598166, 0.0], [19.19047647203718, 0.0], [18.89523843839055, 0.0]],
  GatlingGun: [[16.82857144616899, 0.0], [16.82857144616899, 0.0], [16.82857144616899, 0.0]],
  HomingMissile: [[19.19047607609204, 0.0], [22.142855770247323, 0.0]],
  Laser: [[22.14285728363764, -0.15873074531555176]],
  RCMissile: [[22.73333378207116, 0.0], [22.438094402211053, 0.0]],
  WallBreaker: [[18.304761737585068, 0.0]],
  Tribullet: [[18.304761737585068, 0.0], [14.171428527434667, 0.0], [15.647619329180037, 0.0], [18.304761737585068, 0.0]],
};
function tankAnim(t) { return TANK_ANIMS[t.anim] || TANK_ANIMS.Default; }
function setWeapon(t, anim) {
  t.anim = anim; t.frame = 0; t.playing = false;
  if (anim === 'Default') t.hudFrame = 0;
}
function startAnim(t, speed) { t.animSpeed = speed; t.frame = 0; t.playing = true; t.animT = 0; }
function stepAnim(t, dt) {
  if (!t.playing) return;
  const an = tankAnim(t);
  t.animT += dt * t.animSpeed;
  while (t.animT >= 1) {
    t.animT -= 1;
    if (t.frame < an.length - 1) t.frame++;
    else { t.playing = false; break; }
  }
}
// muzzle point in world coords
function tankPoint(t) {
  const an = tankAnim(t), [lx, ly] = an[Math.min(t.frame, an.length - 1)];
  const c = Math.cos(t.a * DEG), s = Math.sin(t.a * DEG);
  return [t.x + lx * c - ly * s, t.y + lx * s + ly * c];
}
const tankOBB = t => obbOf(t.x, t.y, t.a, TANK_BOX);
const turretInWall = t => { const o = obbOf(t.x, t.y, t.a, TURRET_BOX); return R.walls.rects.some(r => obbVsRect(o, r)); };

// ───────────────────────────── kills ─────────────────────────────
// kill feed (added): "A ➜ B (2 bounces)", suicides, weapon kills — shown top-right of the board
let killBounces = 0;
const CAUSE_ZH = { frag: '破片', homing: '追踪导弹', rc: '遥控导弹', ray: '死亡射线', turret: '炮口顶墙' };
function feedKill(t, ownerId, cause) {
  if (!R.feed) R.feed = [];
  const bullet = cause.startsWith('bullet');
  const how = bullet ? (killBounces ? `反弹 ${killBounces} 次` : '直射') : (CAUSE_ZH[cause] || cause);
  const e = { t: R.time, victim: t.id, killer: ownerId && ownerId !== t.id ? ownerId : 0, how, self: ownerId === t.id };
  if (e.self) e.how = cause === 'turret' ? '开火时炮口在墙里' : bullet ? `被自己的子弹打死${killBounces ? `（反弹 ${killBounces} 次）` : ''}` : `被自己的${how}炸死`;
  R.feed.push(e);
  G.feedLog = (G.feedLog || []).concat(e).slice(-40);
}
function killTank(t, ownerId, cause) {
  if (!t.alive || ally(ownerId, t.id) || R.time < t.shieldT) return;   // no friendly fire; a fresh respawn is shielded
  feedKill(t, ownerId, cause);
  if (G.onKill) G.onKill(t.id, ownerId, cause);
  t.alive = false; t.s = 0;
  G.stats.deaths[t.id]++;
  if (ownerId && ownerId !== t.id) { G.stats.kills[ownerId]++; R.kills[ownerId]++; }   // suicides only count as deaths
  explode(t.x, t.y, t.color);
  if (t.rcm) { for (const m of R.missiles) if (m.kind === 'rc' && m.owner === t.id) m.dead = true; t.rcm = false; }
  if (t.lives > 1) { t.lives--; t.respawning = true; later(1.5, () => respawnTank(t)); }
}
// back in the game after losing a life: the cell farthest (along the maze) from every enemy, 2 s shield
function respawnTank(t) {
  t.respawning = false;
  if (R.ending) return;
  const cellOf = o => Math.round((o.x - BX) / TILE - 1) * ROWS + Math.round((o.y - BY) / TILE - 1);
  const foes = R.tanks.filter(o => o.alive && o !== t && !ally(o.id, t.id)).map(o => mazeSteps(R.maze, cellOf(o)));
  const far = c => (foes.length ? Math.min(...foes.map(d => d[c])) : 0);
  let best = [], bd = -1;
  for (let c = 0; c < COLS * ROWS; c++) { const v = far(c); if (v > bd) { bd = v; best = [c]; } else if (v === bd) best.push(c); }
  const k = best[Math.floor(Math.random() * best.length)];
  Object.assign(t, { x: cellX(Math.floor(k / ROWS)), y: cellY(k % ROWS), a: Math.floor(rand(0, 359)), s: 0, alive: true,
    rcm: false, fired: 0, reloadPending: false, gatT: 0, shieldT: R.time + 2 });
  t.m = t.a;
  setWeapon(t, 'Default');
}
function explode(x, y, color) {
  // screen shake, explosion sound, a flash ring and flying pieces
  play('boom');
  R.shake = 4; R.shakeT = 0.4;
  R.debris.push({ ring: true, x, y, life: 0.35, t: 0, color, vx: 0, vy: 0 });
  for (let i = 0; i < 22; i++) {
    const a = rand(0, 360), sp = rand(40, 160);
    R.debris.push({ sq: Math.random() < 0.5, x, y,
      vx: Math.cos(a * DEG) * sp, vy: Math.sin(a * DEG) * sp, life: rand(0.4, 0.9), t: 0, size: rand(8, 20), color });
  }
}

// ───────────────────────────── firing ─────────────────────────────
function spawnBullet(kind, x, y, angDeg, owner) {
  const b = BULLETS[kind];
  const bl = { kind, x, y, r: b.size / 2, vx: Math.cos(angDeg * DEG) * b.speed, vy: Math.sin(angDeg * DEG) * b.speed,
    owner, born: R.time, life: b.life };
  R.bullets.push(bl);
  return bl;
}

function fire(t) {
  if (!t.alive || R.frozen) return;
  const [fx, fy] = tankPoint(t);
  switch (t.anim) {
    case 'Default': {
      // unlimited ammo.
      // One shot per 0.1 s at most, so a bot pressing fire every other frame can't spray 30 shots/s.
      if (R.time - (t.lastShotT ?? -1) < FIRE_GAP) return;
      t.lastShotT = R.time;
      const bl = spawnBullet('med', fx, fy, t.a, t.id);
      startAnim(t, 50);
      play('shot');
      if (turretInWall(t)) { killTank(t, t.id, 'turret'); bl.dead = true; }   // firing into a wall kills you
      break;
    }
    case 'FragBomb': {
      if (t.fired === 1) {
        const big = R.bullets.find(b => b.kind === 'large' && b.owner === t.id && !b.dead);
        if (big) detonate(big);
        later(1, () => { if (t.anim === 'FragBomb') setWeapon(t, 'Default'); });
      } else if (t.fired === 0) {
        const bl = spawnBullet('large', fx, fy, t.a, t.id);
        t.fired = 1;
        startAnim(t, 50);
        play('heavy');
        if (turretInWall(t)) { killTank(t, t.id, 'turret'); bl.dead = true; }
      }
      break;
    }
    case 'DeathRay': {
      if (t.fired === 0) {
        startAnim(t, 5);
        later(1.5, () => { if (t.alive && !R.frozen) launchRay(t); });
        t.fired = 1;
      } else {
        later(1.5, () => { if (t.anim === 'DeathRay') setWeapon(t, 'Default'); });
      }
      break;
    }
    case 'HomingMissile': case 'RCMissile': {
      if (t.frame !== 0) return;
      const kind = t.anim === 'HomingMissile' ? 'homing' : 'rc';
      const m = { kind, x: fx, y: fy, a: t.a, speed: kind === 'homing' ? 120 : 150, owner: t.id, born: R.time,
        life: 15, homing: false, target: 0, path: null, pathT: 0, smokeT: 0 };
      R.missiles.push(m);
      t.frame = 1; t.playing = false;
      if (kind === 'homing') {
        play('homing');
        later(2, () => { m.homing = true; });
        later(3, () => { if (t.anim === 'HomingMissile') setWeapon(t, 'Default'); });
      } else {
        play('rc');
        t.rcm = true;
      }
      if (turretInWall(t)) { killTank(t, t.id, 'turret'); m.dead = true; }
      break;
    }
    case 'GatlingGun': {
      const bl = spawnBullet('small', fx, fy, t.a + rand(-10, 10), t.id);
      if (turretInWall(t)) { killTank(t, t.id, 'turret'); bl.dead = true; break; }
      startAnim(t, 100);
      if (!t.gatlingEnding) {
        t.gatlingEnding = true;
        later(3, () => { t.gatlingEnding = false; if (t.anim === 'GatlingGun') setWeapon(t, 'Default'); });
      }
      break;
    }
    case 'Mines': {
      setWeapon(t, 'Default');
      const mine = { x: fx, y: fy, owner: t.id, armed: false, frame: 0, fuse: -1, alpha: 1 };
      R.mines.push(mine);
      later(2, () => { mine.armed = true; mine.frame = 1; });
      break;
    }
    case 'WallBreaker': {
      setWeapon(t, 'Default');
      wallBreak(t);
      break;
    }
    case 'Tribullet': {
      if (t.fired > 4) return;
      play('shot');
      if (turretInWall(t)) { killTank(t, t.id, 'turret'); break; }
      t.fired++;
      for (const off of [-10, 0, 10]) spawnBullet('med', fx, fy, t.a + off, t.id);
      startAnim(t, 50);
      later(15, () => { if (t.anim === 'Tribullet') setWeapon(t, 'Default'); });
      break;
    }
    default: break;   // Laser: aim line only, no shot
  }
}

// FragBomb explosion: Repeat(choose(25..30)) fragparticle, Bullet speed 200, accel random(-70,-50)
function detonate(b) {
  b.dead = true;
  play('boom');
  R.shake = 4; R.shakeT = 0.4;
  burst(b.x, b.y, Math.floor(rand(25, 31)), G.teams ? b.owner : 0, 0);   // 1-vs-many: frags spare the bomber's side
  const t = tankById(b.owner);
  if (t && t.anim === 'FragBomb') setWeapon(t, 'Default');
}
function burst(x, y, n, owner, jitter) {
  for (let i = 0; i < n; i++) {
    R.frags.push({ x: x + rand(-jitter, jitter), y: y + rand(-jitter, jitter), a: rand(0, 360), speed: 200,
      acc: rand(-70, -50), owner, alpha: 1, fading: false, kill: true });
  }
}

// ───────────────────────────── death ray ─────────────────────────────
function pickRayTarget(t) {
  // nearest living enemy; ties keep the previous target
  let best = null, bd = Infinity;
  for (const o of R.tanks) {
    if (o === t || !o.alive || ally(t.id, o.id)) continue;
    const d = Math.round(dist(t.x, t.y, o.x, o.y));
    if (d < bd) { bd = d; best = o; }
  }
  if (best) R.rayTarget = best.id;
}
function launchRay(t) {
  pickRayTarget(t);
  const [sx, sy] = tankPoint(t);
  R.rays = [];
  R.drawActive = true;
  play('ray');
  R.rayCursor = { x: sx, y: sy, a: t.a, owner: t.id };
}
function stepRay() {
  if (!R.drawActive || !R.rayCursor) return;
  const c = R.rayCursor, tg = tankById(R.rayTarget);
  // each segment is 50px, turned up to 6° toward the target's current position
  if (tg) c.a = rotateToward(c.a, angleTo(c.x, c.y, tg.x, tg.y), 6);
  const nx = c.x + Math.cos(c.a * DEG) * 50, ny = c.y + Math.sin(c.a * DEG) * 50;
  R.rays.push({ x: c.x, y: c.y, a: c.a, w: 50, frame: Math.round(Math.random()), owner: c.owner });
  c.x = nx; c.y = ny;
  if (nx < INNER.x0 || nx > INNER.x1 || ny < INNER.y0 || ny > INNER.y1) { R.drawActive = false; R.rayCursor = null; }
}

// ───────────────────────────── wall breaker ─────────────────────────────
function wallProbe(t) {
  // hitcheck probe along the barrel → first wall segment hit
  const dx = Math.cos(t.a * DEG), dy = Math.sin(t.a * DEG);
  let best = null;
  for (const r of R.walls.segs) {
    const h = rayRect(t.x, t.y, dx, dy, r, 1200);
    if (h && (!best || h.t < best.t)) best = { t: h.t, r };
  }
  return best && best.r;
}
function segRemovable(seg) {
  const [x, y, d] = seg;
  if (d === 'R') return y > 0 && y < ROWS;      // horizontal segments on the top/bottom border stay
  return x > 0 && x < COLS;                  // vertical segments on the left/right border stay
}
function wallBreak(t) {
  const r = wallProbe(t);
  if (!r || !segRemovable(r.seg)) { setWeapon(t, 'WallBreaker'); return; }   // Else branch keeps the weapon
  later(0.5, () => {
    const [x, y, d] = r.seg, [dx, dy] = DXY[d];
    R.maze.g[x][y].delete(d);
    if (R.maze.g[x + dx] && R.maze.g[x + dx][y + dy]) R.maze.g[x + dx][y + dy].delete(OPP[d]);
    R.walls = buildWalls(R.maze);
    R.pathGrids = {};
  });
}

// ───────────────────────────── pathfinding (grid BFS) ─────────────────────────────
const PCELL = 15, PN = Math.ceil(10 * TILE / PCELL);
function pathGrid(border) {
  if (R.pathGrids[border]) return R.pathGrids[border];
  const g = new Uint8Array(PN * PN);
  for (let j = 0; j < PN; j++) for (let i = 0; i < PN; i++) {
    const c = { x0: BX + i * PCELL - border, y0: BY + j * PCELL - border, x1: BX + (i + 1) * PCELL + border, y1: BY + (j + 1) * PCELL + border };
    for (const r of R.walls.rects) {
      if (r.x1 > c.x0 && r.x0 < c.x1 && r.y1 > c.y0 && r.y0 < c.y1) { g[j * PN + i] = 1; break; }
    }
  }
  R.pathGrids[border] = g;
  return g;
}
function findPath(x0, y0, x1, y1, border, diagonals) {
  const g = pathGrid(border);
  const ci = x => clamp(Math.floor((x - BX) / PCELL), 0, PN - 1), cj = y => clamp(Math.floor((y - BY) / PCELL), 0, PN - 1);
  // start/end inside an inflated obstacle: use the nearest free cell 
  const nearestFree = c => {
    if (!g[c]) return c;
    let bestC = c, bd = Infinity;
    const cx = c % PN, cy = (c / PN) | 0;
    for (let j = Math.max(0, cy - 4); j <= Math.min(PN - 1, cy + 4); j++) for (let i = Math.max(0, cx - 4); i <= Math.min(PN - 1, cx + 4); i++) {
      const d = (i - cx) ** 2 + (j - cy) ** 2;
      if (!g[j * PN + i] && d < bd) { bd = d; bestC = j * PN + i; }
    }
    return bestC;
  };
  const s = nearestFree(cj(y0) * PN + ci(x0)), e = nearestFree(cj(y1) * PN + ci(x1));
  const prev = new Int32Array(PN * PN).fill(-1), q = [s];
  prev[s] = s;
  const nb = diagonals ? [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] : [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (let qi = 0; qi < q.length; qi++) {
    const u = q[qi];
    if (u === e) break;
    const ux = u % PN, uy = (u / PN) | 0;
    for (const [dx, dy] of nb) {
      const vx = ux + dx, vy = uy + dy;
      if (vx < 0 || vy < 0 || vx >= PN || vy >= PN) continue;
      const v = vy * PN + vx;
      if (prev[v] !== -1 || g[v]) continue;
      if (dx && dy && (g[uy * PN + vx] || g[vy * PN + ux])) continue;
      prev[v] = u; q.push(v);
    }
  }
  if (prev[e] === -1) return null;
  const path = [];
  for (let v = e; v !== s; v = prev[v]) path.push([BX + (v % PN + 0.5) * PCELL, BY + (((v / PN) | 0) + 0.5) * PCELL]);
  path.reverse();
  path.push([x1, y1]);
  return path;
}
// follow a path: rotate toward the next node at rotSpeed °/s, move forward at speed
function followPath(obj, path, speed, rotSpeed, dt, angleKey = 'a') {
  if (!path || !path.length) return true;
  const [nx, ny] = path[0];
  const want = angleTo(obj.x, obj.y, nx, ny);
  obj[angleKey] = rotateToward(obj[angleKey], want, rotSpeed * dt);
  // slow down for sharp corners so the turn can be made
  const off = Math.abs(angleDiff(obj[angleKey], want));
  const d = dist(obj.x, obj.y, nx, ny), step = speed * dt * (off >= 90 ? 0 : Math.cos(off * DEG));
  if (d <= Math.max(step, 3)) { obj.x = nx; obj.y = ny; path.shift(); return !path.length; }
  obj.x += Math.cos(obj[angleKey] * DEG) * step;
  obj.y += Math.sin(obj[angleKey] * DEG) * step;
  return false;
}

// ───────────────────────────── tank movement  ─────────────────────────────
function overlapsWalls(t) {
  const o = tankOBB(t);
  for (const r of R.walls.rects) { const m = obbVsRect(o, r); if (m) return m; }
  return null;
}
function pushOut(t) {
  for (let k = 0; k < 6; k++) {
    const m = overlapsWalls(t);
    if (!m) return;
    t.x += m.nx * (m.depth + 0.05); t.y += m.ny * (m.depth + 0.05);
  }
}
function carTick(t, up, down, dt) {
  // Car props: max 125, acc 200, dec 200, steer 0, drift recover 200°/s, friction 0.9, set angle
  if (t.a !== t.lastA) { t.m = t.a; t.lastA = t.a; }
  pushOut(t);
  if (up && !down) t.s = Math.min(125, t.s + 200 * dt);
  if (down && !up) t.s = Math.max(-125, t.s - 200 * dt);
  // drift recover toward the facing angle
  const diff = Math.abs(angleDiff(t.m, t.a));
  let rec = 200 * dt;
  if (diff > 90) rec += diff - 90;
  t.m = diff <= rec ? t.a : rotateToward(t.m, t.a, rec);
  if (t.s !== 0) {
    const lx = t.x, ly = t.y;
    t.x += Math.cos(t.m * DEG) * t.s * dt; t.y += Math.sin(t.m * DEG) * t.s * dt;
    const hit = overlapsWalls(t);
    if (hit) {
      // bounce: reflect the movement vector about the wall normal, keep |s|, lose 90% speed
      const vx = Math.cos(t.m * DEG) * Math.sign(t.s), vy = Math.sin(t.m * DEG) * Math.sign(t.s);
      const d = vx * hit.nx + vy * hit.ny;
      t.x = lx; t.y = ly;
      t.m = Math.atan2(vy - 2 * d * hit.ny, vx - 2 * d * hit.nx) / DEG;
      t.s = Math.abs(t.s);
      t.x += Math.cos(t.m * DEG) * t.s * dt; t.y += Math.sin(t.m * DEG) * t.s * dt;
      t.s *= 0.1;
      pushOut(t);
    }
  }
  t.x = clamp(t.x, INNER.x0, INNER.x1); t.y = clamp(t.y, INNER.y0, INNER.y1);
}

// Tank-vs-tank collision: overlapping tanks are pushed apart, half each.
function separateTanks() {
  const live = R.tanks.filter(t => t.alive);
  for (let iter = 0; iter < 3; iter++) {
    let moved = false;
    for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
      if (ally(live[i].id, live[j].id)) continue;   // teammates drive through each other
      const a = live[i], b = live[j], m = obbMTV(tankOBB(a), tankOBB(b));
      if (!m) continue;
      const push = (m.depth + 0.05) / 2;
      a.x += m.nx * push; a.y += m.ny * push;
      b.x -= m.nx * push; b.y -= m.ny * push;
      pushOut(a); pushOut(b);
      moved = true;
    }
    if (!moved) break;
  }
}

// mouse driving, turned into the same five virtual keys a keyboard or an AI presses: turn toward the
// pointer, drive forward while it is more than ~1/2 cell away and roughly ahead, click (or hold, for the
// Gatling) to fire. While an RC missile is out, the pointer steers the missile instead.
function mouseKeys(t) {
  const m = G.mouse, k = { ...NO_KEYS };
  k.fire = m.down || m.click;
  m.click = false;
  if (!m.seen) return k;
  const rc = t.rcm && R.missiles.find(x => x.kind === 'rc' && x.owner === t.id && !x.dead);
  const from = rc || t, d = angleDiff(rc ? rc.a : t.a, angleTo(from.x, from.y, m.x, m.y));
  if (d > 4) k.right = true; else if (d < -4) k.left = true;
  if (!rc && dist(t.x, t.y, m.x, m.y) > 36 && Math.abs(d) < 50) k.up = true;
  return k;
}
// input for one tank: keyboard or mouse for humans, the registered AI controller otherwise
function tankInput(t) {
  if (!t.ctrl) {
    const sc = humanSeat(t.id) && SCHEMES[G.inputs[t.id]];
    if (!sc) return { held: () => false, pressed: () => false, released: () => false };   // AI-only seats 5–7
    if (sc.mouse) {
      const prev = t.mousePrev || NO_KEYS, cur = (t.mousePrev = mouseKeys(t));
      return { held: a => !!cur[a], pressed: a => !!cur[a] && !prev[a], released: a => !cur[a] && !!prev[a] };
    }
    const tw = twinScheme(t.id), ks = tw ? [sc.keys, SCHEMES[tw].keys] : [sc.keys];
    const any = m => a => ks.some(k => !!m[k[a]]);
    return { held: any(G.keys), pressed: any(G.keysPressed), released: a => any(G.keysReleased)(a) && !any(G.keys)(a) };
  }
  const cur = t.ctrl.cur, prev = t.ctrl.prev;
  return { held: a => !!cur[a], pressed: a => !!cur[a] && !prev[a], released: a => !cur[a] && !!prev[a] };
}
function controlTank(t, dt) {
  const inp = tankInput(t), key = a => inp.held(a), k = { up: 'up', down: 'down', left: 'left', right: 'right', fire: 'fire' };
  if (t.rcm) {
    t.s = 0;
    const m = R.missiles.find(x => x.kind === 'rc' && x.owner === t.id && !x.dead);
    if (m) {
      if (key(k.right)) m.a += 240 * dt;
      if (key(k.left)) m.a -= 240 * dt;
    }
    carTick(t, false, false, dt);
    return;
  }
  const up = key(k.up), down = key(k.down);
  if (inp.pressed('up')) t.s = 125;
  if (inp.pressed('down')) t.s = -125;
  if (inp.released('up') || inp.released('down')) t.s = 0;
  if (key(k.right)) t.a += 240 * dt;
  if (key(k.left)) t.a -= 240 * dt;
  carTick(t, up, down, dt);
  // fire: on press, except the Gatling which fires every 0.1s while held
  if (t.anim === 'GatlingGun') {
    if (key(k.fire)) { t.gatT -= dt; if (t.gatT <= 0) { t.gatT += 0.1; fire(t); } } else t.gatT = 0;
  } else if (inp.pressed('fire')) fire(t);
}

// ───────────────────────────── per-frame update ─────────────────────────────
function moveBullet(b, dt) {
  // elastic, frictionless bounce off walls (Box2D restitution 1, friction 0) with sub-stepping
  const sp = Math.hypot(b.vx, b.vy) * dt, n = Math.max(1, Math.ceil(sp / 1.2));
  for (let i = 0; i < n; i++) {
    b.x += b.vx * dt / n; b.y += b.vy * dt / n;
    for (const r of R.walls.rects) {
      const h = circleVsRect(b.x, b.y, b.r, r);
      if (!h) continue;
      b.x += h.nx * h.depth; b.y += h.ny * h.depth;
      const d = b.vx * h.nx + b.vy * h.ny;
      if (d < 0) { b.vx -= 2 * d * h.nx; b.vy -= 2 * d * h.ny; if (R.time - (b.lastBounceT ?? -1) > 0.02) b.bounces = (b.bounces || 0) + 1; b.lastBounceT = R.time; }
    }
    for (const t of R.tanks) {
      if (t.alive && !ally(b.owner, t.id) && circleVsOBB(b.x, b.y, b.r, tankOBB(t))) { killBounces = b.bounces || 0; killTank(t, b.owner, 'bullet:' + b.kind); killBounces = 0; b.dead = true; return; }
    }
  }
}
function moveMissile(m, dt) {
  if (m.kind === 'homing' && m.homing) {
    // track the nearest tank (any tank, including the shooter)
    let best = null, bd = Infinity;
    for (const t of R.tanks) if (t.alive && !ally(m.owner, t.id)) { const d = dist(m.x, m.y, t.x, t.y); if (d < bd) { bd = d; best = t; } }
    if (best) {
      if (best.id !== m.target || !m.path || !m.path.length || (m.pathT -= dt) <= 0) {
        m.target = best.id; m.path = findPath(m.x, m.y, best.x, best.y, -1, true); m.pathT = 0.5;
      }
      m.speed = Math.min(170, m.speed + 500 * dt);
      if (m.path) { followPath(m, m.path, m.speed, 300, dt); return; }
    }
  }
  // Bullet behaviour with "bounce off solids"
  const step = m.speed * dt, n = Math.max(1, Math.ceil(step / 2));
  for (let i = 0; i < n; i++) {
    m.x += Math.cos(m.a * DEG) * step / n; m.y += Math.sin(m.a * DEG) * step / n;
    for (const r of R.walls.rects) {
      const h = circleVsRect(m.x, m.y, 4, r);
      if (!h) continue;
      m.x += h.nx * h.depth; m.y += h.ny * h.depth;
      const vx = Math.cos(m.a * DEG), vy = Math.sin(m.a * DEG), d = vx * h.nx + vy * h.ny;
      if (d < 0) m.a = Math.atan2(vy - 2 * d * h.ny, vx - 2 * d * h.nx) / DEG;
    }
  }
}

// ───────────────────────────── AI controllers ─────────────────────────────
// Any player slot can be driven by a registered controller instead of the keyboard:
//   TT.registerAI('name', { act(obs) { return { up, down, left, right, fire }; }, thinkEvery: 0, init(info) {} })
// act() gets a plain snapshot (see observe) and returns which virtual keys are held. It may return a
// Promise (e.g. an HTTP call to an LLM); the tank keeps the last action until it resolves.
const CONTROLLERS = {};
function registerAI(name, spec) {
  if (!name || name === 'human' || !spec || typeof spec.act !== 'function') throw new Error('registerAI(name, {act(obs)})');
  CONTROLLERS[name] = spec;
}
const aiNames = () => Object.keys(CONTROLLERS);
function attachControllers() {
  for (const t of R.tanks) {
    const name = G.controllers[t.id];
    const spec = name && CONTROLLERS[name];
    t.ctrl = spec ? { name, spec, cur: { ...NO_KEYS }, prev: { ...NO_KEYS }, pending: false, thinkT: 0, state: {} } : null;
    if (spec && spec.init) {
      try { spec.init({ id: t.id, mode: G.teams ? R.tanks.filter(o => !ally(t.id, o.id)).length : G.mode, round: G.roundNo, state: t.ctrl.state }); } catch (e) { console.warn(`AI ${name} init:`, e); }
    }
  }
}
function observe(me) {
  const r1 = v => Math.round(v * 10) / 10;
  // 1-vs-many: an AI on the big side never sees its teammates or their shots (they cannot hurt it),
  // so code written for a free-for-all goes after the lone enemy only
  const seen = id => !ally(me.id, id);
  return {
    me: me.id, time: r1(R.time), round: G.roundNo, mode: G.teams ? R.tanks.filter(t => seen(t.id)).length : G.mode, powerupsOn: G.powerupsOn,
    board: { ...INNER }, cols: COLS, rows: ROWS, cell: TILE, origin: { x: BX + TILE / 2, y: BY + TILE / 2 },   // cell (i,j) centre = origin + TILE*(i+0.5)
    maze: R.maze.g.map(col => col.map(st => [...st].join(''))),   // maze[x][y] = wall directions leaving post (x,y): U R D L
    walls: R.walls.rects.map(w => ({ x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 })),
    tanks: R.tanks.filter(t => seen(t.id)).map(t => ({
      id: t.id, name: G.names[t.id], me: t === me, alive: t.alive, x: r1(t.x), y: r1(t.y), angle: r1(normDeg(t.a)),
      speed: t.s, weapon: t.anim, canFire: R.time - (t.lastShotT ?? -1) >= FIRE_GAP,
      steeringMissile: !!t.rcm,
    })),
    bullets: R.bullets.filter(b => !b.dead && seen(b.owner)).map(b => ({ x: r1(b.x), y: r1(b.y), vx: r1(b.vx), vy: r1(b.vy), r: b.r, kind: b.kind, owner: b.owner, age: r1(R.time - b.born) })),
    missiles: R.missiles.filter(m => !m.dead && seen(m.owner)).map(m => ({ x: r1(m.x), y: r1(m.y), angle: r1(normDeg(m.a)), speed: m.speed, kind: m.kind, owner: m.owner, homing: !!m.homing, target: m.target })),
    mines: R.mines.filter(m => !m.dead && seen(m.owner)).map(m => ({ x: r1(m.x), y: r1(m.y), owner: m.owner, armed: m.armed })),
    powerups: R.powerups.map(p => ({ x: r1(p.x), y: r1(p.y), weapon: POWERUP_WEAPON[p.frame] })),
    deathRays: R.rays.length,
  };
}
function runController(t, dt) {
  const c = t.ctrl;
  c.prev = c.cur;
  c.thinkT -= dt;
  if (c.pending || c.thinkT > 0) return;
  c.thinkT = c.spec.thinkEvery || 0;
  const take = a => { if (a && typeof a === 'object') c.cur = { up: !!a.up, down: !!a.down, left: !!a.left, right: !!a.right, fire: !!a.fire }; };
  let out;
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  try { out = c.spec.act(observe(t), c.state); } catch (e) { console.warn(`AI ${c.name}:`, e); c.cur = { ...NO_KEYS }; c.errors = (c.errors || 0) + 1; return; }
  finally {
    if (t0) { const ms = performance.now() - t0; c.ms = c.ms == null ? ms : c.ms * 0.95 + ms * 0.05; c.maxMs = Math.max(c.maxMs || 0, ms); }
  }
  if (out && typeof out.then === 'function') {
    c.pending = true;
    const round = R;
    out.then(a => { if (R === round) take(a); }, e => console.warn(`AI ${c.name}:`, e)).finally(() => { c.pending = false; });
  } else take(out);
  if (c.cur.fire && !c.prev.fire) { c.firePresses = (c.firePresses || 0) + 1; c.lastFireT = R.time; }
}

function update(dt) {
  R.time += dt;
  runTimers();
  if (!R.frozen) {
    for (const t of R.tanks) {
      if (!t.alive) continue;
      if (t.ctrl) runController(t, dt);
      controlTank(t, dt);
      stepAnim(t, dt);
      if (t.anim === 'Tribullet' && t.fired === 5 && !t.reloadPending) { t.reloadPending = true; later(3, () => { t.fired = 0; t.reloadPending = false; }); }
    }
    separateTanks();

    for (const b of R.bullets) {
      if (b.dead) continue;
      moveBullet(b, dt);
      if (R.time - b.born >= b.life) {
        if (b.kind === 'large') detonate(b); else b.dead = true;
      }
    }
    for (const m of R.missiles) {
      if (m.dead) continue;
      moveMissile(m, dt);
      m.smokeT -= dt;
      if (m.smokeT <= 0) {
        m.smokeT = 0.03;
        const tg = m.kind === 'homing' ? tankById(m.target) : tankById(m.owner);
        R.debris.push({ smoke: true, x: m.x + rand(-1, 1), y: m.y + rand(-1, 1), life: 0.5, t: 0, size: 7,
          color: tg ? tg.color : [50, 50, 50] });
      }
      for (const t of R.tanks) if (t.alive && !ally(m.owner, t.id) && circleVsOBB(m.x, m.y, 5, tankOBB(t))) { killTank(t, m.owner, m.kind); m.dead = true; break; }
      if (m.kind === 'rc' && (m.x < INNER.x0 || m.x > INNER.x1 || m.y < INNER.y0 || m.y > INNER.y1)) {
        killTank(tankById(m.owner), m.owner, 'rc-out'); m.dead = true;   // RC missile leaving the board kills its owner
      }
      if (R.time - m.born >= m.life) m.dead = true;
      if (m.dead) {
        const o = tankById(m.owner);
        if (m.kind === 'rc') {
          o.rcm = false;
          for (let i = 0; i < 8; i++) R.frags.push({ x: m.x, y: m.y, a: rand(0, 360), speed: 100, acc: rand(-300, -50), owner: m.owner, alpha: 1, fading: false, kill: false, fragment: true });
        }
        if (o.anim === (m.kind === 'rc' ? 'RCMissile' : 'HomingMissile')) setWeapon(o, 'Default');
      }
    }
    for (const mine of R.mines) {
      if (mine.dead || mine.fuse >= 0) continue;
      // a mine only goes off when an overlap begins, so the layer standing on a fresh
      // mine does not set it off; it has to drive away and come back
      const now = new Set(R.tanks.filter(t => t.alive && !ally(mine.owner, t.id) && circleVsOBB(mine.x, mine.y, 9, tankOBB(t))).map(t => t.id));
      const entered = [...now].some(id => !(mine.over || new Set()).has(id));
      mine.over = now;
      if (mine.armed && entered) {
        mine.fuse = 0.35;   // fade-in flash, then Wait(0.35) → Destroy → 30–35 frag particles
        later(0.35, () => { mine.dead = true; play('boom'); R.shake = 4; R.shakeT = 0.4; burst(mine.x, mine.y, Math.floor(rand(30, 36)), mine.owner, 5); });
      }
    }
    for (const f of R.frags) {
      if (f.dead) continue;
      if (!f.fading) {
        f.speed = Math.max(0, f.speed + f.acc * dt);
        const nx = f.x + Math.cos(f.a * DEG) * f.speed * dt, ny = f.y + Math.sin(f.a * DEG) * f.speed * dt;
        if (R.walls.rects.some(r => circleVsRect(nx, ny, 2, r))) f.speed = 0; else { f.x = nx; f.y = ny; }
        if (f.speed <= 3) f.fading = true;
        if (f.kill) for (const t of R.tanks) if (t.alive && !ally(f.owner, t.id) && circleVsOBB(f.x, f.y, 2.5, tankOBB(t))) { killTank(t, f.owner, 'frag'); f.dead = true; break; }
      } else { f.alpha -= dt / (f.fragment ? 0.3 : 0.5); if (f.alpha <= 0) f.dead = true; }
    }
    // powerups: Every(12), at most 3 on the board, frame round(random(1, 8)) — no Laser
    if (G.powerupsOn) {
      R.powerupT += dt;
      if (R.powerupT >= 12) { R.powerupT -= 12; if (R.powerups.length <= 2) spawnPowerup(); }
    }
    for (const p of R.powerups) {
      p.age += dt;
      p.over = p.over || new Set();
      for (const t of R.tanks) {
        const touching = t.alive && circleVsOBB(p.x, p.y, 10, tankOBB(t));
        const entered = touching && !p.over.has(t.id);       // "On collision": only when the overlap begins
        if (touching) p.over.add(t.id); else p.over.delete(t.id);
        if (!p.dead && entered && t.anim === 'Default') {
          p.dead = true; t.fired = 0;
          setWeapon(t, POWERUP_WEAPON[p.frame]); t.hudFrame = p.frame + 1;
        }
      }
    }
    stepRay();
    if (R.drawActive) {
      for (const seg of R.rays) {
        const o = { x: seg.x + Math.cos(seg.a * DEG) * seg.w / 2, y: seg.y + Math.sin(seg.a * DEG) * seg.w / 2, c: Math.cos(seg.a * DEG), s: Math.sin(seg.a * DEG), hw: seg.w / 2, hh: 5 };
        for (const t of R.tanks) if (t.alive && !ally(seg.owner, t.id) && obbVsOBB(o, tankOBB(t))) killTank(t, seg.owner, 'ray');
      }
    } else if (R.rays.length) {
      for (const seg of R.rays) seg.w -= 2;
      R.rays = R.rays.filter(s => s.w > 0);
    }
    for (const t of R.tanks) {
      if (t.anim === 'WallBreaker' && t.alive) { const r = wallProbe(t); R.wbLines[t.id] = r && r.seg; } else delete R.wbLines[t.id];
    }
  }
  for (const d of R.debris) {
    d.t += dt;
    if (!d.smoke) { d.x += d.vx * dt; d.y += d.vy * dt; d.vx *= 0.96; d.vy *= 0.96; }
  }
  R.debris = R.debris.filter(d => d.t < d.life);
  R.bullets = R.bullets.filter(b => !b.dead);
  R.missiles = R.missiles.filter(m => !m.dead);
  R.mines = R.mines.filter(m => !m.dead);
  R.frags = R.frags.filter(f => !f.dead);
  R.powerups = R.powerups.filter(p => !p.dead);
  if (R.shakeT > 0) R.shakeT -= dt;

  // round end: the moment ≤1 tank is left the survivor wins (a survivor killed by
  // its own bullet afterwards keeps the point).
  // Both/all dying in the same frame is still a draw. Then Wait(3) → freeze → Wait(2) → next round.
  // 1-vs-many: the game ends when one side is left (a tank waiting to respawn still counts); every
  // tank on the winning side scores
  const sides = G.teams && new Set(R.tanks.filter(t => t.alive || t.respawning).map(t => G.teams[t.id]));
  if (!R.ending && (sides ? sides.size <= 1 : aliveTanks().length <= 1)) {
    R.ending = true;
    R.endTime = R.time;
    const left = aliveTanks(), team = sides && sides.size ? [...sides][0] : 0;
    const winners = sides ? R.tanks.filter(t => team && G.teams[t.id] === team).map(t => t.id) : left.length === 1 ? [left[0].id] : [];
    const winner = winners[0] || 0;
    for (const w of winners) G.scores[w]++;
    if (winner) play('point');
    R.winner = winner;
    G.history.unshift({ round: G.roundNo, winner, time: R.endTime, label: team ? G.teamLabel[team] : undefined });
    later(3, () => {
      R.frozen = true;
      for (const t of R.tanks) t.s = 0;
      later(2, () => {
        if (G.matchRounds && G.roundNo >= G.matchRounds) { G.screen = 'results'; G.resultsAt = G.time; }
        else startRound();
      });
    });
  }
}

function spawnPowerup() {
  const p = { x: 0, y: 0, frame: Math.round(rand(1, 8)), angle: rand(345, 375), age: 0 };
  for (let tries = 0; tries < 50; tries++) {
    p.x = cellX(Math.floor(Math.random() * COLS)); p.y = cellY(Math.floor(Math.random() * ROWS));
    const clash = R.powerups.some(o => dist(o.x, o.y, p.x, p.y) < 22) || R.tanks.some(t => t.alive && circleVsOBB(p.x, p.y, 11, tankOBB(t)));
    if (!clash) break;
  }
  R.powerups.push(p);
}

// ───────────────────────────── rendering ─────────────────────────────
// ── shapes: everything on the board is drawn from these, no image files ──
const rgbOf0 = c => `rgb(${c.map(v => Math.round(Math.min(255, Math.max(0, v * 2.55)))).join(',')})`;
const shade = (c, k) => rgbOf0(c.map(v => v * k));                 // darker
const tintUp = (c, k) => rgbOf0(c.map(v => v + (100 - v) * k));    // toward white
function rrect(x, y, w, h, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function disc(x, y, r) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); }
function seg(x0, y0, x1, y1) { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); }
// a tank at the origin facing +x; the hull matches the 24×19.4 hitbox
function drawTankBody(col, anim, frame) {
  const dark = shade(col, 0.5), body = rgbOf0(col), light = tintUp(col, 0.35);
  const an = TANK_ANIMS[anim] || TANK_ANIMS.Default, fx = an[Math.min(frame || 0, an.length - 1)][0];
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.fillStyle = dark;                                             // tracks
  rrect(-12.4, -9.84, 23.9, 4.3, 1.6); ctx.fill();
  rrect(-12.4, 5.22, 23.9, 4.3, 1.6); ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.18)'; ctx.lineWidth = 0.8;
  for (let x = -10.4; x < 11; x += 3.4) { seg(x, -9.3, x, -6.1); seg(x, 5.8, x, 9); }
  ctx.fillStyle = body; ctx.strokeStyle = dark; ctx.lineWidth = 1.2;  // hull
  rrect(-11.2, -6.4, 21.4, 12.6, 2.6); ctx.fill(); ctx.stroke();
  ctx.fillStyle = dark; ctx.strokeStyle = dark;                     // barrel(s), one look per weapon
  switch (anim) {
    case 'GatlingGun':
      for (const y of [-2.3, 0, 2.3]) ctx.fillRect(2, y - 0.8, fx - 2, 1.6);
      ctx.fillRect(fx - 4, -3.4, 2, 6.8); break;
    case 'Tribullet':
      for (const a of [-10, 0, 10]) { ctx.save(); ctx.rotate(a * DEG); ctx.fillRect(2, -1.1, fx - 2, 2.2); ctx.restore(); } break;
    case 'FragBomb':
      ctx.fillRect(2, -2.7, fx - 5, 5.4); disc(fx - 2.5, 0, 3.6); break;
    case 'HomingMissile': case 'RCMissile':
      ctx.fillRect(1, -3.6, 12, 7.2);
      if (!frame) { ctx.fillStyle = anim === 'RCMissile' ? light : '#d8382b'; ctx.beginPath(); ctx.moveTo(12, -2.6); ctx.lineTo(fx, 0); ctx.lineTo(12, 2.6); ctx.closePath(); ctx.fill(); }
      break;
    case 'DeathRay':
      ctx.fillRect(2, -1.4, fx - 5, 2.8);
      ctx.lineWidth = 2.2; ctx.beginPath(); ctx.arc(fx + 2.5, 0, 5.5, Math.PI * 0.68, Math.PI * 1.32); ctx.stroke();
      if (frame) { ctx.fillStyle = '#ff5ad2'; disc(fx - 1, 0, 1.6 + (frame % 2)); }
      break;
    case 'Mines':
      ctx.fillStyle = '#333'; disc(-7.5, 0, 3.2); ctx.fillStyle = '#e33'; disc(-7.5, 0, 1.1); break;
    case 'WallBreaker':
      ctx.fillRect(2, -1.6, fx - 7, 3.2);
      ctx.beginPath(); ctx.moveTo(fx - 7, -3.8); ctx.lineTo(fx + 1, 0); ctx.lineTo(fx - 7, 3.8); ctx.closePath(); ctx.fill(); break;
    case 'Laser':
      ctx.fillRect(2, -0.9, fx - 2, 1.8); ctx.fillStyle = '#e33'; ctx.fillRect(fx - 2, -1.1, 2.2, 2.2); break;
    default:
      ctx.fillRect(2, -1.7, fx - 2, 3.4);
  }
  ctx.fillStyle = light; ctx.strokeStyle = dark; ctx.lineWidth = 1.2;  // turret
  ctx.beginPath(); ctx.arc(-1, 0, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
}
function drawTank(t) {
  ctx.save(); ctx.translate(t.x, t.y); ctx.rotate(t.a * DEG);
  if (R.time < t.shieldT) ctx.globalAlpha = Math.floor(R.time * 8) % 2 ? 0.35 : 0.9;   // blinking after a respawn
  drawTankBody(t.color, t.anim, t.frame);
  ctx.restore();
}
// scoreboard icon: the tank centred in a w×h box, carrying the weapon it holds (hudFrame = powerup + 1)
function drawTankIcon(cx, cy, w, h, color, hudFrame) {
  const k = Math.min(w / 36, h / 22);
  ctx.save(); ctx.translate(cx, cy); ctx.scale(k, k);
  drawTankBody(color, hudFrame ? POWERUP_WEAPON[hudFrame - 1] : 'Default', 0);
  ctx.restore();
}
// powerup crate glyphs, drawn inside ±8
function drawGlyph(w) {
  ctx.fillStyle = '#333'; ctx.strokeStyle = '#333'; ctx.lineWidth = 1.6; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  switch (w) {
    case 'FragBomb':
      disc(0, 0, 3.2);
      for (let k = 0; k < 8; k++) { const a = k * Math.PI / 4; seg(Math.cos(a) * 4.8, Math.sin(a) * 4.8, Math.cos(a) * 7, Math.sin(a) * 7); }
      break;
    case 'GatlingGun':
      for (const y of [-3.6, 0, 3.6]) seg(-4, y, 7, y);
      ctx.fillRect(-7, -5.5, 3, 11); break;
    case 'HomingMissile':
      ctx.beginPath(); ctx.arc(0, 0, 5.5, 0, Math.PI * 2); ctx.stroke();
      seg(0, -8, 0, -3); seg(0, 3, 0, 8); seg(-8, 0, -3, 0); seg(3, 0, 8, 0); disc(0, 0, 1.4); break;
    case 'DeathRay':
      ctx.strokeStyle = '#c0168f'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(-7.5, 0); ctx.lineTo(-4.5, -5); ctx.lineTo(-1.5, 5); ctx.lineTo(1.5, -5); ctx.lineTo(4.5, 5); ctx.lineTo(7.5, 0); ctx.stroke(); break;
    case 'Mines':
      disc(0, 0, 5.5); ctx.fillStyle = '#e33'; disc(0, 0, 2); break;
    case 'RCMissile':
      ctx.beginPath(); ctx.moveTo(-6, 6); ctx.quadraticCurveTo(-5, -4, 4, -4); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(8, -4); ctx.lineTo(3, -7.5); ctx.lineTo(3, -0.5); ctx.closePath(); ctx.fill(); break;
    case 'WallBreaker':
      ctx.fillRect(-7.5, -7, 7, 4); ctx.fillRect(0.5, -7, 7, 4); ctx.fillRect(-4, -2, 8, 4);
      ctx.fillRect(-7.5, 3, 7, 4); ctx.fillRect(0.5, 3, 7, 4); break;
    case 'Tribullet':
      for (const a of [-32, 0, 32]) disc(-4 + Math.cos(a * DEG) * 9, Math.sin(a * DEG) * 9, 2);
      disc(-4, 0, 1.4); break;
    default:
      seg(-6, 0, 6, 0);
  }
}
function drawPowerup(p) {
  const sc = p.age < 0.1 ? 0.1 + p.age * 11 : p.age < 0.15 ? 1.2 : 1;
  ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.angle * DEG); ctx.scale(sc, sc);
  ctx.fillStyle = '#fff'; ctx.strokeStyle = '#333'; ctx.lineWidth = 1.5;
  rrect(-10.5, -10.5, 21, 21, 4); ctx.fill(); ctx.stroke();
  drawGlyph(POWERUP_WEAPON[p.frame]);
  ctx.restore();
}
function drawMissile(m) {
  const own = tankById(m.owner), col = own ? own.color : [40, 40, 40];
  ctx.save(); ctx.translate(m.x, m.y); ctx.rotate(m.a * DEG);
  ctx.fillStyle = '#222';
  ctx.beginPath(); ctx.moveTo(-6.5, -2.5); ctx.lineTo(-9, -5); ctx.lineTo(-3.5, -2.5); ctx.closePath(); ctx.fill();
  ctx.beginPath(); ctx.moveTo(-6.5, 2.5); ctx.lineTo(-9, 5); ctx.lineTo(-3.5, 2.5); ctx.closePath(); ctx.fill();
  ctx.fillStyle = m.kind === 'rc' ? rgbOf0(col) : '#5a5a5a'; ctx.strokeStyle = '#222'; ctx.lineWidth = 1;
  rrect(-7, -2.6, 11.5, 5.2, 2); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#d8382b';
  ctx.beginPath(); ctx.moveTo(4.5, -2.6); ctx.lineTo(8, 0); ctx.lineTo(4.5, 2.6); ctx.closePath(); ctx.fill();
  ctx.restore();
}
function drawMine(m) {
  ctx.save();
  ctx.globalAlpha = m.fuse >= 0 ? 0.5 + 0.5 * Math.sin(R.time * 60) : m.armed ? 1 : 0.55;
  ctx.fillStyle = '#3a3a3a'; ctx.strokeStyle = '#777'; ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.arc(m.x, m.y, 7.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  ctx.fillStyle = m.armed && Math.sin(R.time * 7) > 0 ? '#ff3b2f' : '#8a8a8a';
  disc(m.x, m.y, 2.3);
  ctx.restore();
}
const FONT = 'Eurostile, "Eurostile Extended", "Microgramma", "Arial Narrow", Arial, sans-serif';
function text(str, x, y, pt, color, align = 'left', base = 'top') {
  ctx.font = `${Math.round(pt * 4 / 3)}px ${FONT}`;
  ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = base;
  ctx.fillText(str, x, y);
}

// ── arena UI palette / helpers ──
const UI = 'Helvetica Neue, Helvetica, Arial, sans-serif';
const INK = '#222', MUTED = '#888', PANEL_LINE = '#d6d6d6';
const rgbOf = (c, k = 2.55) => `rgb(${c.map(v => Math.round(Math.min(255, v * k))).join(',')})`;
const nameColor = c => rgbOf(c.map(v => v * 0.75 + 0), 2.55);
function uiText(str, x, y, px, color, align = 'left', base = 'alphabetic', weight = 'normal') {
  ctx.font = `${weight} ${px}px ${UI}`;
  ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = base;
  ctx.fillText(str, x, y);
}
function fmtTime(t) {
  const m = Math.floor(t / 60), sec = t - m * 60;
  return `${m}:${sec < 10 ? '0' : ''}${sec.toFixed(1)}`;
}
const players = () => Array.from({ length: Math.max(G.mode, 2) }, (_, i) => i + 1);
function playerColor(id) { return (R && R.tanks[id - 1]) ? R.tanks[id - 1].color : G.colors[id]; }

// AI "thoughts" overlay (added, toggled with the AI decisions switch / V):
//  - every bullet's path for the next second, bounces included, in the shooter's colour
//  - each AI's aim line: where a shot fired right now would go (2 bounces)
//  - each AI's driving path for the next 0.8 s if it keeps holding the same keys
//  - a flash at the muzzle on the frame the AI presses fire
// Ray vs walls (each rect grown by r): returns the first hit {t, nx, ny} along (x,y)+(dx,dy)*t, t ≤ maxT
function castRay(x, y, dx, dy, r, maxT) {
  let best = maxT, nx = 0, ny = 0;
  for (const w of R.walls.rects) {
    const x0 = w.x0 - r, x1 = w.x1 + r, y0 = w.y0 - r, y1 = w.y1 + r;
    let t0 = 0, t1 = best, ax = 0, ay = 0;
    if (Math.abs(dx) < 1e-9) { if (x < x0 || x > x1) continue; }
    else { let a = (x0 - x) / dx, b = (x1 - x) / dx, n = -1; if (a > b) { [a, b] = [b, a]; n = 1; } if (a > t0) { t0 = a; ax = n; ay = 0; } t1 = Math.min(t1, b); }
    if (Math.abs(dy) < 1e-9) { if (y < y0 || y > y1) continue; }
    else { let a = (y0 - y) / dy, b = (y1 - y) / dy, n = -1; if (a > b) { [a, b] = [b, a]; n = 1; } if (a > t0) { t0 = a; ax = 0; ay = n; } t1 = Math.min(t1, b); }
    if (t0 > t1 || t0 <= 1e-6 || t0 >= best) continue;
    best = t0; nx = ax; ny = ay;
  }
  return { t: best, nx, ny, hit: best < maxT };
}
// polyline of a bouncing ray: dist = total length in px
function bouncePath(x, y, a, r, dist, maxBounce) {
  let dx = Math.cos(a * DEG), dy = Math.sin(a * DEG);
  const pts = [[x, y]];
  for (let i = 0; i <= maxBounce && dist > 0; i++) {
    const h = castRay(x, y, dx, dy, r, dist);
    x += dx * h.t; y += dy * h.t; dist -= h.t; pts.push([x, y]);
    if (!h.hit) break;
    if (h.nx) dx = -dx; else dy = -dy;
    x += dx * 0.01; y += dy * 0.01;
  }
  return pts;
}
function strokePath(pts, color, alpha, width, dash) {
  if (pts.length < 2) return;
  ctx.save();
  ctx.globalAlpha = alpha; ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineJoin = 'round';
  if (dash) ctx.setLineDash(dash);
  ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.stroke();
  ctx.restore();
}
// aim lines and bullet paths are switched off (too busy); set to true to bring them back
const SHOW_AIM_LINES = false, SHOW_BULLET_PATHS = false;
// Tesla-FSD-style future path: integrate the smoothed commands 1.4 s ahead (stopping at walls) and
// draw a tank-wide translucent ribbon in the tank's colour that fades with distance, with chevrons
// flowing along it in the direction of travel.
// Optional AI-provided plan: an AI may set state.debug = { path: [[x,y]...] | [{x,y}...], target: id, note: '...' }.
// Read defensively — it is the AI's own object.
function aiDebug(t) {
  const d = t.ctrl && t.ctrl.state && t.ctrl.state.debug;
  if (!d || typeof d !== 'object') return null;
  const out = {};
  if (Array.isArray(d.path)) {
    const pts = [];
    for (const p of d.path.slice(0, 60)) {
      const x = Array.isArray(p) ? p[0] : p && p.x, y = Array.isArray(p) ? p[1] : p && p.y;
      if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
    }
    if (pts.length) out.path = pts;
  }
  if (Number.isInteger(d.target)) out.target = d.target;
  if (typeof d.note === 'string') out.note = d.note.slice(0, 60);
  return out;
}
// the AI's own planned route (state.debug.path), drawn as given: straight legs between its waypoints,
// no smoothing, no length cap, resampled every 6 px for the ribbon. No route → nothing is drawn
// (there is no simulated fallback any more: the ribbon only ever shows what the AI itself planned).
function plannedPath(t, path) {
  const pts = [[t.x, t.y], ...path], out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i], L = Math.hypot(bx - ax, by - ay);
    const steps = Math.max(1, Math.ceil(L / 6));
    for (let k = 1; k <= steps; k++) out.push([ax + (bx - ax) * k / steps, ay + (by - ay) * k / steps]);
  }
  return out.length > 2 ? out : null;
}
function drawFuturePath(t) {
  const dbg = aiDebug(t);
  const pts = dbg && dbg.path && plannedPath(t, dbg.path);
  if (!pts) return;
  const n = pts.length - 1, col = t.color;
  // per-point normals
  const nrm = pts.map((p, i) => {
    const q = pts[Math.min(n, i + 1)], o = pts[Math.max(0, i - 1)];
    const dx = q[0] - o[0], dy = q[1] - o[1], L = Math.hypot(dx, dy) || 1;
    return [-dy / L, dx / L];
  });
  ctx.save();
  for (let i = 0; i < n; i++) {
    const u0 = i / n, u1 = (i + 1) / n;
    const w0 = 10 * (1 - 0.4 * u0), w1 = 10 * (1 - 0.4 * u1);
    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1], [nx0, ny0] = nrm[i], [nx1, ny1] = nrm[i + 1];
    ctx.globalAlpha = 0.34 * Math.pow(1 - u0, 1.3);
    ctx.fillStyle = rgbOf(col);
    ctx.beginPath();
    ctx.moveTo(x0 + nx0 * w0, y0 + ny0 * w0); ctx.lineTo(x1 + nx1 * w1, y1 + ny1 * w1);
    ctx.lineTo(x1 - nx1 * w1, y1 - ny1 * w1); ctx.lineTo(x0 - nx0 * w0, y0 - ny0 * w0);
    ctx.closePath(); ctx.fill();
  }
  // chevrons flowing along the path
  const cum = [0];
  for (let i = 1; i <= n; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const total = cum[n], gap = 26, phase = (R.time * 70) % gap;
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  for (let d = 14 + phase; d < total - 6; d += gap) {
    let i = 1; while (i < n && cum[i] < d) i++;
    const f = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
    const px = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f, py = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f;
    const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1], L = Math.hypot(dx, dy) || 1;
    const ux = dx / L, uy = dy / L, w = 5 * (1 - 0.4 * d / total);
    ctx.globalAlpha = 0.8 * Math.pow(1 - d / total, 1.2);
    ctx.beginPath();
    ctx.moveTo(px - ux * 4 - uy * w, py - uy * 4 + ux * w); ctx.lineTo(px, py); ctx.lineTo(px - ux * 4 + uy * w, py - uy * 4 - ux * w);
    ctx.stroke();
  }
  // the AI's waypoints (small dots) and its destination (ring)
  const wp = dbg.path;
  ctx.fillStyle = rgbOf(col); ctx.strokeStyle = rgbOf(col);
  wp.forEach(([x, y], i) => {
    if (i === wp.length - 1) return;
    ctx.globalAlpha = 0.55; ctx.beginPath(); ctx.arc(x, y, 2.5, 0, Math.PI * 2); ctx.fill();
  });
  const [gx, gy] = wp[wp.length - 1];
  ctx.globalAlpha = 0.75; ctx.lineWidth = 2; ctx.setLineDash([]);
  ctx.beginPath(); ctx.arc(gx, gy, 7, 0, Math.PI * 2); ctx.stroke();
  ctx.beginPath(); ctx.arc(gx, gy, 2.5, 0, Math.PI * 2); ctx.fill();
  ctx.restore();
}
function drawBulletPaths() {
  for (const b of R.bullets) {
    if (b.dead) continue;
    const sp = Math.hypot(b.vx, b.vy);
    if (!sp) continue;
    const owner = tankById(b.owner), col = owner ? rgbOf(owner.color) : '#666';
    strokePath(bouncePath(b.x, b.y, Math.atan2(b.vy, b.vx) / DEG, b.r, sp * 1.0, 6), col, 0.45, 1.5, [2, 4]);
  }
}
function drawIntent(t) {
  const k = t.ctrl.cur, col = rgbOf(t.color);
  // aim line from the muzzle (where a shot fired now would go)
  if (SHOW_AIM_LINES && !t.rcm && t.anim !== 'Mines') {
    const [mx, my] = tankPoint(t);
    strokePath(bouncePath(mx, my, t.a, 3.5, 380, 2), col, 0.35, 1, [6, 5]);
  }
  const dbg = aiDebug(t), tgt = dbg && dbg.target != null && dbg.target !== t.id ? tankById(dbg.target) : null;
  if (tgt && tgt.alive) {                       // the enemy this AI says it is after
    ctx.save(); ctx.strokeStyle = col; ctx.globalAlpha = 0.7; ctx.lineWidth = 2; ctx.setLineDash([5, 4]);
    ctx.lineDashOffset = -R.time * 20;
    ctx.beginPath(); ctx.arc(tgt.x, tgt.y, 20, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);
    for (let q = 0; q < 4; q++) {
      const a = q * Math.PI / 2;
      ctx.beginPath(); ctx.moveTo(tgt.x + Math.cos(a) * 16, tgt.y + Math.sin(a) * 16); ctx.lineTo(tgt.x + Math.cos(a) * 25, tgt.y + Math.sin(a) * 25); ctx.stroke();
    }
    ctx.restore();
  }
  if (t.ctrl.lastFireT != null && R.time - t.ctrl.lastFireT < 0.2) {
    const c = Math.cos(t.a * DEG), s = Math.sin(t.a * DEG);
    ctx.save(); ctx.globalAlpha = 1 - (R.time - t.ctrl.lastFireT) / 0.2; ctx.fillStyle = '#ffcc33';
    ctx.beginPath(); ctx.arc(t.x + c * 22, t.y + s * 22, 6, 0, Math.PI * 2); ctx.fill(); ctx.restore();
  }
}
// kill feed, dedicated strip above the board (outside the maze so it never covers gameplay); entries fade after 6 s
function renderKillFeed() {
  const items = (R.feed || []).filter(e => R.time - e.t < 6).slice(-6).reverse();
  if (!items.length) return;
  const x0 = PLAY_OX + INNER.x0, x1 = PLAY_OX + INNER.x1;
  const maxRows = LAYOUT === 'wide' ? 1 : 2;
  const pillH = 20, gapX = 8, gapY = 4;
  let x = x0, y = LAYOUT === 'wide' ? 45 : 41, row = 0;
  for (const e of items) {
    const alpha = Math.min(1, (6 - (R.time - e.t)) / 1);
    const parts = e.self || !e.killer
      ? [[G.names[e.victim], playerColor(e.victim), true], [' ' + e.how, INK, false]]
      : [[G.names[e.killer], playerColor(e.killer), true], [' ➜ ', INK, false], [G.names[e.victim], playerColor(e.victim), true], [`  ${e.how}`, MUTED, false]];
    let wsum = 0;
    const ws = parts.map(([txt, , bold]) => { ctx.font = `${bold ? '600 ' : ''}11.5px ${UI}`; const m = ctx.measureText(txt); const w = (m && m.width) || txt.length * 6.5; wsum += w; return w; });
    const pw = wsum + 14;
    if (x > x0 && x + pw > x1) {
      row++;
      if (row >= maxRows) break;
      x = x0;
      y += pillH + gapY;
    }
    ctx.save(); ctx.globalAlpha = alpha;
    ctx.fillStyle = '#f3f4f6'; ctx.strokeStyle = '#e5e7eb'; ctx.lineWidth = 1;
    rrect(x, y, pw, pillH, 5); ctx.fill(); ctx.stroke();
    let tx = x + 7;
    parts.forEach(([txt, col, bold], i) => {
      ctx.font = `${bold ? '600 ' : ''}11.5px ${UI}`; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      ctx.fillStyle = Array.isArray(col) ? nameColor(col) : col; ctx.fillText(txt, tx, y + pillH / 2 + 0.5); tx += ws[i];
    });
    ctx.restore();
    x += pw + gapX;
  }
}
function renderBoard() {
  ctx.save();
  ctx.translate(PLAY_OX, PLAY_OY);
  if (R.shakeT > 0) ctx.translate(rand(-1, 1) * R.shake * R.shakeT / 0.4, rand(-1, 1) * R.shake * R.shakeT / 0.4);
  ctx.fillStyle = '#f5f3ee'; ctx.fillRect(INNER.x0, INNER.y0, BOARD_W, BOARD_H);
  ctx.strokeStyle = '#3c3c3c'; ctx.lineWidth = 6;
  ctx.strokeRect(INNER.x0 - 2, INNER.y0 - 2, BOARD_W + 4, BOARD_H + 4);
  if (G.showDecisions) for (const t of R.tanks) if (t.alive && t.ctrl && !t.rcm) drawFuturePath(t);   // under walls and tanks
  // maze: 3px lines between posts
  ctx.fillStyle = '#1c1c1c';
  for (const r of R.walls.rects) ctx.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
  // wall breaker: the wall segment it would remove, in the holder's colour
  for (const id in R.wbLines) {
    const sg = R.wbLines[id];
    if (!sg) continue;
    const [x, y, d] = sg, t = tankById(+id), px = postX(x), py = postY(y);
    ctx.save(); ctx.globalAlpha = 0.6 + 0.4 * Math.sin(R.time * 10); ctx.fillStyle = rgbOf0(t.color);
    ctx.strokeStyle = '#222'; ctx.lineWidth = 1;
    if (d === 'R') { ctx.fillRect(px, py - 2.5, TILE, 5); ctx.strokeRect(px, py - 2.5, TILE, 5); }
    else { ctx.fillRect(px - 2.5, py, 5, TILE); ctx.strokeRect(px - 2.5, py, 5, TILE); }
    ctx.restore();
  }
  for (const p of R.powerups) drawPowerup(p);
  for (const m of R.mines) drawMine(m);
  for (const f of R.frags) {
    ctx.save(); ctx.globalAlpha = clamp(f.alpha, 0, 1);
    if (f.fragment) {
      const o = tankById(f.owner);
      ctx.translate(f.x, f.y); ctx.rotate(f.a * DEG); ctx.fillStyle = o ? rgbOf0(o.color) : '#555';
      ctx.fillRect(-2.5, -2, 5, 4);
    } else { ctx.fillStyle = '#2a2a2a'; disc(f.x, f.y, 2); }
    ctx.restore();
  }
  for (const d of R.debris) {
    const al = 1 - d.t / d.life;
    ctx.save();
    if (d.smoke) { ctx.globalAlpha = al * 0.45; ctx.fillStyle = rgbOf0(d.color); disc(d.x, d.y, 2.5 + d.t * 8); }
    else if (d.ring) {
      ctx.globalAlpha = al; ctx.strokeStyle = '#ffb020'; ctx.lineWidth = 3 * al + 0.5;
      ctx.beginPath(); ctx.arc(d.x, d.y, 6 + d.t * 110, 0, Math.PI * 2); ctx.stroke();
    } else {
      ctx.globalAlpha = al; ctx.translate(d.x, d.y); ctx.rotate(d.t * 9 + d.size);
      ctx.fillStyle = d.sq ? rgbOf0(d.color) : '#3a3a3a';
      const s = d.size * 0.4; ctx.fillRect(-s / 2, -s / 2, s, s);
    }
    ctx.restore();
  }
  ctx.fillStyle = '#1e1e1e';
  // drawn smaller than the hit circle (r), the same visible size as before: the round shot shows 60 %
  // of its hit diameter (4.2 px for r 3.5), the frag bomb 80 %, Gatling rounds 50 %
  const BULLET_LOOK = { med: 0.6, ai: 0.6, small: 0.5, large: 0.8 };
  for (const bl of R.bullets) disc(bl.x, bl.y, bl.r * (BULLET_LOOK[bl.kind] || 0.6));
  for (const m of R.missiles) drawMissile(m);
  for (const t of R.tanks) if (t.alive) drawTank(t);
  for (const sg of R.rays) {
    ctx.save(); ctx.translate(sg.x, sg.y); ctx.rotate(sg.a * DEG);
    ctx.fillStyle = 'rgba(214,40,170,0.28)'; ctx.fillRect(0, -5, sg.w, 10);
    ctx.fillStyle = (sg.frame + Math.floor(R.time * 15)) % 2 ? '#ff6fdc' : '#ffd3f5'; ctx.fillRect(0, -1.6, sg.w, 3.2);
    ctx.restore();
  }
  // name tags, centred above each tank in its colour
  for (const t of R.tanks) if (t.alive) uiText(G.names[t.id] || '', t.x, t.y - 17, 11, nameColor(t.color), 'center', 'alphabetic', '600');
  if (G.showDecisions) { if (SHOW_BULLET_PATHS) drawBulletPaths(); for (const t of R.tanks) if (t.alive && t.ctrl) drawIntent(t); }
  for (const t of R.tanks) {
    if (!t.alive || t.ctrl || G.inputs[t.id] !== 'mouse' || !humanSeat(t.id) || !G.mouse.seen) continue;
    const { x, y } = G.mouse;
    ctx.save(); ctx.strokeStyle = rgbOf0(t.color); ctx.lineWidth = 2; ctx.globalAlpha = 0.85;
    ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.stroke();
    seg(x - 13, y, x - 4, y); seg(x + 4, y, x + 13, y); seg(x, y - 13, x, y - 4); seg(x, y + 4, x, y + 13);
    ctx.restore();
  }
  ctx.restore();
}

function renderHeader() {
  uiText('LLM TANK ARENA', 20, 31, 20, INK, 'left', 'alphabetic', 'bold');
  const modeLabel = `${G.teams ? `1 vs ${G.mode - 1}` : G.mode === 1 ? `1 player vs ${G.names[2]}` : `${G.mode}-player  Free-for-all`}${G.powerupsOn ? '' : '  · no powerups'}`;
  const speed = SPEEDS[G.speedIdx || 0];       // slow-motion indicator, right of the title
  if (speed < 1) uiText(`慢放 ${speed}×   [ ] 调速`, 222, 31, 13, '#c0392b', 'left', 'alphabetic', 'bold');
  else uiText('[ ] 调速', 222, 31, 11, MUTED, 'left');
  const total = G.matchRounds ? `${G.roundNo}/${G.matchRounds}` : `${G.roundNo}`;
  uiText(`${modeLabel}   game ${total}`, CANVAS_W / 2, 31, 14, INK, 'center', 'alphabetic', '600');
  uiText(fmtTime(R.ending ? R.endTime : R.time), CANVAS_W - 20, 31, 15, INK, 'right', 'alphabetic', '600');
  uiText(`maze #${R.mazeN}`, CANVAS_W - 95, 31, 11, MUTED, 'right');
}

function renderScorePanel() {
  const x = PANEL_X, y = 52, w = 327, ids = players();
  const rowH = Math.min(40, Math.floor((TOT_Y - 116) / ids.length));   // 9 rows still fit above MATCH TOTAL on the wide board
  const h = 44 + ids.length * rowH + 12;
  ctx.fillStyle = '#fff'; ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = PANEL_LINE; ctx.lineWidth = 1.5; ctx.strokeRect(x + 0.5, y + 0.5, w, h);
  uiText('SCORE', x + 12, y + 24, 14, INK, 'left', 'alphabetic', 'bold');
  uiText('match totals · K = kills', x + w - 12, y + 24, 10, MUTED, 'right');
  // live ranking (added): wins, then kills, then fewer deaths; rows slide to their new place
  const order = [...ids].sort((a, b) => G.scores[b] - G.scores[a] || G.stats.kills[b] - G.stats.kills[a]
    || G.stats.deaths[a] - G.stats.deaths[b] || a - b);
  const now = G.time, dtR = Math.min(0.1, Math.max(0, now - (G.rankT ?? now)));
  G.rankT = now;
  G.rankPos = G.rankPos || {}; G.rankUp = G.rankUp || {};
  order.forEach((id, i) => {
    if (G.rankPos[id] == null) G.rankPos[id] = i;
    else if (Math.round(G.rankPos[id]) > i && Math.abs(G.rankPos[id] - i) > 0.5 && !G.rankUp[id]) G.rankUp[id] = now;   // moved up
    G.rankPos[id] += (i - G.rankPos[id]) * Math.min(1, dtR * 7);
    if (G.rankUp[id] && now - G.rankUp[id] > 1.5) delete G.rankUp[id];
  });
  ids.forEach(id => {
    const t = tankById(id), ry = y + 44 + G.rankPos[id] * rowH, rank = order.indexOf(id) + 1;
    const dead = t && !t.alive;
    if (G.rankUp[id]) { ctx.fillStyle = `rgba(80,190,90,${0.18 * (1 - (now - G.rankUp[id]) / 1.5)})`; ctx.fillRect(x + 2, ry - 2, w - 3, rowH - 2); }
    uiText(String(rank), x + 14, ry + 21, 14, rank === 1 && G.scores[id] > 0 ? '#c9971a' : MUTED, 'center', 'alphabetic', 'bold');
    if (G.rankUp[id]) uiText('▲', x + 14, ry + 33, 8, '#3a9a46', 'center');
    ctx.globalAlpha = dead ? 0.35 : 1;
    drawTankIcon(x + 44, ry + 16, 42, 24, playerColor(id), t ? t.hudFrame : 0);
    uiText(G.names[id], x + 70, ry + 21, 14, nameColor(playerColor(id)), 'left', 'alphabetic', '600');
    ctx.globalAlpha = 1;
    if (dead) uiText('✕', x + 200, ry + 21, 13, '#b33', 'center', 'alphabetic', 'bold');
    else if (t && t.anim !== 'Default') uiText(t.anim.replace(/([a-z])([A-Z])/g, '$1 $2'), x + 200, ry + 21, 9, MUTED, 'center');
    uiText(`K${G.stats.kills[id]}`, x + 252, ry + 21, 12, MUTED, 'right', 'alphabetic', '600');   // whole match, not reset per round
    // an AI controller may expose a one-line status (e.g. the DeepSeek coach's current plan)
    if (t && G.lives[id] > 1) {                                     // 1-vs-many: lives left this game
      uiText(`${'♥'.repeat(t.lives)}${'♡'.repeat(G.lives[id] - t.lives)}  ${t.lives}/${G.lives[id]} lives`, x + 70, ry + rowH - 6, 9, '#c0392b');
    } else if (LAYOUT === 'wide' && G.showDecisions && t && t.ctrl) {      // wide: a one-line decision summary
      const nt = aiNote(t), line = `${actionText(t)}${nt ? ' · ' + nt : ''}`;
      uiText(line.length > 40 ? line.slice(0, 39) + '…' : line, x + 70, ry + rowH - 6, 9, MUTED);
    } else if (t && t.ctrl && typeof t.ctrl.spec.status === 'function') {
      let st = '';
      try { st = String(t.ctrl.spec.status(id) || ''); } catch { }
      if (st) uiText(st.length > 48 ? st.slice(0, 47) + '…' : st, x + 70, ry + rowH - 6, 9, MUTED);
    }
    const pts = G.scores[id];                          // match wins, same as MATCH TOTAL
    uiText(String(pts), x + w - 14, ry + 21, 17, INK, 'right', 'alphabetic', 'bold');
  });
  if (LAYOUT === 'wide') return;   // no room for the round log / decisions panel
  // round log
  const ly = y + h + 26;
  uiText('LAST GAMES', x + 12, ly, 11, MUTED, 'left', 'alphabetic', 'bold');
  const aiTanks = G.showDecisions ? R.tanks.filter(t => t.ctrl) : [];
  G.history.slice(0, aiTanks.length > 6 ? 2 : aiTanks.length ? 4 : 9).forEach((g, i) => {
    const yy = ly + 22 + i * 20;
    uiText(`#${g.round}`, x + 12, yy, 12, MUTED);
    if (g.winner) uiText(`${g.label || G.names[g.winner]} won`, x + 52, yy, 12, nameColor(playerColor(g.winner)), 'left', 'alphabetic', '600');
    else uiText('draw — no survivor', x + 52, yy, 12, MUTED);
    uiText(fmtTime(g.time || 0), x + w - 14, yy, 11, MUTED, 'right');
  });
  if (aiTanks.length) renderDecisions(x, ly + 22 + (aiTanks.length > 6 ? 2 : 4) * 20 + 14, w, aiTanks);
}

// what an AI is doing this frame, in words (decisions panel and the wide layout's score rows)
function actionText(t) {
  const k = t.ctrl.cur;
  const move = k.up ? '前进' : k.down ? '后退' : '停';
  const turn = k.left ? '左转' : k.right ? '右转' : '';
  let act = !t.alive ? '阵亡' : t.rcm ? `操控遥控导弹${turn ? '·' + turn : ''}` : (move === '停' && turn ? `原地${turn}` : move + (turn ? '·' + turn : ''));
  if (t.alive && t.anim !== 'Default') act += ` [${t.anim.replace(/([a-z])([A-Z])/g, '$1 $2')}]`;
  return act;
}
function aiNote(t) {
  const dbg = aiDebug(t), c = t.ctrl;
  let st = dbg && dbg.note ? String(dbg.note) : '';
  if (!st && typeof c.spec.status === 'function') { try { st = String(c.spec.status(t.id) || ''); } catch { } }
  return st;
}
// "AI DECISIONS" panel: per AI the keys it is holding this frame, the action in words, how many
// times it pressed fire this round and how long act() takes. Toggle with the V key.
function renderDecisions(x, y, w, tanks) {
  const rowH = Math.min(52, Math.floor((TOT_Y - 12 - y - 22) / tanks.length));
  uiText('AI DECISIONS', x + 12, y, 11, MUTED, 'left', 'alphabetic', 'bold');
  uiText('V: hide', x + w - 14, y, 9, MUTED, 'right');
  tanks.forEach((t, i) => {
    const ry = y + 12 + i * rowH, c = t.ctrl, k = c.cur, col = playerColor(t.id);
    ctx.globalAlpha = t.alive ? 1 : 0.35;
    uiText(G.names[t.id], x + 12, ry + 14, 12, nameColor(col), 'left', 'alphabetic', '600');
    // key caps
    const caps = [['▲', k.up], ['▼', k.down], ['◀', k.left], ['▶', k.right], ['FIRE', k.fire || (c.lastFireT != null && R.time - c.lastFireT < 0.15)]];
    let cx = x + 150;
    for (const [label, on] of caps) {
      const bw = label === 'FIRE' ? 34 : 18;
      ctx.fillStyle = on ? (label === 'FIRE' ? '#e0452b' : rgbOf(col)) : '#eee';
      ctx.fillRect(cx, ry + 2, bw, 16);
      ctx.strokeStyle = '#bbb'; ctx.lineWidth = 1; ctx.strokeRect(cx + 0.5, ry + 2.5, bw - 1, 15);
      uiText(label, cx + bw / 2, ry + 14, label === 'FIRE' ? 8 : 9, on ? '#fff' : '#999', 'center', 'alphabetic', '700');
      cx += bw + 3;
    }
    // second line: action in words, fire presses, timing
    // (skipped when 7–8 AIs leave too little room: then each AI gets one line, name + keys)
    if (rowH >= 34) {
      uiText(actionText(t), x + 12, ry + 32, 10, INK);
      const ms = c.ms != null ? `${c.ms.toFixed(2)}ms` : '—';
      uiText(`开火 ${c.firePresses || 0}次 · ${ms}${c.errors ? ` · 错误${c.errors}` : ''}`, x + w - 14, ry + 32, 9, MUTED, 'right');
    }
    const st = aiNote(t);
    if (st && rowH >= 44) uiText(`💭 ${st.length > 40 ? st.slice(0, 39) + '…' : st}`, x + 12, ry + 45, 9, MUTED);
    ctx.globalAlpha = 1;
  });
}

function renderTotals() {
  const y0 = TOT_Y, ids = players();
  ctx.fillStyle = '#fff'; ctx.fillRect(0, y0, CANVAS_W, VH - y0);
  uiText('MATCH TOTAL', 20, y0 + 24, 9, MUTED, 'left', 'alphabetic', 'bold');
  const range = G.history.length ? `GAMES 1-${G.history.length}` : 'GAMES —';
  uiText(range, 20, y0 + 37, 9, MUTED, 'left', 'alphabetic', 'bold');
  const slot = (CANVAS_W - 150) / ids.length;
  ids.forEach((id, i) => {
    const cx = 150 + slot * i + slot / 2;
    drawTankIcon(cx - 42, y0 + 22, 50, 29, playerColor(id), 0);
    uiText(String(G.scores[id]), cx + 30, y0 + 34, 26, INK, 'right', 'alphabetic', 'bold');
    uiText(G.names[id], cx - 12, y0 + 52, 13, nameColor(playerColor(id)), 'center', 'alphabetic', '600');
  });
}

function renderPlay() {
  renderHeader();
  renderKillFeed();
  renderBoard();
  renderScorePanel();
  renderTotals();
  if (G.paused) renderPause();
}

function renderPause() {
  ctx.save();
  ctx.fillStyle = 'rgba(255,255,255,0.6)'; ctx.fillRect(0, 0, CANVAS_W, VH);
  ctx.translate(MENU_OX, MENU_OY); ctx.scale(MENU_S, MENU_S);
  ctx.fillStyle = '#fff'; ctx.strokeStyle = '#ccc'; ctx.lineWidth = 1.5;
  rrect(W / 2 - 280, 300, 560, 150 + R.tanks.length * 22, 12); ctx.fill(); ctx.stroke();
  uiText('PAUSED', W / 2, 370, 34, INK, 'center', 'alphabetic', 'bold');
  text('Paused — Shift+P to resume, Esc for menu, [ ] slow motion', W / 2, 420, 14, 'rgb(60,60,60)', 'center');
  let y = 460;
  for (const t of R.tanks) {
    const k = G.stats.kills[t.id], d = G.stats.deaths[t.id];
    text(`${G.names[t.id]}   Kills: ${k}   Deaths: ${d}   KD: ${d ? Math.round(k / d * 100) / 100 : k}`, W / 2, y, 11, 'rgb(60,60,60)', 'center');
    y += 22;
  }
  ctx.restore();
}

function renderResults() {
  renderPlay();
  ctx.fillStyle = 'rgba(255,255,255,0.88)';
  ctx.fillRect(0, 0, CANVAS_W, VH);
  ctx.save();
  const rs = Math.min(1, CANVAS_W / W, VH / 700);   // the results table is laid out in a 965×700 frame
  ctx.translate((CANVAS_W - W * rs) / 2, (VH - 700 * rs) / 2); ctx.scale(rs, rs);
  const ids = players().sort((p, q) => G.scores[q] - G.scores[p] || G.stats.kills[q] - G.stats.kills[p]);
  uiText('MATCH OVER', W / 2, 150, 40, INK, 'center', 'alphabetic', 'bold');
  const top = G.scores[ids[0]], tied = ids.filter(id => G.scores[id] === top);
  if (G.teams) {                         // 1-vs-many: side 1 (seat 1) against side 2
    const a = G.scores[1], b = G.scores[2];
    uiText(a === b ? `Tie ${a} : ${b}` : `${a > b ? G.teamLabel[1] : G.teamLabel[2]} wins the match  ${a} : ${b}`, W / 2, 190, 18,
      a === b ? MUTED : nameColor(playerColor(a > b ? 1 : 2)), 'center', 'alphabetic', '600');
  } else
  uiText(tied.length > 1 ? 'Tie on wins' : `${G.names[ids[0]]} wins the match`, W / 2, 190, 18,
    tied.length > 1 ? MUTED : nameColor(playerColor(ids[0])), 'center', 'alphabetic', '600');
  uiText('WINS', 600, 250, 11, MUTED, 'right', 'alphabetic', 'bold');
  uiText('KILLS', 680, 250, 11, MUTED, 'right', 'alphabetic', 'bold');
  uiText('DEATHS', 770, 250, 11, MUTED, 'right', 'alphabetic', 'bold');
  ids.forEach((id, i) => {
    const y = 290 + i * 46;
    uiText(`${i + 1}`, 210, y, 20, MUTED, 'right', 'alphabetic', 'bold');
    drawTankIcon(260, y - 7, 50, 29, playerColor(id), 0);
    uiText(G.names[id], 300, y, 20, nameColor(playerColor(id)), 'left', 'alphabetic', '600');
    uiText(String(G.scores[id]), 600, y, 22, INK, 'right', 'alphabetic', 'bold');
    uiText(String(G.stats.kills[id]), 680, y, 18, INK, 'right');
    uiText(String(G.stats.deaths[id]), 770, y, 18, INK, 'right');
  });
  uiText(`${G.history.length} games · draws ${G.history.filter(g => !g.winner).length}`, W / 2, 520, 13, MUTED, 'center');
  uiText('Enter: rematch     Esc: menu', W / 2, 570, 15, INK, 'center', 'alphabetic', '600');
  ctx.restore();
}

// 1–8 Player, spread evenly
// single centered start button on the title screen: opens the unified match setup lobby (versus.html)
const VS_BUTTON = { x: W / 2 - 120, y: 465, w: 240, h: 54 };
function renderVsButton() {
  const b = VS_BUTTON, hot = G.vsHover;
  ctx.save();
  ctx.fillStyle = hot ? '#1f5f23' : '#2e7d32';
  ctx.beginPath(); ctx.roundRect ? ctx.roundRect(b.x, b.y, b.w, b.h, 12) : ctx.rect(b.x, b.y, b.w, b.h); ctx.fill();
  ctx.restore();
  uiText('开始对战  ▶', b.x + b.w / 2, b.y + 34, hot ? 22 : 21, '#fff', 'center', 'alphabetic', 'bold');
}
const MENU_ITEMS = SLOTS.map((n, i) => [W * (i + 0.5) / MAX_PLAYERS, 449, n]);
const MENU_HIT = Math.min(90, W / MAX_PLAYERS / 2 - 2);
function renderTitle(sub) {
  uiText('LLM TANK ARENA', W / 2, 155, 52, INK, 'center', 'alphabetic', 'bold');
  uiText(sub, W / 2, 198, 17, MUTED, 'center');
}
function renderMenu() {
  renderTitle('大模型坦克擂台 · 每辆坦克都由一个大模型写的 AI 驾驶');
  const cols = contestants().map(n => AI_TANK_COLOR[n]).filter(Boolean);
  for (let i = 0; i < MAX_PLAYERS; i++) {
    const k = i - (MAX_PLAYERS - 1) / 2;
    ctx.save(); ctx.translate(W / 2 + k * 100, 330); ctx.scale(2.2, 2.2); ctx.rotate((-90 + k * 8) * DEG);
    drawTankBody(cols[i] || COLORS[i + 1], 'Default', 0);
    ctx.restore();
  }
  renderVsButton();
  text('比赛结果只反映这些 AI 在本游戏里的表现，不代表大语言模型综合能力。', W / 2, 595, 10, 'rgb(110,110,110)', 'center');
  text(`作者抖音号：${DOUYIN}`, W / 2, 617, 11, 'rgb(90,90,90)', 'center');
}
const KEYNAME = { 37: '←', 38: '↑', 39: '→', 40: '↓', 96: '0', 100: '4', 101: '5', 102: '6', 104: '8', 17: 'Ctrl' };
const keyName = c => KEYNAME[c] || String.fromCharCode(c);
const ROUND_OPTIONS = [10, 20, 50, 0];      // 0 = endless
function roundButtons() {
  return ROUND_OPTIONS.map((n, i) => ({ n, x: 380 + i * 62, y: 520, w: 54, h: 28 }));
}
const allReady = () => Object.keys(G.ready).length >= G.mode;
const startButton = () => ({ x: W - 175, y: 566, w: 150, h: 44 });
const CONTROLS_IMPORT_BOX = { x: W - 175, y: 516, w: 150, h: 34 };
function powerupButtons() {
  return [true, false].map((on, i) => ({ on, x: 426 + i * 62, y: 578, w: 54, h: 24 }));
}
// "Map 9×9 / Wide" (added): the classic square board or the wide 9×5 one
function mapButtons() {
  return [false, true].map((wide, i) => ({ wide, x: 150 + i * 72, y: 520, w: 66, h: 28 }));
}
// "AI decisions ON/OFF" (the panel + board arrows), left of the powerups toggle
function decisionButtons() {
  return [true, false].map((on, i) => ({ on, x: 170 + i * 62, y: 578, w: 54, h: 24 }));
}
// the "Human / AI" selector under each name box, and the input-scheme box above the swatch
const ctrlBox = it => ({ x: it.x, y: it.y + it.h + 5, w: it.w, h: 20 });
const schemeBox = it => ({ x: it.x, y: 294, w: it.w, h: 22 });
// next scheme for a human seat; a scheme another human seat of this match already uses is swapped over
function cycleScheme(id, step) {
  const ch = schemeChoices(id), next = ch[(ch.indexOf(G.inputs[id]) + step + ch.length) % ch.length];
  for (let o = 1; o <= Math.max(G.mode, 2); o++) if (o !== id && humanSeat(o) && !isAISlot(o) && G.inputs[o] === next) G.inputs[o] = G.inputs[id];
  G.inputs[id] = next;
}
// "N Player" setup page: one column per slot with a tank preview, its keys, a colour swatch, a name box
// and the Human/AI selector (seats 5–7 are AI-only, see SEAT_SCHEME).
function controlsLayout(mode) {
  if (!controlsLayout[mode]) {
    const n = Math.max(mode, 2), items = [], colW = Math.min(186, Math.floor((W - 8) / n)), x0 = (W - n * colW) / 2 + 4;
    for (let id = 1; id <= n; id++) {
      const x = x0 + (id - 1) * colW;
      items.push({ kind: 'swatch', player: id, x: x + 4, y: 335, w: 32, h: 25 });
      items.push({ kind: 'name', player: id, x, y: 370, w: colW - 8, h: 22 });
    }
    controlsLayout[mode] = items;
  }
  return controlsLayout[mode];
}
// contestant AIs in seat order (chaser, the example bot, only fills in when there are too few)
const CONTEST_ORDER = ['claude', 'chatgpt', 'gemini', 'deepseek', 'doubao', 'grok', 'sonnet5.5', 'qwen', 'fable'];
const contestants = () => {
  const n = aiNames().filter(a => a !== 'chaser');
  const rank = a => (CONTEST_ORDER.includes(a) ? CONTEST_ORDER.indexOf(a) : 99);
  return [...n.sort((a, b) => rank(a) - rank(b)), ...aiNames().filter(a => a === 'chaser')];
};
// an AI for a keyless slot: preferably one no other seat in this mode is using yet
const defaultAI = (id = 0, n = MAX_PLAYERS) => {
  const used = new Set(SLOTS.filter(s => s !== id && s <= n).map(s => G.controllers[s]));
  const c = contestants();
  return c.find(a => !used.has(a)) || c[0] || 'human';
};
// the default line-up (added): every seat a different AI — the page opens on this 6-AI match
function aiLineup(n) {
  const c = contestants();
  if (!c.length) return false;
  for (let id = 1; id <= n; id++) setController(id, c[(id - 1) % c.length]);
  return true;
}
const isAISlot = id => G.controllers[id] !== 'human' && !!CONTROLLERS[G.controllers[id]];
// display names for registered AIs (the registered id stays the same for URLs and the tournament scripts)
const AI_LABEL = { claude: 'Opus 5.5', chatgpt: '6.2 Astra', gemini: 'Gemini v4 Hyd', deepseek: 'Deepseekv4.1f', doubao: 'Doubao 2.1', grok: 'Grok 4.7', 'sonnet5.5': 'Sonnet 5.5', qwen: 'Qwen', fable: 'Fable 5.2', fablev2: 'Fable v2' };
const aiLabel = name => AI_LABEL[name] || name;
const aiName = (name, id) => aiLabel(name);   // no seat-number suffix (removed on request)
// default tank colour per AI, taken from each vendor's logo (UserR/G/B percent, like COLORS)
const AI_TANK_COLOR = {
  claude:   [85, 47, 34],   // Claude terracotta  #D97757
  chatgpt:  [100, 100, 100], // ChatGPT white     #FFFFFF (current monochrome logo)
  gemini:   [57, 47, 78],   // Gemini violet      #9177C7 (middle of the blue→purple gradient)
  deepseek: [30, 42, 100],  // DeepSeek blue      #4D6BFE
  doubao:   [94, 31, 60],   // Doubao pink        #F04F99
  grok:     [12, 12, 12],   // Grok black         #1F1F1F
  'sonnet5.5': [91, 69, 48], // Sonnet apricot  #E8B07A (lighter than Opus so the two Anthropic tanks differ)
  qwen:     [48, 25, 89],   // Qwen violet      #7B3FE3 (deeper than Gemini's lavender)
  fablev2:  [18, 72, 80],   // Fable v2 cyan
  fable:    [12, 65, 53],   // Fable teal       #1FA687 (a hue no other AI uses)
};
const sameColor = (a, b) => !!a && !!b && a.every((v, i) => Math.abs(v - b[i]) < 0.5);
function setController(id, name) {
  const prev = G.controllers[id];
  G.controllers[id] = name;
  // the seat takes the AI's logo colour; leaving an AI restores the seat colour unless the user picked one
  if (AI_TANK_COLOR[name]) G.colors[id] = [...AI_TANK_COLOR[name]];
  else if (AI_TANK_COLOR[prev] && sameColor(G.colors[id], AI_TANK_COLOR[prev])) G.colors[id] = [...COLORS[id]];
  // an untouched default name follows the controller ("Player 2" → "chaser" → "Player 2")
  if (G.names[id] === `Player ${id}` || G.names[id] === aiName(prev, id)) G.names[id] = name === 'human' ? `Player ${id}` : aiName(name, id);
}
function chooseController(id, name) {
  setController(id, name);
  G.ready[id] = true;
}
// dropdown under a slot's Human/AI box: Human + every registered AI
const CTRL_ROW = 22;
function ctrlMenuRows() {
  const m = G.ctrlMenu;
  if (!m) return [];
  // 1 player: seat 1 is the human, seat 2 any contest AI (not the example bot)
  const names = G.mode === 1 ? (m.player === 1 ? ['human'] : aiNames().filter(n => n !== 'chaser'))
    : [...(humanSeat(m.player) ? ['human'] : []), ...aiNames()];
  const pad = 12;
  const maxDown = Math.max(1, Math.floor((H - pad - m.y) / CTRL_ROW));
  const maxFull = Math.max(1, Math.floor((H - pad * 2) / CTRL_ROW));
  const colW = Math.max(m.w, 126);
  // If the list fits below the trigger, open downward; otherwise flip upward or split into columns so nothing clips off-canvas.
  if (names.length <= maxDown) {
    const x = clamp(m.x, pad, W - pad - colW);
    return names.map((name, i) => ({ name, x, y: m.y + i * CTRL_ROW, w: colW, h: CTRL_ROW }));
  }
  const cols = names.length <= maxFull ? 1 : Math.ceil(names.length / maxFull);
  const perCol = Math.ceil(names.length / cols);
  const totalW = cols * colW, totalH = perCol * CTRL_ROW;
  const x0 = clamp(m.x, pad, W - pad - totalW);
  const y0 = clamp(m.y - totalH - 20, pad, H - pad - totalH);
  return names.map((name, i) => ({
    name,
    x: x0 + Math.floor(i / perCol) * colW,
    y: y0 + (i % perCol) * CTRL_ROW,
    w: colW,
    h: CTRL_ROW,
  }));
}
function renderCtrlMenu() {
  const rows = ctrlMenuRows();
  if (!rows.length) return;
  const m = G.ctrlMenu;
  const x0 = Math.min(...rows.map(r => r.x)), y0 = Math.min(...rows.map(r => r.y));
  const x1 = Math.max(...rows.map(r => r.x + r.w)), y1 = Math.max(...rows.map(r => r.y + r.h));
  const bw = x1 - x0, bh = y1 - y0;
  ctx.fillStyle = 'rgba(0,0,0,0.18)'; ctx.fillRect(x0 + 3, y0 + 3, bw, bh);
  ctx.fillStyle = '#fff'; ctx.fillRect(x0, y0, bw, bh);
  for (const r of rows) {
    const cur = G.controllers[m.player] === r.name, hover = G.ctrlHover === r.name;
    ctx.fillStyle = cur ? 'rgb(60,60,60)' : hover ? '#e8e8e8' : '#fff';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    text(r.name === 'human' ? 'Human' : `AI: ${aiLabel(r.name)}`, r.x + 10, r.y + r.h / 2, 11, cur ? '#fff' : 'rgb(40,40,40)', 'left', 'middle');
  }
  ctx.strokeStyle = 'rgb(120,120,120)'; ctx.lineWidth = 1; ctx.strokeRect(x0 + 0.5, y0 + 0.5, bw - 1, bh - 1);
}
// setup page: tank previews, keys, name boxes, colour swatches, Human/AI selectors and match options
function renderControls() {
  uiText(G.mode === 1 ? `YOU VS ${String(G.names[2]).toUpperCase()}` : `${G.mode}-PLAYER MATCH`, W / 2, 110, 34, INK, 'center', 'alphabetic', 'bold');
  for (const it of controlsLayout(G.mode)) {
    if (it.kind !== 'name') continue;
    const cx = it.x + it.w / 2, col = playerColor(it.player);
    ctx.save(); ctx.translate(cx, 240); ctx.scale(2.2, 2.2); ctx.rotate(-90 * DEG);
    drawTankBody(col, 'Default', 0);
    ctx.restore();
    if (isAISlot(it.player)) { text('AI', cx, 305, 10, 'rgb(90,90,90)', 'center', 'middle'); continue; }
    const b = schemeBox(it);                           // human: click to switch arrows / WASD / mouse
    ctx.fillStyle = '#fff'; ctx.fillRect(b.x, b.y, b.w, b.h);
    ctx.strokeStyle = nameColor(col); ctx.lineWidth = 1.5; ctx.strokeRect(b.x + 0.75, b.y + 0.75, b.w - 1.5, b.h - 1.5);
    text(`◀  ${twinScheme(it.player) ? 'Arrows / WASD' : SCHEMES[G.inputs[it.player]].label}  ▶`, cx, b.y + b.h / 2, 10, 'rgb(40,40,40)', 'center', 'middle');
    if (G.inputs[it.player] === 'mouse') text('aim with the pointer · click to fire', cx, b.y + b.h + 10, 8, MUTED, 'center', 'middle');
  }
  for (const it of controlsLayout(G.mode)) {
    const ready = !!G.ready[it.player], col = playerColor(it.player);
    ctx.globalAlpha = isAISlot(it.player) && it.kind !== 'name' && it.kind !== 'swatch' ? 0.2 : 1;
    if (it.kind === 'name') {
      ctx.fillStyle = '#fff'; ctx.fillRect(it.x, it.y, it.w, it.h);
      ctx.strokeStyle = '#999'; ctx.lineWidth = 1; ctx.strokeRect(it.x + 0.5, it.y + 0.5, it.w - 1, it.h - 1);
      text(G.names[it.player], it.x + it.w / 2, it.y + it.h / 2, 11, nameColor(col), 'center', 'middle');
    } else if (it.kind === 'swatch') {
      ctx.fillStyle = '#eee'; ctx.fillRect(it.x - 2, it.y - 2, it.w + 4, it.h + 4);
      ctx.strokeStyle = '#888'; ctx.strokeRect(it.x - 1.5, it.y - 1.5, it.w + 3, it.h + 3);
      ctx.fillStyle = rgbOf(col); ctx.fillRect(it.x, it.y, it.w, it.h);
    }
    ctx.globalAlpha = 1;
    if (it.kind === 'name') {
      const b = ctrlBox(it), ai = isAISlot(it.player);
      ctx.fillStyle = ai ? 'rgb(60,60,60)' : '#f4f4f4'; ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.strokeStyle = 'rgb(150,150,150)'; ctx.strokeRect(b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1);
      const label = ai ? `${b.w > 130 ? 'AI: ' : ''}${aiLabel(G.controllers[it.player])}` : 'Human';
      const maxLabelW = b.w - 22;
      let sz = 10;
      for (; sz > 7.5; sz -= 0.5) {
        ctx.font = `${sz}px ${UI}`;
        const m = ctx.measureText(label);
        if (!m || m.width <= maxLabelW) break;
      }
      text(label, b.x + (b.w - 16) / 2 + 2, b.y + b.h / 2, sz, ai ? '#fff' : 'rgb(60,60,60)', 'center', 'middle');
      text('▼', b.x + b.w - 9, b.y + b.h / 2, 8.5, ai ? '#fff' : 'rgb(120,120,120)', 'center', 'middle');
    }
  }
  text('Click START or press Enter', W / 2, 452, 16, 'rgb(60,60,60)', 'center');
  text(aiNames().length ? 'click a name or colour to change it · click Human/AI to switch who drives' : 'click a name or colour to change it', W / 2, 476, 10, 'rgb(110,110,110)', 'center');
  text('Rounds per match', W / 2, 505, 11, 'rgb(60,60,60)', 'center');
  for (const bt of roundButtons()) {
    const on = G.matchRounds === bt.n;
    ctx.fillStyle = on ? 'rgb(60,60,60)' : '#fff'; ctx.fillRect(bt.x, bt.y, bt.w, bt.h);
    ctx.strokeStyle = 'rgb(60,60,60)'; ctx.strokeRect(bt.x + 0.5, bt.y + 0.5, bt.w - 1, bt.h - 1);
    text(bt.n ? String(bt.n) : '∞', bt.x + bt.w / 2, bt.y + bt.h / 2, 12, on ? '#fff' : 'rgb(60,60,60)', 'center', 'middle');
  }
  text('Powerups', W / 2, 563, 11, 'rgb(60,60,60)', 'center');
  for (const bt of powerupButtons()) {
    const on = G.powerupsOn === bt.on;
    ctx.fillStyle = on ? 'rgb(60,60,60)' : '#fff'; ctx.fillRect(bt.x, bt.y, bt.w, bt.h);
    ctx.strokeStyle = 'rgb(60,60,60)'; ctx.strokeRect(bt.x + 0.5, bt.y + 0.5, bt.w - 1, bt.h - 1);
    text(bt.on ? 'ON' : 'OFF', bt.x + bt.w / 2, bt.y + bt.h / 2, 12, on ? '#fff' : 'rgb(60,60,60)', 'center', 'middle');
  }
  text('Map', 150 + 69, 505, 11, 'rgb(60,60,60)', 'center');
  for (const bt of mapButtons()) {
    const on = !!G.wide === bt.wide;
    ctx.fillStyle = on ? 'rgb(60,60,60)' : '#fff'; ctx.fillRect(bt.x, bt.y, bt.w, bt.h);
    ctx.strokeStyle = 'rgb(60,60,60)'; ctx.strokeRect(bt.x + 0.5, bt.y + 0.5, bt.w - 1, bt.h - 1);
    text(bt.wide ? 'Wide 9×5' : '9×9', bt.x + bt.w / 2, bt.y + bt.h / 2, 12, on ? '#fff' : 'rgb(60,60,60)', 'center', 'middle');
  }
  text('AI decisions', 170 + 58, 563, 11, 'rgb(60,60,60)', 'center');
  for (const bt of decisionButtons()) {
    const on = G.showDecisions === bt.on;
    ctx.fillStyle = on ? 'rgb(60,60,60)' : '#fff'; ctx.fillRect(bt.x, bt.y, bt.w, bt.h);
    ctx.strokeStyle = 'rgb(60,60,60)'; ctx.strokeRect(bt.x + 0.5, bt.y + 0.5, bt.w - 1, bt.h - 1);
    text(bt.on ? 'ON' : 'OFF', bt.x + bt.w / 2, bt.y + bt.h / 2, 12, on ? '#fff' : 'rgb(60,60,60)', 'center', 'middle');
  }
  text('Esc: back', 12, 615, 11, 'rgb(60,60,60)');
  text(`抖音号 ${DOUYIN}`, 12, 635, 10, 'rgb(110,110,110)');
  // START: the match only begins on this confirm (click or Enter), once every slot is ready
  const sb = startButton(), on = allReady();
  ctx.fillStyle = on ? 'rgb(40,140,60)' : 'rgb(215,215,215)'; ctx.fillRect(sb.x, sb.y, sb.w, sb.h);
  ctx.strokeStyle = on ? 'rgb(25,95,40)' : 'rgb(170,170,170)'; ctx.lineWidth = 1.5; ctx.strokeRect(sb.x + 0.75, sb.y + 0.75, sb.w - 1.5, sb.h - 1.5);
  text('START', sb.x + sb.w / 2, sb.y + sb.h / 2 - 5, 17, on ? '#fff' : 'rgb(150,150,150)', 'center', 'middle');
  text('Enter', sb.x + sb.w / 2, sb.y + sb.h / 2 + 12, 9, on ? 'rgba(255,255,255,0.85)' : 'rgb(160,160,160)', 'center', 'middle');
  renderCtrlMenu();
}

// ───────────────────────────── screens & input ─────────────────────────────
function goMenu() { applyLayout(false); G.screen = 'menu'; G.menuSel = -1; G.ctrlMenu = null; if (G.onMenu) G.onMenu(); }
function resetMatch() {
  G.scores = perSlot(0);
  G.stats = { kills: perSlot(0), deaths: perSlot(0) };
  G.roundNo = 0; G.history = [];
  G.rankPos = {}; G.rankUp = {};
}
function chooseMode(n) {
  G.mode = n;
  resetMatch();
  if (n >= 2) aiLineup(n);              // every seat starts as a different contest AI; switch seats to human on the setup page
  for (let id = 1; id <= n; id++) if (!humanSeat(id) && !isAISlot(id)) setController(id, defaultAI(id, n));   // seats 5–7 are AI-only
  if (n === 1) {                        // 1 player: you against one contest AI (any but the example bot)
    setController(1, 'human');
    if (!isAISlot(2) || G.controllers[2] === 'chaser') setController(2, contestants().find(a => a !== 'chaser') || 'chaser');
  }
  if (!G.namesEdited) G.names = perSlot(i => `Player ${i}`);
  if (!G.namesEdited) for (const id of SLOTS) if (isAISlot(id)) G.names[id] = aiName(G.controllers[id], id);
  enterControls();
}
function enterControls() {
  applyLayout(false);
  G.ctrlMenu = null;
  G.screen = 'controls'; G.ready = {};
  for (let id = 1; id <= Math.max(G.mode, 2); id++) G.ready[id] = true;
}
function startGame() { applyLayout(G.wide); G.screen = 'play'; G.paused = false; resetMatch(); startRound(); }

function editName(id) {
  if (typeof window === 'undefined' || !window.prompt) return;
  const v = window.prompt(`Name for player ${id}`, G.names[id]);
  if (v && v.trim()) { G.names[id] = v.trim().slice(0, 14); G.namesEdited = true; }
}
function editColor(id) {
  if (typeof document === 'undefined') return;
  const inp = document.createElement('input');
  inp.type = 'color';
  inp.value = '#' + G.colors[id].map(v => Math.round(v * 2.55).toString(16).padStart(2, '0')).join('');
  inp.addEventListener('input', () => {
    const hex = inp.value.slice(1);
    G.colors[id] = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 2.55);
  });
  inp.click();
}
const inBox = (x, y, it) => x >= it.x && x <= it.x + it.w && y >= it.y && y <= it.y + it.h;
function handleClick(x, y) {
  x = (x - MENU_OX) / MENU_S;             // menus use 965×644 layout coordinates
  const my = (y - MENU_OY) / MENU_S;
  if (G.screen === 'menu') {
    if (inBox(x, my, VS_BUTTON)) { if (typeof location !== 'undefined') location.href = 'versus.html'; return; }
  } else if (G.screen === 'controls') {
    if (G.ctrlMenu) {                     // an open dropdown takes the click
      const row = ctrlMenuRows().find(r => inBox(x, my, r));
      if (row) chooseController(G.ctrlMenu.player, row.name);
      G.ctrlMenu = null;
      return;
    }
    for (const it of controlsLayout(G.mode)) {
      if (it.kind === 'name' && inBox(x, my, it)) editName(it.player);
      if (it.kind === 'swatch' && inBox(x, my, { x: it.x - 2, y: it.y - 2, w: it.w + 4, h: it.h + 4 })) editColor(it.player);
    }
    if (inBox(x, my, startButton()) && allReady()) { startGame(); return; }
    for (const bt of roundButtons()) if (inBox(x, my, bt)) G.matchRounds = bt.n;
    for (const bt of powerupButtons()) if (inBox(x, my, bt)) G.powerupsOn = bt.on;
    for (const bt of decisionButtons()) if (inBox(x, my, bt)) G.showDecisions = bt.on;
    for (const bt of mapButtons()) if (inBox(x, my, bt)) G.wide = bt.wide;
    for (const it of controlsLayout(G.mode)) {
      const b = ctrlBox(it);
      if (it.kind === 'name' && inBox(x, my, b)) G.ctrlMenu = { player: it.player, x: b.x, y: b.y + b.h, w: b.w };
      if (it.kind === 'name' && !isAISlot(it.player) && humanSeat(it.player) && inBox(x, my, schemeBox(it))) {
        const sb = schemeBox(it);
        cycleScheme(it.player, x < sb.x + sb.w / 3 ? -1 : 1);
      }
    }
  }
}
function handleHover(x, y) {
  x = (x - MENU_OX) / MENU_S;
  const my = (y - MENU_OY) / MENU_S;
  G.menuSel = -1;
  const vsHot = G.screen === 'menu' && inBox(x, my, VS_BUTTON);
  if (vsHot && !G.vsHover) play('hover');
  G.vsHover = vsHot;
  if (typeof document !== 'undefined' && document.getElementById) {
    const cv = document.getElementById('game');
    if (cv) cv.style.cursor = vsHot ? 'pointer' : '';
  }
  const row = G.screen === 'controls' ? ctrlMenuRows().find(r => inBox(x, my, r)) : null;
  G.ctrlHover = row ? row.name : null;
}

const SPEEDS = [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.25, 0.1];   // playback speeds for watching (keys [ and ])
function frame(dt) {
  G.time += dt;
  if (G.screen === 'menu') {
    if (G.keysPressed[13] && !G.onMenu && typeof location !== 'undefined') location.href = 'versus.html';
  } else if (G.screen === 'controls') {
    // the match waits for START / Enter once everyone is ready
    if (allReady() && G.keysPressed[13] && !G.ctrlMenu) startGame();
  } else if (G.screen === 'play') {
    if (G.keysPressed[80] && G.keys[16]) G.paused = !G.paused;  // Shift+P
    if (G.keysPressed[86]) G.showDecisions = !G.showDecisions;   // V: AI decisions panel
    // slow motion: [ / - slower, ] / = faster (1× … 0.5×, 0.25×, 0.1×)
    if (G.keysPressed[219] || G.keysPressed[189]) G.speedIdx = Math.min(SPEEDS.length - 1, (G.speedIdx || 0) + 1);
    if (G.keysPressed[221] || G.keysPressed[187]) G.speedIdx = Math.max(0, (G.speedIdx || 0) - 1);
    const speed = SPEEDS[G.speedIdx || 0];
    if (G.paused) { }
    else if (speed === 1) update(Math.min(dt, 1 / 30));
    else {
      // slowed down, the game still steps in whole 1/60 s frames (fewer of them per second), so the AIs see
      // exactly the frames they would at full speed; key presses made between two steps are kept for the next one
      G.slowAcc = Math.min((G.slowAcc || 0) + dt * speed, 1 / 30);
      G.slowPressed = Object.assign(G.slowPressed || {}, G.keysPressed);
      G.slowReleased = Object.assign(G.slowReleased || {}, G.keysReleased);
      while (G.slowAcc >= 1 / 60) {
        G.slowAcc -= 1 / 60;
        G.keysPressed = G.slowPressed; G.keysReleased = G.slowReleased;
        G.slowPressed = {}; G.slowReleased = {};
        update(1 / 60);
      }
    }
  } else if (G.screen === 'results') {
    if (G.keysPressed[13] && G.time - G.resultsAt > 0.5) startGame();   // Enter: rematch
  }
  if (G.keysPressed[27]) { if (G.ctrlMenu) G.ctrlMenu = null; else if (G.screen !== 'menu') goMenu(); }
  G.keysPressed = {}; G.keysReleased = {};
}
let RS = 1;          // backing-store pixels per game unit (window scale × devicePixelRatio), set by fit()
function render() {
  if (!ctx) return;
  ctx.setTransform(RS, 0, 0, RS, 0, 0);
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, CANVAS_W, VH);
  if (G.screen === 'play') return renderPlay();
  if (G.screen === 'results') return renderResults();
  ctx.translate(MENU_OX, MENU_OY);
  ctx.scale(MENU_S, MENU_S);
  if (G.screen === 'loading') text('Loading…', W / 2, H / 2, 24, 'rgb(60,60,60)', 'center', 'middle');
  else if (G.screen === 'menu') renderMenu();
  else if (G.screen === 'controls') renderControls();
}

// ───────────────────────────── audio ─────────────────────────────
// every effect is synthesised: [wave, start Hz, end Hz, seconds, volume] tones and filtered noise
let audioCtx = null, noiseBuf = null;
const SFX = {
  shot:   [['square', 760, 190, 0.06, 0.035]],
  heavy:  [['square', 300, 70, 0.16, 0.05]],
  homing: [['sawtooth', 220, 640, 0.35, 0.025]],
  rc:     [['sawtooth', 160, 330, 0.45, 0.025]],
  ray:    [['sine', 1400, 120, 1.1, 0.05], ['square', 700, 60, 1.1, 0.012]],
  boom:   [['noise', 900, 120, 0.5, 0.22], ['sine', 120, 40, 0.35, 0.12]],
  point:  [['triangle', 660, 660, 0.08, 0.05], ['triangle', 990, 990, 0.12, 0.05, 0.08]],
  hover:  [['sine', 1500, 1500, 0.03, 0.015]],
};
function play(name) {
  if (!audioCtx || !SFX[name]) return;
  const now = audioCtx.currentTime;
  for (const [wave, f0, f1, dur, vol, delay = 0] of SFX[name]) {
    const t0 = now + delay, gain = audioCtx.createGain();
    gain.gain.setValueAtTime(vol, t0);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    gain.connect(audioCtx.destination);
    let src;
    if (wave === 'noise') {
      src = audioCtx.createBufferSource(); src.buffer = noiseBuf;
      const lp = audioCtx.createBiquadFilter(); lp.type = 'lowpass';
      lp.frequency.setValueAtTime(f0, t0); lp.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
      src.connect(lp); lp.connect(gain);
    } else {
      src = audioCtx.createOscillator(); src.type = wave;
      src.frequency.setValueAtTime(f0, t0); src.frequency.exponentialRampToValueAtTime(f1, t0 + dur);
      src.connect(gain);
    }
    src.start(t0); src.stop(t0 + dur + 0.02);
  }
}
function initAudio() {
  try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return; }
  noiseBuf = audioCtx.createBuffer(1, audioCtx.sampleRate, audioCtx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;   // before any seeded match, so harmless
}

// ───────────────────────────── boot ─────────────────────────────
function boot() {
  const canvas = document.getElementById('game');
  ctx = canvas.getContext('2d');
  // draw at the real screen resolution instead of stretching a 965×700 bitmap:
  // the canvas backing store follows the on-screen size × devicePixelRatio, and render() scales by RS
  const fit = () => {
    const vv = window.visualViewport;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const pad = Math.min(vw, vh) >= 600 ? 6 : 0;
    const availW = Math.max(160, vw - pad * 2);
    const availH = Math.max(160, vh - pad * 2);
    const s = Math.min(availW / CANVAS_W, availH / VH);
    canvas.style.width = Math.floor(CANVAS_W * s) + 'px';
    canvas.style.height = Math.floor(VH * s) + 'px';
    RS = Math.min(4, s * (window.devicePixelRatio || 1));
    canvas.width = Math.round(CANVAS_W * RS); canvas.height = Math.round(VH * RS);
    render();
    window.dispatchEvent(new Event('tt-layout'));
  };
  window.addEventListener('resize', fit);
  window.addEventListener('orientationchange', fit);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', fit);
  onLayout = fit; fit();
  const toGame = e => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * CANVAS_W / r.width, (e.clientY - r.top) * VH / r.height]; };
  const toBoard = e => { const [x, y] = toGame(e); G.mouse.x = x - PLAY_OX; G.mouse.y = y - PLAY_OY; G.mouse.seen = true; };
  canvas.addEventListener('mousemove', e => { handleHover(...toGame(e)); toBoard(e); });
  canvas.addEventListener('mousedown', e => { if (e.button === 0 && G.screen === 'play') { toBoard(e); G.mouse.down = true; G.mouse.click = true; } });
  window.addEventListener('mouseup', e => { if (e.button === 0) G.mouse.down = false; });
  canvas.addEventListener('contextmenu', e => { if (G.screen === 'play') e.preventDefault(); });
  canvas.addEventListener('click', e => { if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume(); handleClick(...toGame(e)); });
  window.addEventListener('keydown', e => {
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
    const kc = eventKey(e);
    if (!G.keys[kc]) G.keysPressed[kc] = true;
    G.keys[kc] = true;
    if ([32, 37, 38, 39, 40].includes(kc)) e.preventDefault();
  });
  window.addEventListener('keyup', e => { const kc = eventKey(e); G.keys[kc] = false; G.keysReleased[kc] = true; });
  window.addEventListener('blur', () => { G.keys = {}; });

  render();
  initAudio();
  goMenu();
  // URL options: ?mode=2 starts a match directly; &weapon=DeathRay gives it to every human;
  // &autofire=1 makes player 1 fire twice a second; &maze=N picks a maze (seed 1–1000)
  const q = new URLSearchParams(location.search);
  if (q.get('powerups') === '0') G.powerupsOn = false;
  if (q.get('decisions') === '0') G.showDecisions = false;
  if (q.get('map') === 'wide') G.wide = true;
  for (const part of (q.get('input') || '').split(',').filter(Boolean)) {   // &input=1:mouse,2:arrows
    const [id, sc] = part.split(':');
    if (humanSeat(+id) && SCHEMES[sc]) G.inputs[+id] = sc;
  }
  for (const part of (q.get('ai') || '').split(',').filter(Boolean)) {   // &ai=2:chaser,3:chaser
    const [id, name] = part.split(':');
    if (CONTROLLERS[name]) setController(+id, name);
  }
  if (q.get('controls')) chooseMode(clamp(+q.get('controls'), 2, MAX_PLAYERS));
  // with no URL options the page opens on the main menu
  if (q.get('mode')) {
    chooseMode(clamp(+q.get('mode') || 2, 1, MAX_PLAYERS));
    if (q.get('rounds')) G.matchRounds = +q.get('rounds');

    if (q.get('maze')) pickMaze.forced = +q.get('maze');
    startGame();
    const wpn = q.get('weapon');
    if (wpn) for (const t of R.tanks) if (!t.ctrl) { setWeapon(t, wpn); t.hudFrame = Math.max(0, POWERUP_WEAPON.indexOf(wpn)) + 1; }
    if (q.get('autofire')) setInterval(() => { if (R) fire(R.tanks[0]); }, 500);
  }
  let last = performance.now();
  const loop = now => { frame(Math.max(0, (now - last) / 1000)); last = now; render(); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById) {
  window.addEventListener('load', boot);
}

// exposed for the headless tools (tools/test.js, tools/tournament.js)
return {
  G, get R() { return R; }, set ctx(v) { ctx = v; }, pickMaze,
  genMaze, buildWalls, startRound, update, render, frame, fire, chooseMode, startGame, setWeapon,
  spawnPowerup, SCHEMES, BULLETS, POWERUP_WEAPON, tankById, renderPause, separateTanks, handleClick,
  get INNER() { return INNER; }, TILE, BX, BY, get MENU_OX() { return MENU_OX; }, get MENU_OY() { return MENU_OY; }, get MENU_S() { return MENU_S; },
  CONTROLS_IMPORT_BOX,
  get CANVAS_W() { return CANVAS_W; }, get VH() { return VH; }, get COLS() { return COLS; }, get ROWS() { return ROWS; }, get LAYOUT() { return LAYOUT; }, applyLayout,
  registerAI, observe, CONTROLLERS, aiLineup, setController, aiLabel, contestants, goMenu, respawnTank,
  get MAX_PLAYERS() { return MAX_PLAYERS; },
};
})();
if (typeof module !== 'undefined') module.exports = TT;
