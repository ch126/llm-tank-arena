/*
 * sonnet.js — 迷宫坦克 AI（注册名 'sonnet5.5'）
 *
 * 整体策略：
 *  1. 躲子弹（最高优先级）：把附近的子弹/导弹按墙面反弹模拟约 1.2 秒；对 9 种候选操作
 *     （前进/后退/停 × 左/右/不转）模拟自己车身轨迹，期望操作会被命中就换成代价最低的操作。
 *     自己的子弹同样计入；已布置的地雷当作静止危险物；追踪导弹额外加一条"直扑自己"的轨迹。
 *  2. 反弹瞄准：每 6 帧枚举 3° 间隔的发射角 + 直瞄预判角，射线追踪 0–2 次反弹（含墙面反射），
 *     只接受"先命中敌人、且不会先打中自己"的角度；开火前再对实际角度做一次实时追踪确认。
 *  3. 安全开火：炮口（转完、走完之后的位置）不能贴墙；限制自己在场子弹数和开火间隔；
 *     瞄准时原地不动，避免"开火后站着不动"以外的多余风险。
 *  4. 寻路：格子图 BFS 走向最近敌人，挑选直线可达的最远路点；转角大时原地转向；
 *     多人混战时离敌人 ≤3 格就不再贴近，等待好机会。
 *  5. 道具：附近有就捡；各武器有对应用法，不会用的尽快打出去换回普通子弹。
 *  6. 卡住检测：想走却不动，就后退并转向。
 */
(function () {
  'use strict';
  const RAD = Math.PI / 180, TURN = 4, STEP = 125 / 60, BV = 195;
  const TR = 10.5;            // 车身碰撞半径（撞墙模拟用）
  const HW = 11.95, HH = 9.68; // 车身碰撞盒半长/半宽（子弹命中判定）
  const MUZ = 18.3;           // 普通炮口距离
  const ER = 14;            // 瞄准敌人时的命中半径（含子弹半径）
  const SR = 14.5;            // 自己被击中的半径（含子弹半径，偏保守）
  let M = null, MSIG = '';

  const norm = a => { a %= 360; if (a > 180) a -= 360; else if (a < -180) a += 360; return a; };
  const cl = (v, a, b) => (v < a ? a : v > b ? b : v);

  /* ---------- 地图缓存 ---------- */
  function sigOf(obs) {
    let s = obs.walls.length * 131 + obs.cols * 7 + obs.rows;
    for (const w of obs.walls) s = (s + w.x0 * 3.1 + w.y0 * 7.3 + w.x1 * 11.7 + w.y1 * 17.9) % 1e9;
    return s + ':' + obs.cell + ':' + obs.origin.x.toFixed(1) + ':' + obs.origin.y.toFixed(1);
  }
  function buildMap(obs) {
    const walls = obs.walls.map(w => ({ x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 }));
    let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9;
    for (const w of walls) {
      if (w.x0 < minx) minx = w.x0; if (w.y0 < miny) miny = w.y0;
      if (w.x1 > maxx) maxx = w.x1; if (w.y1 > maxy) maxy = w.y1;
    }
    if (!walls.length) { minx = obs.board.x0; miny = obs.board.y0; maxx = obs.board.x1; maxy = obs.board.y1; }
    const GS = 36, EX = 16, bx = minx - 40, by = miny - 40;
    const GW = Math.ceil((maxx - minx + 80) / GS) + 1, GH = Math.ceil((maxy - miny + 80) / GS) + 1;
    const grid = new Array(GW * GH);
    for (let i = 0; i < grid.length; i++) grid[i] = [];
    for (const w of walls) {
      const gx0 = Math.max(0, Math.floor((w.x0 - EX - bx) / GS)), gx1 = Math.min(GW - 1, Math.floor((w.x1 + EX - bx) / GS));
      const gy0 = Math.max(0, Math.floor((w.y0 - EX - by) / GS)), gy1 = Math.min(GH - 1, Math.floor((w.y1 + EX - by) / GS));
      for (let gy = gy0; gy <= gy1; gy++) for (let gx = gx0; gx <= gx1; gx++) grid[gy * GW + gx].push(w);
    }
    const cols = obs.cols, rows = obs.rows, maze = obs.maze || [];
    const has = (i, j, c) => { const r = maze[i]; return !!(r && r[j] && r[j].indexOf(c) >= 0); };
    const nbr = [];
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const a = [];
      if (j > 0 && !has(i, j, 'R')) a.push((j - 1) * cols + i);
      if (i < cols - 1 && !has(i + 1, j, 'D')) a.push(j * cols + i + 1);
      if (j < rows - 1 && !has(i, j + 1, 'R')) a.push((j + 1) * cols + i);
      if (i > 0 && !has(i, j, 'D')) a.push(j * cols + i - 1);
      nbr.push(a);
    }
    return { walls, grid, GS, GW, GH, bx, by, cols, rows, cell: obs.cell, ox: obs.origin.x, oy: obs.origin.y, nbr };
  }
  function near(x, y) {
    const gx = cl(Math.floor((x - M.bx) / M.GS), 0, M.GW - 1), gy = cl(Math.floor((y - M.by) / M.GS), 0, M.GH - 1);
    return M.grid[gy * M.GW + gx];
  }
  // 圆与墙矩形是否相交
  function hitsWall(x, y, R) {
    const l = near(x, y);
    for (let k = 0; k < l.length; k++) {
      const w = l[k];
      const dx = Math.max(w.x0 - x, 0, x - w.x1), dy = Math.max(w.y0 - y, 0, y - w.y1);
      if (dx * dx + dy * dy < R * R) return true;
    }
    return false;
  }
  const cellOf = (x, y) => {
    const i = cl(Math.floor((x - M.ox) / M.cell), 0, M.cols - 1), j = cl(Math.floor((y - M.oy) / M.cell), 0, M.rows - 1);
    return j * M.cols + i;
  };
  const cellCenter = c => [M.ox + M.cell * ((c % M.cols) + 0.5), M.oy + M.cell * (Math.floor(c / M.cols) + 0.5)];

  /* ---------- 射线（对所有墙，扩张 e） ---------- */
  function castWalls(x, y, dx, dy, tmax, e) {
    let best = tmax, axis = 0;
    const ws = M.walls;
    for (let k = 0; k < ws.length; k++) {
      const w = ws[k];
      let txn, txf, tyn, tyf;
      if (dx !== 0) {
        const a = (w.x0 - e - x) / dx, b = (w.x1 + e - x) / dx;
        if (a < b) { txn = a; txf = b; } else { txn = b; txf = a; }
      } else { if (x <= w.x0 - e || x >= w.x1 + e) continue; txn = -1e9; txf = 1e9; }
      if (dy !== 0) {
        const a = (w.y0 - e - y) / dy, b = (w.y1 + e - y) / dy;
        if (a < b) { tyn = a; tyf = b; } else { tyn = b; tyf = a; }
      } else { if (y <= w.y0 - e || y >= w.y1 + e) continue; tyn = -1e9; tyf = 1e9; }
      const tn = Math.max(txn, tyn), tf = Math.min(txf, tyf);
      if (tn > tf || tn < 0 || tn >= best) continue;
      best = tn; axis = txn > tyn ? 1 : 2;   // 1: 撞到竖直面（翻转 dx）, 2: 撞到水平面
    }
    return { t: best, axis };
  }

  // 追踪一发子弹：返回 {kind:'enemy'|'self'|'none', id, bounces, len}
  function trace(ox, oy, ang, maxB, enemies, me) {
    let x = ox, y = oy, dx = Math.cos(ang * RAD), dy = Math.sin(ang * RAD), len = 0;
    for (let b = 0; b <= maxB; b++) {
      const wh = castWalls(x, y, dx, dy, 700, 3.5);
      let bt = wh.t, kind = '', id = -1;
      for (const e of enemies) {
        const d0 = Math.hypot(e.x - x, e.y - y);
        const tp = Math.min(0.6, (len + d0) / BV);
        const ex = e.x + e.vx * tp - x, ey = e.y + e.vy * tp - y;
        const t = ex * dx + ey * dy;
        if (t <= 0 || t >= bt) continue;
        const perp = Math.abs(ex * dy - ey * dx);
        if (perp < ER) { bt = t; kind = 'enemy'; id = e.id; }
      }
      if (b > 0) {
        const ex = me.x - x, ey = me.y - y, t = ex * dx + ey * dy;
        if (t > 0 && t < bt && Math.abs(ex * dy - ey * dx) < SR) { bt = t; kind = 'self'; }
      }
      if (kind) return { kind, id, bounces: b, len: len + bt };
      if (wh.t >= 700) return { kind: 'none', id: -1, bounces: b, len: len + bt };
      x += dx * wh.t; y += dy * wh.t; len += wh.t;
      if (wh.axis === 1) dx = -dx; else dy = -dy;
      x += dx * 0.05; y += dy * 0.05;
    }
    return { kind: 'none', id: -1, bounces: maxB, len };
  }

  /* ---------- 躲避 ---------- */
  const NH = 36, HDT = 1 / 30;
  function bulletPath(b) {
    const r = b.r || 3.5;
    let x = b.x, y = b.y, vx = b.vx, vy = b.vy;
    const xs = [x], ys = [y];
    for (let k = 1; k <= NH; k++) {
      let nx = x + vx * HDT, ny = y + vy * HDT;
      const l = near(nx, ny);
      for (let q = 0; q < l.length; q++) {
        const w = l[q];
        if (nx > w.x0 - r && nx < w.x1 + r && ny > w.y0 - r && ny < w.y1 + r) {
          const oX = x <= w.x0 - r || x >= w.x1 + r, oY = y <= w.y0 - r || y >= w.y1 + r;
          if (oX && !oY) vx = -vx; else if (oY && !oX) vy = -vy; else { vx = -vx; vy = -vy; }
          nx = x + vx * HDT; ny = y + vy * HDT;
          break;
        }
      }
      x = nx; y = ny; xs.push(x); ys.push(y);
    }
    return { xs, ys, r };
  }
  function straightPath(x, y, vx, vy, r) {
    const xs = [], ys = [];
    for (let k = 0; k <= NH; k++) { xs.push(x + vx * HDT * k); ys.push(y + vy * HDT * k); }
    return { xs, ys, r };
  }
  function buildHazards(obs, me) {
    const hz = [];
    const cand = [];
    for (const b of obs.bullets || []) {
      const d = Math.hypot(b.x - me.x, b.y - me.y);
      if (d < 300) cand.push({ d, b });
    }
    cand.sort((a, b) => a.d - b.d);
    for (let i = 0; i < cand.length && i < 22; i++) hz.push(bulletPath(cand[i].b));
    for (const m of obs.missiles || []) {
      const sp = Math.max(m.speed || 0, 150), a = m.angle * RAD;
      hz.push(straightPath(m.x, m.y, Math.cos(a) * sp, Math.sin(a) * sp, 6));
      if (m.kind === 'homing' || m.homing) {
        const dx = me.x - m.x, dy = me.y - m.y, d = Math.hypot(dx, dy) || 1;
        if (d < 400) hz.push(straightPath(m.x, m.y, dx / d * sp, dy / d * sp, 6));
      }
    }
    for (const mn of obs.mines || []) {
      if (mn.owner === me.id && !mn.armed) continue;
      if (Math.hypot(mn.x - me.x, mn.y - me.y) > 250) continue;
      hz.push(straightPath(mn.x, mn.y, 0, 0, 8));
    }
    return hz;
  }
  // 子弹 (bx,by,半径 r) 到车身盒（中心 x,y 朝向 a）的间隙
  function boxGap(bx, by, x, y, c, sn, r) {
    const dx = bx - x, dy = by - y;
    const lx = Math.abs(dx * c + dy * sn), ly = Math.abs(-dx * sn + dy * c);
    const ex = Math.max(lx - HW, 0), ey = Math.max(ly - HH, 0);
    return Math.sqrt(ex * ex + ey * ey) - r;
  }
  // 评估操作 act={mv,tn,ts}（mv 前进+1/后退-1，tn 右转+1/左转-1，ts 转向持续的步数）
  function evalAction(me, act, hz, lines, pmv) {
    const mv = act.mv, tn = act.tn;
    let x = me.x, y = me.y, a = me.angle, m = me.angle, sp;
    if (mv === 0) sp = 0; else if (pmv === mv) sp = me.speed || 0; else if (pmv === 0) sp = 125 * mv; else sp = 0;
    let first = (mv !== 0 && pmv !== mv && pmv !== 0), sw2 = false;
    let cost = 0;
    const dead = new Array(hz.length).fill(false);
    for (let k = 1; k <= NH; k++) {
      for (let s2 = 0; s2 < 2; s2++) {
        if (k <= act.ts) a += tn * TURN;
        if (mv === 0) sp = 0;
        else if (first) { sp = 0; first = false; sw2 = true; }
        else if (sw2) { sp = 125 * mv; sw2 = false; }
        else sp = mv > 0 ? Math.min(125, sp + 200 / 60) : Math.max(-125, sp - 200 / 60);
        const df = norm(a - m), rec = 200 / 60 + (Math.abs(df) > 90 ? Math.abs(df) - 90 : 0);
        m = Math.abs(df) <= rec ? a : m + Math.sign(df) * rec;
        if (sp !== 0) {
          const nx = x + Math.cos(m * RAD) * sp / 60, ny = y + Math.sin(m * RAD) * sp / 60;
          if (!hitsWall(nx, ny, TR)) { x = nx; y = ny; } else sp = 0;
        }
      }
      const c = Math.cos(a * RAD), sn = Math.sin(a * RAD);
      for (let i = 0; i < hz.length; i++) {
        if (dead[i]) continue;
        const h = hz[i], dx = h.xs[k] - x, dy = h.ys[k] - y;
        if (dx * dx + dy * dy > 1600) continue;
        if (boxGap(h.xs[k], h.ys[k], x, y, c, sn, h.r) < 3.5) { dead[i] = true; cost += 1000 * (1 + (NH - k) / NH); }
      }
      if (lines.length && (k === 5 || k === 11 || k === 20)) {
        for (const L of lines) {
          const ux = L.x1 - L.x0, uy = L.y1 - L.y0, ll = ux * ux + uy * uy;
          let t = ll > 0 ? ((x - L.x0) * ux + (y - L.y0) * uy) / ll : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          if (Math.hypot(L.x0 + ux * t - x, L.y0 + uy * t - y) < 17) cost += L.w * (k < 8 ? 1 : 0.6);
        }
      }
    }
    return cost;
  }
  // 敌人炮线（它当前朝向的射线含一次反弹）→ 软代价线段
  function enemyLines(enemies) {
    const L = [];
    for (const e of enemies) {
      let x = e.x + MUZ * Math.cos(e.angle * RAD), y = e.y + MUZ * Math.sin(e.angle * RAD);
      let dx = Math.cos(e.angle * RAD), dy = Math.sin(e.angle * RAD), left = 460;
      for (let b = 0; b < 2 && left > 0; b++) {
        const wh = castWalls(x, y, dx, dy, left, 3.5);
        L.push({ x0: x, y0: y, x1: x + dx * wh.t, y1: y + dy * wh.t, w: b === 0 ? 70 : 40 });
        if (wh.t >= left) break;
        x += dx * wh.t; y += dy * wh.t; left -= wh.t;
        if (wh.axis === 1) dx = -dx; else dy = -dy;
      }
    }
    return L;
  }
  const ACTS = [];
  for (const mv of [1, 0, -1]) for (const tn of [0, -1, 1]) ACTS.push({ mv, tn, ts: 99 });
  for (const mv of [1, -1]) for (const tn of [-1, 1]) for (const ts of [3, 7]) ACTS.push({ mv, tn, ts });

  /* ---------- BFS ---------- */
  function bfs(src) {
    const n = M.cols * M.rows, dist = new Array(n).fill(Infinity), prev = new Array(n).fill(-1);
    dist[src] = 0;
    const q = [src];
    for (let h = 0; h < q.length; h++) {
      const c = q[h];
      for (const nb of M.nbr[c]) if (dist[nb] === Infinity) { dist[nb] = dist[c] + 1; prev[nb] = c; q.push(nb); }
    }
    return { dist, prev };
  }

  /* ---------- 计划一发射击 ---------- */
  function planShot(me, enemies, state) {
    let best = null, bs = -1e9;
    const angs = [];
    for (let k = -10; k <= 10; k++) angs.push(me.angle + k * 3);
    for (const e of enemies) {
      const d = Math.hypot(e.x - me.x, e.y - me.y), tp = Math.min(0.5, d / BV);
      const base = Math.atan2(e.y + e.vy * tp - me.y, e.x + e.vx * tp - me.x) / RAD;
      if (Math.abs(norm(base - me.angle)) <= 36) angs.push(base, base - 1.5, base + 1.5);
    }
    for (let a of angs) {
      a = norm(a);
      const ca = Math.cos(a * RAD), sa = Math.sin(a * RAD), mx = me.x + MUZ * ca, my = me.y + MUZ * sa;
      if (hitsWall(me.x + 12 * ca, me.y + 12 * sa, 4.8) || hitsWall(me.x + 15 * ca, me.y + 15 * sa, 4.8) || hitsWall(mx, my, 5.2)) continue;
      const r = trace(mx, my, a, 1, enemies, me);
      if (r.kind !== 'enemy') continue;
      if (r.len > (r.bounces > 0 ? 360 : 480)) continue;
      const sc = 100 - r.bounces * 45 - r.len * 0.04 - Math.abs(norm(a - me.angle)) * 0.3 + (r.id === state.focus ? 5 : 0) + (state.shot && Math.abs(norm(a - state.shot.ang)) < 3 ? 10 : 0);
      if (sc > bs) { bs = sc; best = { ang: a, bounces: r.bounces, id: r.id, len: r.len }; }
    }
    state.shot = best; state.shotF = state.f;
  }

  /* ---------- 控制器 ---------- */
  function act(obs, state) {
    const out = { up: false, down: false, left: false, right: false, fire: false };
    const tanks = obs.tanks || [];
    let me = null;
    for (const t of tanks) if (t.me) { me = t; break; }
    if (!me || !me.alive) { state.lastFire = false; return out; }
    const sg = sigOf(obs);
    if (!M || sg !== MSIG) { M = buildMap(obs); MSIG = sg; }
    state.f = (state.f || 0) + 1;
    const f = state.f;
    const myId = me.id;

    // 敌人 + 速度估计
    state.pv = state.pv || {};
    const enemies = [];
    for (const t of tanks) {
      if (t.me || !t.alive) continue;
      const p = state.pv[t.id];
      let vx = 0, vy = 0;
      if (p) { vx = p.vx * 0.7 + (t.x - p.x) * 60 * 0.3; vy = p.vy * 0.7 + (t.y - p.y) * 60 * 0.3; }
      state.pv[t.id] = { x: t.x, y: t.y, vx, vy };
      enemies.push({ id: t.id, x: t.x, y: t.y, vx, vy, angle: t.angle, weapon: t.weapon });
    }

    if (me.weapon !== state.w) { state.w = me.weapon; state.wf = f; }
    const held = (f - (state.wf || f)) / 60;
    const bullets = obs.bullets || [], missiles = obs.missiles || [];

    // ---- RC 导弹操控 ----
    if (me.steeringMissile) {
      let m = null;
      for (const q of missiles) if (q.kind === 'rc' && (q.owner === myId || q.owner === obs.me)) { m = q; break; }
      if (m && enemies.length) {
        let tg = null, bd = 1e9;
        for (const e of enemies) { const d = Math.hypot(e.x - m.x, e.y - m.y); if (d < bd) { bd = d; tg = e; } }
        const want = Math.atan2(tg.y - m.y, tg.x - m.x) / RAD, df = norm(want - m.angle);
        if (df < -2) out.left = true; else if (df > 2) out.right = true;
      }
      state.lastFire = false;
      return out;
    }

    // ---- 瞄准计划 ----
    if (enemies.length && (f - (state.shotF || -99) >= 2)) planShot(me, enemies, state);
    if (!enemies.length || f - (state.shotF || 0) > 5) state.shot = null;
    const shot = state.shot;

    // ---- 寻路 ----
    const myCell = cellOf(me.x, me.y);
    const B = bfs(myCell);
    let tgtE = null, db = Infinity;
    for (const e of enemies) { const d = B.dist[cellOf(e.x, e.y)]; if (d < db || !tgtE) { db = d; tgtE = e; } }
    let destX = null, destY = null, note = '', pathCells = [];
    if (tgtE) state.focus = tgtE.id;
    let goal = -1;
    if (tgtE) goal = cellOf(tgtE.x, tgtE.y);
    note = tgtE ? '追击' : '待命';
    if (obs.powerupsOn && me.weapon === 'Default' && (obs.powerups || []).length) {
      let pb = Infinity, pc = -1;
      for (const p of obs.powerups) { const c = cellOf(p.x, p.y), d = B.dist[c]; if (d < pb) { pb = d; pc = c; } }
      if (pc >= 0 && pb <= 4 && (db > 3 || pb < db - 1)) { goal = pc; note = '抢道具'; }
    }
    if (goal >= 0 && B.dist[goal] !== Infinity) {
      let c = goal; const rev = [];
      while (c !== -1 && c !== myCell) { rev.push(c); c = B.prev[c]; }
      pathCells = [myCell].concat(rev.reverse());
      let pick = pathCells.length > 1 ? 1 : 0;
      for (let q = Math.min(3, pathCells.length - 1); q >= 1; q--) {
        const [cx, cy] = cellCenter(pathCells[q]);
        const dx = cx - me.x, dy = cy - me.y, d = Math.hypot(dx, dy) || 1;
        if (castWalls(me.x, me.y, dx / d, dy / d, d, TR).t >= d - 0.5) { pick = q; break; }
      }
      if (pathCells.length === 1) {
        if (note === '追击' && tgtE) { destX = tgtE.x; destY = tgtE.y; }
      } else { [destX, destY] = cellCenter(pathCells[pick]); }
    }

    // ---- 期望动作 ----
    let mv = 0, tn = 0, aiming = false;
    const hold = false;
    if (shot) {
      const diff = norm(shot.ang - me.angle);
      if (Math.abs(diff) <= 14) {
        aiming = true;
        tn = diff > 2 ? 1 : diff < -2 ? -1 : 0;
        note = shot.bounces ? '反弹瞄准' : '直线瞄准';
      }
    }
    if (!aiming && destX !== null && !hold) {
      const diff = norm(Math.atan2(destY - me.y, destX - me.x) / RAD - me.angle);
      tn = diff > 2 ? 1 : diff < -2 ? -1 : 0;
      mv = Math.abs(diff) > 40 ? 0 : 1;
      if (mv === 1 && hitsWall(me.x + Math.cos(me.angle * RAD) * 4, me.y + Math.sin(me.angle * RAD) * 4, TR)) mv = 0;
    }

    // ---- 卡住检测 ----
    if (f % 40 === 0) {
      const p = state.hp;
      if (p && Math.hypot(me.x - p.x, me.y - p.y) < 6 && (state.hwant || 0) > 25) { state.unstick = 36; state.usT = Math.random() < 0.5 ? 1 : -1; }
      state.hp = { x: me.x, y: me.y }; state.hwant = 0;
    }
    if (mv !== 0) state.hwant = (state.hwant || 0) + 1;
    if (state.unstick > 0) { state.unstick--; mv = state.unstick > 12 ? -1 : 1; tn = state.usT; aiming = false; note = '脱困'; }

    // ---- 躲避 + 避开敌人炮线（统一按代价选择）----
    const hz = buildHazards(obs, me);
    const lines = enemyLines(enemies);
    const pmv = state.pmv | 0, ptn = state.ptn | 0;
    let dodged = false;
    if (hz.length || lines.length) {
      const want = { mv, tn, ts: 99 };
      const c0 = evalAction(me, want, hz, lines, pmv);
      if (c0 >= 1) {
        let bestC = c0, bm = mv, bt = tn;
        for (const ac of ACTS) {
          const c = evalAction(me, ac, hz, lines, pmv) + (ac.mv !== mv ? 12 : 0) + (ac.tn !== tn ? 8 : 0) + ((ac.mv !== pmv || ac.tn !== ptn) ? 40 : 0);
          if (c < bestC) { bestC = c; bm = ac.mv; bt = ac.tn; }
        }
        if (bm !== mv || bt !== tn) { dodged = bestC < c0 - 30 || c0 >= 1000; if (dodged || c0 < 1000) { mv = bm; tn = bt; } }
        if (dodged) note = '躲子弹';
      }
    }
    // 引擎：按键"按下瞬间"速度才是 125；反向直接切换或撞墙后低速会很慢 → 中间松开一帧
    if (mv !== 0 && pmv === -mv) mv = 0;
    else if (mv !== 0 && pmv === mv && Math.abs(me.speed || 0) < 60 && (state.mvRun || 0) > 3) mv = 0;
    state.mvRun = mv !== 0 && mv === pmv ? (state.mvRun || 0) + 1 : 0;

    // ---- 开火判断（使用本帧转向/移动后的位姿）----
    const na = me.angle + tn * TURN;
    const nx = me.x + (mv ? Math.cos(na * RAD) * STEP * mv : 0), ny = me.y + (mv ? Math.sin(na * RAD) * STEP * mv : 0);
    const ca = Math.cos(na * RAD), sa = Math.sin(na * RAD);
    const mx = nx + MUZ * ca, my = ny + MUZ * sa;
    const muzzleOK = !hitsWall(nx + 12 * ca, ny + 12 * sa, 4.8) && !hitsWall(nx + 15 * ca, ny + 15 * sa, 4.8) && !hitsWall(mx, my, 5.2);
    let ownCnt = 0, largeB = null;
    for (const b of bullets) if (b.owner === myId || b.owner === obs.me) { ownCnt++; if (b.kind === 'large') largeB = b; }
    const pose = { x: nx, y: ny };
    const live = enemies.length && muzzleOK ? trace(mx, my, norm(na), 1, enemies, pose) : { kind: 'none' };
    const liveOK = live.kind === 'enemy' && live.len <= (live.bounces === 0 ? 480 : 360);
    let nearest = null, nd = 1e9;
    for (const e of enemies) { const d = Math.hypot(e.x - me.x, e.y - me.y); if (d < nd) { nd = d; nearest = e; } }
    let wantFire = false;
    const w = me.weapon;
    const sinceShot = f - (state.shotAt || -99);

    if (!enemies.length) {
      wantFire = false;
    } else if (w === 'GatlingGun') {
      wantFire = muzzleOK && live.kind === 'enemy' && live.bounces === 0;
    } else if (w === 'FragBomb' && largeB) {
      let close = false;
      for (const e of enemies) if (Math.hypot(e.x - largeB.x, e.y - largeB.y) < 85) close = true;
      wantFire = !state.lastFire && (close || largeB.age > 3) && Math.hypot(me.x - largeB.x, me.y - largeB.y) > 110;
    } else if (w === 'Mines') {
      wantFire = !state.lastFire && muzzleOK && ((nd < 200 && db <= 3) || held > 4);
    } else if (w === 'DeathRay' || w === 'HomingMissile') {
      wantFire = !state.lastFire && muzzleOK && (liveOK || (live.kind !== 'self' && nd < 350 && held > 0.5) || held > 3);
      if (w === 'HomingMissile' && nd < 110) wantFire = false;
    } else if (w === 'RCMissile') {
      wantFire = !state.lastFire && muzzleOK && (liveOK || held > 5) && nd > 100;
    } else if (w === 'WallBreaker') {
      wantFire = !state.lastFire && muzzleOK && (held > 4 || (nearest && Math.abs(norm(Math.atan2(nearest.y - me.y, nearest.x - me.x) / RAD - na)) < 6 && live.kind !== 'enemy' && nd < 250));
    } else {
      // Default / Tribullet / FragBomb（首发）
      const lim = w === 'Default' ? 6 : 3;
      const pb = live.bounces === 0 && live.len < 130;
      const okLim = pb || (ownCnt < 3 && (live.bounces === 0 || live.len < 330)) || (ownCnt < 6 && live.bounces === 0 && live.len < 260);
      wantFire = !state.lastFire && liveOK && okLim && (pb || sinceShot >= 7) && (w !== 'Default' || me.canFire !== false);
      if (!wantFire && w !== 'Default' && held > 6 && !state.lastFire && muzzleOK && live.kind !== 'self') wantFire = true;
    }
    if (dodged && wantFire && w === 'Default' && live.bounces > 0) wantFire = false;
    // 瞄准时炮口贴墙则后退
    if (aiming && !muzzleOK && !dodged) { mv = -1; }
    if (wantFire) { state.shotAt = f; if (w === 'GatlingGun') state.lastFire = false; }

    state.pmv = mv; state.ptn = tn;
    out.up = mv === 1; out.down = mv === -1; out.left = tn === -1; out.right = tn === 1;
    out.fire = wantFire;
    if (w !== 'GatlingGun') state.lastFire = wantFire;

    state.debug = {
      path: pathCells.map(c => cellCenter(c)),
      target: tgtE ? tgtE.id : undefined,
      note,
    };
    return out;
  }

  TT.registerAI('sonnet5.5', {
    thinkEvery: 0,
    init(info) { if (info && info.state) { info.state.f = 0; } },
    act,
  });
})();
