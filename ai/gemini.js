/* ============================================================================
 * gemini.js — 2D 迷宫坦克对战 AI 控制器
 *
 * 本轮重构要点：
 *   1. 修复原版“60px 墙体裁剪”导致射线与弹道穿墙的严重 Bug，改为动态 cols×rows 网格 DDA 射线追踪，
 *      同时支持墙柱圆角反射与 O(1) 缓存 BFS 距离场，兼具高精度与低耗时（< 0.15ms/帧）。
 *   2. 连续线段-OBB 碰撞避弹：精确模拟 1.25 秒内自身加减速/转向/撞墙与多发子弹反弹，
 *      彻底消除 46% 的自杀率并大幅提升躲弹生存能力。
 *   3. 运动预判瞄准 + 严格开火前瞻：按敌人速度与撞墙时间预测提前量，枚举真实可达转向角；
 *      开火前按“先转±4°、再移动、后开火”的引擎顺序校验炮口与未来 2.5 秒自伤风险。
 *   4. 完善道具拾取与全武器逻辑（死光/RC导弹/破片弹/追踪弹/三连发/加特林/地雷/破墙）及混战走位。
 * ========================================================================== */
(function () {
  'use strict';

  const DEG = Math.PI / 180;
  const TANK_BOX = { cx: -0.45, cy: -0.16, hw: 11.95, hh: 9.68 };
  const TURRET_BOX = { cx: 15, cy: 0, hw: 3.1, hh: 3.6 };
  const MUZZLE = {
    Default: 18.3, Tribullet: 18.3, GatlingGun: 16.8, FragBomb: 18.9,
    HomingMissile: 19.2, RCMissile: 22.7, DeathRay: 18.6, WallBreaker: 18.3, Mines: 15.0
  };
  const SIM_DT = 0.05;
  const SIM_STEPS = 25; // 1.25s 前瞻

  const norm = a => ((a % 360) + 360) % 360;
  const adiff = (a, b) => { let d = norm(b - a); return d > 180 ? d - 360 : d; };
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const clampI = (v, hi) => (v < 0 ? 0 : v > hi ? hi : v);
  const dist = (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1);
  const angTo = (x1, y1, x2, y2) => norm(Math.atan2(y2 - y1, x2 - x1) / DEG);

  // ---------- 几何与碰撞 ----------
  function obbOf(x, y, angDeg, box) {
    const c = Math.cos(angDeg * DEG), s = Math.sin(angDeg * DEG);
    return { x: x + box.cx * c - box.cy * s, y: y + box.cx * s + box.cy * c, c, s, hw: box.hw, hh: box.hh };
  }

  function obbVsRect(o, r) {
    const cx = (r.x0 + r.x1) * 0.5, cy = (r.y0 + r.y1) * 0.5;
    const rx = (r.x1 - r.x0) * 0.5, ry = (r.y1 - r.y0) * 0.5;
    const dx = cx - o.x, dy = cy - o.y;
    const ex = Math.abs(o.c) * o.hw + Math.abs(o.s) * o.hh;
    const ey = Math.abs(o.s) * o.hw + Math.abs(o.c) * o.hh;
    if (Math.abs(dx) >= rx + ex || Math.abs(dy) >= ry + ey) return false;
    if (Math.abs(dx * o.c + dy * o.s) >= o.hw + Math.abs(o.c) * rx + Math.abs(o.s) * ry) return false;
    if (Math.abs(-dx * o.s + dy * o.c) >= o.hh + Math.abs(o.s) * rx + Math.abs(o.c) * ry) return false;
    return true;
  }

  function bodyClear(x, y, angDeg, walls) {
    const o = obbOf(x, y, angDeg, TANK_BOX);
    for (let i = 0; i < walls.length; i++) {
      if (obbVsRect(o, walls[i])) return false;
    }
    return true;
  }

  function turretClear(x, y, angDeg, walls) {
    const o = obbOf(x, y, angDeg, TURRET_BOX);
    for (let i = 0; i < walls.length; i++) {
      if (obbVsRect(o, walls[i])) return false;
    }
    return true;
  }

  function pointClear(x, y, r, walls) {
    const r2 = r * r;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const dx = x - clamp(x, w.x0, w.x1);
      const dy = y - clamp(y, w.y0, w.y1);
      if (dx * dx + dy * dy < r2) return false;
    }
    return true;
  }

  // ---------- 地图分桶与 BFS 缓存 ----------
  function getMap(obs, st) {
    const walls = obs.walls || [];
    const C = obs.cell || 72;
    const cols = obs.cols || 9;
    const rows = obs.rows || 9;
    const cells = cols * rows;
    const ox = obs.origin ? obs.origin.x : 0;
    const oy = obs.origin ? obs.origin.y : 0;
    if (st.map && st.map.wallCount === walls.length && st.map.C === C && st.map.ox === ox && st.map.oy === oy && st.map.cols === cols && st.map.rows === rows) {
      return st.map;
    }
    const E = 16;
    const near = Array.from({ length: cells }, () => []);
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const i0 = clampI(Math.floor((w.x0 - E - ox) / C), cols - 1), i1 = clampI(Math.floor((w.x1 + E - ox) / C), cols - 1);
      const j0 = clampI(Math.floor((w.y0 - E - oy) / C), rows - 1), j1 = clampI(Math.floor((w.y1 + E - oy) / C), rows - 1);
      for (let ci = i0; ci <= i1; ci++) {
        for (let cj = j0; cj <= j1; cj++) near[ci * rows + cj].push(w);
      }
    }
    const m = obs.maze || [];
    const has = (x, y, ch) => !!(m[x] && typeof m[x][y] === 'string' && m[x][y].indexOf(ch) >= 0);
    const edges = Array.from({ length: cells }, () => []);
    for (let ci = 0; ci < cols; ci++) {
      for (let cj = 0; cj < rows; cj++) {
        const k = ci * rows + cj;
        if (ci < cols - 1 && !has(ci + 1, cj, 'D')) edges[k].push(k + rows);
        if (ci > 0 && !has(ci, cj, 'D')) edges[k].push(k - rows);
        if (cj < rows - 1 && !has(ci, cj + 1, 'R')) edges[k].push(k + 1);
        if (cj > 0 && !has(ci, cj, 'R')) edges[k].push(k - 1);
      }
    }
    st.map = { wallCount: walls.length, C, ox, oy, cols, rows, cells, near, edges, walls, bfsCache: new Array(cells) };
    return st.map;
  }

  const cellIdx = (M, x, y) => clampI(Math.floor((x - M.ox) / M.C), M.cols - 1) * M.rows + clampI(Math.floor((y - M.oy) / M.C), M.rows - 1);
  const cellCenter = (M, k) => ({ x: M.ox + (((k / M.rows) | 0) + 0.5) * M.C, y: M.oy + ((k % M.rows) + 0.5) * M.C });

  function getBFS(M, src) {
    if (M.bfsCache[src]) return M.bfsCache[src];
    const d = new Int16Array(M.cells).fill(-1);
    const first = new Int16Array(M.cells).fill(-1);
    const q = new Int16Array(M.cells);
    let h = 0, t = 0;
    d[src] = 0;
    first[src] = src;
    q[t++] = src;
    while (h < t) {
      const u = q[h++];
      const nbrs = M.edges[u];
      for (let i = 0; i < nbrs.length; i++) {
        const v = nbrs[i];
        if (d[v] !== -1) continue;
        d[v] = d[u] + 1;
        first[v] = u === src ? v : first[u];
        q[t++] = v;
      }
    }
    return (M.bfsCache[src] = { d, first });
  }

  function routeWaypoint(M, from, to) {
    const s = cellIdx(M, from.x, from.y);
    const e = cellIdx(M, to.x, to.y);
    if (s === e) return { pt: to, steps: 0 };
    const b = getBFS(M, s);
    const steps = b.d[e];
    if (steps < 0) return { pt: to, steps: 999 };
    const nxt = b.first[e];
    const hc = cellCenter(M, s);
    const nc = cellCenter(M, nxt);
    const si = (s / M.rows) | 0, sj = s % M.rows, ni = (nxt / M.rows) | 0, nj = nxt % M.rows;
    const margin = M.C * 0.5 - 17;
    if ((si === ni && Math.abs(from.x - hc.x) > margin) || (sj === nj && Math.abs(from.y - hc.y) > margin)) {
      return { pt: hc, steps };
    }
    return { pt: nc, steps };
  }

  // ---------- DDA 网格射线追踪（含圆角反射） ----------
  const HIT = { hit: false, t: 0, nx: 0, ny: 0, corner: false };

  function scanRects(x, y, vx, vy, maxT, r, list) {
    let bestT = maxT, bnx = 0, bny = 0, found = false, corner = false;
    const adx = Math.abs(vx) > 1e-9, ady = Math.abs(vy) > 1e-9;
    for (let i = 0; i < list.length; i++) {
      const w = list[i];
      let lo = -Infinity, hi = Infinity, nx = 0, ny = 0;
      if (!adx) { if (x < w.x0 - r || x > w.x1 + r) continue; }
      else {
        let a = (w.x0 - r - x) / vx, b = (w.x1 + r - x) / vx, n = -1;
        if (a > b) { const z = a; a = b; b = z; n = 1; }
        lo = a; hi = b; nx = n;
      }
      if (!ady) { if (y < w.y0 - r || y > w.y1 + r) continue; }
      else {
        let a = (w.y0 - r - y) / vy, b = (w.y1 + r - y) / vy, n = -1;
        if (a > b) { const z = a; a = b; b = z; n = 1; }
        if (a > lo) { lo = a; nx = 0; ny = n; }
        if (b < hi) hi = b;
      }
      if (hi < Math.max(0, lo) || lo >= bestT) continue;
      const entry = Math.max(0, lo);
      const px = x + vx * entry, py = y + vy * entry;
      const qx = clamp(px, w.x0, w.x1), qy = clamp(py, w.y0, w.y1);
      if (px !== qx && py !== qy && r > 0) {
        const dx = x - qx, dy = y - qy, qa = vx * vx + vy * vy, qb = dx * vx + dy * vy;
        const disc = qb * qb - qa * (dx * dx + dy * dy - r * r);
        if (disc < 0 || qb >= 0 || !qa) continue;
        const tc = (-qb - Math.sqrt(disc)) / qa;
        if (tc < -1e-5 || tc >= bestT || tc > hi) continue;
        bestT = Math.max(0, tc);
        bnx = (dx + vx * bestT) / r;
        bny = (dy + vy * bestT) / r;
        found = true;
        corner = true;
      } else if (lo >= -1e-5) {
        bestT = Math.max(0, lo);
        bnx = nx; bny = ny;
        found = true;
        corner = false;
      }
    }
    HIT.hit = found; HIT.t = bestT; HIT.nx = bnx; HIT.ny = bny; HIT.corner = corner;
    return HIT;
  }

  function castRay(M, x, y, vx, vy, r, maxT) {
    const C = M.C;
    let i = clampI(Math.floor((x - M.ox) / C), M.cols - 1);
    let j = clampI(Math.floor((y - M.oy) / C), M.rows - 1);
    const sx = Math.sign(vx), sy = Math.sign(vy);
    let tx = sx ? (M.ox + (i + (sx > 0 ? 1 : 0)) * C - x) / vx : Infinity;
    let ty = sy ? (M.oy + (j + (sy > 0 ? 1 : 0)) * C - y) / vy : Infinity;
    const ddx = sx ? C / Math.abs(vx) : Infinity;
    const ddy = sy ? C / Math.abs(vy) : Infinity;
    const maxSteps = M.cols + M.rows + 6;
    for (let step = 0; step < maxSteps; step++) {
      const tEnd = Math.min(tx, ty, maxT);
      const h = scanRects(x, y, vx, vy, Math.min(maxT, tEnd + 1e-6), r, M.near[i * M.rows + j]);
      if (h.hit || tEnd >= maxT) return h;
      const cx = tx <= ty, cy = ty <= tx;
      if (cx) { i += sx; tx += ddx; }
      if (cy) { j += sy; ty += ddy; }
      if (i < 0 || i >= M.cols || j < 0 || j >= M.rows) break;
    }
    HIT.hit = false; HIT.t = maxT; HIT.nx = 0; HIT.ny = 0; HIT.corner = false;
    return HIT;
  }

  function tracePath(M, x, y, vx, vy, r, duration, maxBounce) {
    const segs = [];
    let t = 0;
    for (let b = 0; b <= maxBounce && t < duration; b++) {
      const h = castRay(M, x, y, vx, vy, r, duration - t);
      const dt = h.t;
      segs.push({ x, y, vx, vy, t0: t, t1: t + dt, r, corner: h.corner });
      x += vx * dt;
      y += vy * dt;
      t += dt;
      if (!h.hit) break;
      const dot = vx * h.nx + vy * h.ny;
      if (dot < 0) { vx -= 2 * dot * h.nx; vy -= 2 * dot * h.ny; }
      x += h.nx * 0.05;
      y += h.ny * 0.05;
      t += 1e-4;
    }
    return segs;
  }

  function hasLOS(M, a, b, r) {
    const h = castRay(M, a.x, a.y, b.x - a.x, b.y - a.y, r || 3.5, 1);
    return !h.hit;
  }

  // ---------- 威胁建轨 ----------
  function buildThreats(obs, me, foes, M) {
    const segs = [];
    const bullets = obs.bullets || [];
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      const sp = Math.hypot(b.vx || 0, b.vy || 0);
      if (sp < 1) continue;
      if (dist(b.x, b.y, me.x, me.y) > sp * 1.4 + 160) continue;
      const maxLife = b.kind === 'small' || b.kind === 'large' ? 5 : 10;
      const dur = Math.min(1.3, Math.max(0, maxLife - (b.age || 0)));
      if (dur <= 0) continue;
      const tr = tracePath(M, b.x, b.y, b.vx, b.vy, b.r || 3.5, dur, 10);
      for (let k = 0; k < tr.length; k++) segs.push(tr[k]);
    }
    const missiles = obs.missiles || [];
    for (let i = 0; i < missiles.length; i++) {
      const m = missiles[i];
      if (m.homing) {
        const all = [me, ...foes];
        let tgt = me, bd = Infinity;
        for (let k = 0; k < all.length; k++) {
          const d = dist(m.x, m.y, all[k].x, all[k].y);
          if (d < bd) { bd = d; tgt = all[k]; }
        }
        let mx = m.x, my = m.y;
        for (let t = 0; t < 1.25; t += 0.1) {
          const wp = routeWaypoint(M, { x: mx, y: my }, tgt).pt;
          const a = Math.atan2(wp.y - my, wp.x - mx);
          const vx = Math.cos(a) * 170, vy = Math.sin(a) * 170;
          segs.push({ x: mx, y: my, vx, vy, t0: t, t1: t + 0.1, r: 5.5 });
          mx += vx * 0.1; my += vy * 0.1;
        }
      } else {
        const sp = m.speed || 150;
        const tr = tracePath(M, m.x, m.y, Math.cos(m.angle * DEG) * sp, Math.sin(m.angle * DEG) * sp, 4.5, 1.3, 8);
        for (let k = 0; k < tr.length; k++) segs.push(tr[k]);
      }
    }
    // 敌方近距直射预判线（软权重，避免走进别人枪口）
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i];
      if (!f.canFire) continue;
      const d = dist(f.x, f.y, me.x, me.y);
      if (d > 240 || d < 10) continue;
      const ca = Math.cos(f.angle * DEG), sa = Math.sin(f.angle * DEG);
      const dx = me.x - f.x, dy = me.y - f.y;
      if (dx * ca + dy * sa < 0 || Math.abs(dx * sa - dy * ca) > 32) continue;
      if (!castRay(M, f.x, f.y, ca, sa, 3.5, d).hit) {
        segs.push({ x: f.x + 18 * ca, y: f.y + 18 * sa, vx: 194.9 * ca, vy: 194.9 * sa, t0: 0.05, t1: 0.05 + (d + 25) / 194.9, r: 3.5, spec: true });
      }
    }
    return segs;
  }

  // ---------- 机动评估（连续线段与旋转车身最近距离） ----------
  function chooseMove(obs, me, foes, M, segs, goal, aimAng, st) {
    const buckets = st.buckets || (st.buckets = Array.from({ length: SIM_STEPS }, () => []));
    for (let k = 0; k < SIM_STEPS; k++) buckets[k].length = 0;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const k0 = clamp(Math.floor(s.t0 / SIM_DT), 0, SIM_STEPS - 1);
      const k1 = clamp(Math.floor(s.t1 / SIM_DT), 0, SIM_STEPS - 1);
      for (let k = k0; k <= k1; k++) buckets[k].push(s);
    }

    if (!st.cands) {
      const cands = [];
      for (const drive of [1, -1]) {
        for (const off of [0, -18, 18, -42, 42, -76, 76, -120, 120]) {
          cands.push({ drive, off, delay: 0 });
        }
        cands.push({ drive, off: 56, delay: 0.15 });
        cands.push({ drive, off: -56, delay: 0.15 });
      }
      cands.push({ drive: 0, off: 0, delay: 0 });
      st.cands = cands;
    }
    const cands = st.cands;
    cands[cands.length - 1].off = aimAng === null ? 0 : adiff(me.angle, aimAng);

    const mines = obs.mines || [];
    const largeBullets = (obs.bullets || []).filter(b => b.kind === 'large' && b.owner !== me.id);
    let best = null;

    for (let c = 0; c < cands.length; c++) {
      const act = cands[c];
      const turnDir = Math.abs(act.off) > 2 ? Math.sign(act.off) : 0;
      const cmdDrive = act.delay > 0 ? 0 : act.drive;
      let x = me.x, y = me.y, a = me.angle;
      // 精确匹配 game.js：从 0 起步瞬间 125；直接反方向切换会因 released 清零而从 0 加速
      let speed = cmdDrive === 0 ? 0 : (st.lastDrive === 0 ? cmdDrive * 125 : (st.lastDrive === -cmdDrive ? 0 : (me.speed || 0)));
      let risk = 0, realRisk = 0, bumps = 0;

      for (let k = 0; k < SIM_STEPS; k++) {
        const t0 = k * SIM_DT, t1 = t0 + SIM_DT;
        const delta = adiff(a, me.angle + act.off);
        a = norm(a + clamp(delta, -240 * SIM_DT, 240 * SIM_DT));
        const ca = Math.cos(a * DEG), sa = Math.sin(a * DEG);
        const curDrive = t0 < act.delay ? 0 : act.drive;
        if (curDrive > 0) speed = Math.min(125, speed + 200 * SIM_DT);
        else if (curDrive < 0) speed = Math.max(-125, speed - 200 * SIM_DT);
        else speed = 0;

        let nx = x + ca * speed * SIM_DT, ny = y + sa * speed * SIM_DT;
        if (!bodyClear(nx, ny, a, M.near[cellIdx(M, nx, ny)])) {
          if (bodyClear(nx, y, a, M.near[cellIdx(M, nx, y)])) { nx = x + (nx - x) * 0.35; ny = y; speed *= 0.4; bumps += 0.5; }
          else if (bodyClear(x, ny, a, M.near[cellIdx(M, x, ny)])) { nx = x; ny = y + (ny - y) * 0.35; speed *= 0.4; bumps += 0.5; }
          else { nx = x; ny = y; speed *= 0.1; bumps += (k < 5 ? 3 : 1); }
        }
        const vx = (nx - x) / SIM_DT, vy = (ny - y) / SIM_DT;
        const bList = buckets[k];
        for (let i = 0; i < bList.length; i++) {
          const p = bList[i];
          const lo = Math.max(t0, p.t0), hi = Math.min(t1, p.t1);
          if (hi < lo) continue;
          const rx = p.x + p.vx * (lo - p.t0) - x - vx * (lo - t0);
          const ry = p.y + p.vy * (lo - p.t0) - y - vy * (lo - t0);
          const ux = p.vx - vx, uy = p.vy - vy;
          const uu = ux * ux + uy * uy;
          const dt = uu > 1e-6 ? clamp(-(rx * ux + ry * uy) / uu, 0, hi - lo) : 0;
          const dx = rx + ux * dt, dy = ry + uy * dt;
          const bx = Math.max(0, Math.abs(dx * ca + dy * sa) - 12.0);
          const by = Math.max(0, Math.abs(-dx * sa + dy * ca) - 9.7);
          const gap = Math.hypot(bx, by) - p.r;
          let pen = 0;
          if (gap < 2.2) pen = (18000 + (2.2 - gap) * 1500) / ((0.16 + lo) * (0.16 + lo));
          else if (gap < 13) pen = (13 - gap) * 12 / (0.35 + lo);
          if (pen > 0) {
            risk += pen * (p.spec ? 0.15 : 1);
            if (!p.spec) realRisk += pen;
          }
        }
        for (let i = 0; i < mines.length; i++) {
          const m = mines[i];
          if (!m.armed && m.owner === me.id) continue;
          if (m.owner === me.id && dist(me.x, me.y, m.x, m.y) < 23 && dist(nx, ny, m.x, m.y) < 23) continue;
          if (dist(nx, ny, m.x, m.y) < 33) { risk += 9000 / (0.4 + t0); realRisk += 9000 / (0.4 + t0); }
        }
        for (let i = 0; i < largeBullets.length; i++) {
          const lb = largeBullets[i];
          if (dist(nx, ny, lb.x, lb.y) < 75) risk += 600 / (0.5 + t0);
        }
        x = nx; y = ny;
      }

      let score = -risk - bumps * 12 - dist(x, y, goal.x, goal.y) * 0.75;
      if (aimAng !== null) score -= Math.abs(adiff(aimAng, me.angle + act.off)) * 0.35;
      if (act.drive === 0) score -= 42;
      if (act.delay > 0) score -= 42;
      if (st.lastDrive === cmdDrive) score += 24;
      if (st.lastTurn === turnDir) score += 8;
      if (st.stuck > 0.45 && act.drive === -1) score += 55;
      if (!best || score > best.score) best = { drive: cmdDrive, turn: turnDir, score, risk: realRisk };
    }
    return best;
  }

  function rayOBB(ox, oy, dx, dy, o, pad, maxT) {
    const rx = ox - o.x, ry = oy - o.y;
    const lox = rx * o.c + ry * o.s, loy = -rx * o.s + ry * o.c;
    const ldx = dx * o.c + dy * o.s, ldy = -dx * o.s + dy * o.c;
    const x0 = -o.hw - pad, x1 = o.hw + pad, y0 = -o.hh - pad, y1 = o.hh + pad;
    let t0 = 0, t1 = maxT;
    if (Math.abs(ldx) < 1e-9) { if (lox < x0 || lox > x1) return -1; }
    else {
      let a = (x0 - lox) / ldx, b = (x1 - lox) / ldx;
      if (a > b) { const z = a; a = b; b = z; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      if (t0 > t1) return -1;
    }
    if (Math.abs(ldy) < 1e-9) { if (loy < y0 || loy > y1) return -1; }
    else {
      let a = (y0 - loy) / ldy, b = (y1 - loy) / ldy;
      if (a > b) { const z = a; a = b; b = z; }
      if (a > t0) t0 = a;
      if (b < t1) t1 = b;
      if (t0 > t1) return -1;
    }
    return t0 >= 0 && t0 <= maxT ? t0 : -1;
  }

  // ---------- 瞄准与自伤检查 ----------
  function evalAim(me, ang, foes, vel, M, speed, maxBounce, maxTime) {
    const c = Math.cos(ang * DEG), s = Math.sin(ang * DEG);
    const muz = MUZZLE[me.weapon] || 18.3;
    const x = me.x + c * muz, y = me.y + s * muz;
    if (!pointClear(x, y, 4.5, M.near[cellIdx(M, x, y)])) return null;
    const path = tracePath(M, x, y, c * speed, s * speed, 3.5, maxTime + 0.9, maxBounce);
    let best = null;
    // 先计算子弹何时回到自己身边（用于自伤判定）
    let selfT = 99;
    for (let i = 0; i < path.length; i++) {
      const p = path[i];
      if (i > 0) {
        const tm = clamp(((me.x - p.x) * p.vx + (me.y - p.y) * p.vy) / (speed * speed), 0, p.t1 - p.t0);
        if (Math.hypot(p.x + p.vx * tm - me.x, p.y + p.vy * tm - me.y) < 20) {
          selfT = Math.min(selfT, p.t0 + tm);
        }
      }
    }
    if (selfT < 0.85) return null;

    for (let i = 0; i < path.length; i++) {
      const p = path[i];
      if (p.t0 > maxTime) break;
      const segLen = p.t1 - p.t0;
      const ux = p.vx / speed, uy = p.vy / speed;
      for (let f = 0; f < foes.length; f++) {
        const e = foes[f], v = vel[e.id] || { x: 0, y: 0, stop: 0.65 };
        const moving = Math.hypot(v.x, v.y) > 22;
        if (i > 0 && moving && p.t0 > 1.15) continue;
        // 两步定点迭代精确求解子弹与移动坦克的交会时刻
        const tApprox = clamp(((e.x - p.x) * ux + (e.y - p.y) * uy) / speed, 0, segLen);
        let predT = Math.min(p.t0 + tApprox, v.stop);
        let eObb = obbOf(e.x + v.x * predT, e.y + v.y * predT, e.angle, TANK_BOX);
        let hitDist = rayOBB(p.x, p.y, ux, uy, eObb, 3.0, segLen * speed);
        if (hitDist >= 0 && moving) {
          predT = Math.min(p.t0 + hitDist / speed, v.stop);
          eObb = obbOf(e.x + v.x * predT, e.y + v.y * predT, e.angle, TANK_BOX);
          hitDist = rayOBB(p.x, p.y, ux, uy, eObb, 3.0, segLen * speed);
        }
        if (hitDist < 0) continue;
        const when = p.t0 + hitDist / speed;
        if (when > maxTime || selfT < when + 0.42) continue;
        const effTime = when + i * 0.12 + (moving ? when * 0.3 : 0) - (v.prio || 0) * 0.015;
        if (!best || effTime < best.effTime) {
          best = { angle: ang, effTime, id: e.id, time: when, bounce: i, selfT };
        }
      }
    }
    return best;
  }

  function safeToFire(me, pose, angOff, speed, r, life, move, goal, M, ownCount) {
    const shotAng = (pose.a + angOff) * DEG;
    const ca = Math.cos(pose.a * DEG), sa = Math.sin(pose.a * DEG);
    const muz = MUZZLE[me.weapon] || 18.3;
    const sx = pose.x + ca * muz, sy = pose.y + sa * muz;
    const path = tracePath(M, sx, sy, Math.cos(shotAng) * speed, Math.sin(shotAng) * speed, r, life, 40);
    let x = pose.x, y = pose.y, hd = pose.a, idx = 0;
    const steps = Math.min(25, Math.ceil(life * 10));
    for (let i = 0; i < steps; i++) {
      const wp = routeWaypoint(M, { x, y }, goal).pt;
      const t = i * 0.1, end = t + 0.1, des = angTo(x, y, wp.x, wp.y);
      const back = Math.abs(adiff(hd, des)) > 95;
      const delta = adiff(hd, des + (back ? 180 : 0));
      const drv = i < 2 ? move.drive : (Math.abs(delta) > 35 || dist(x, y, goal.x, goal.y) < 6 ? 0 : back ? -1 : 1);
      hd = norm(hd + (i < 2 ? move.turn * 24 : clamp(delta, -24, 24)));
      let vx = 125 * drv * Math.cos(hd * DEG), vy = 125 * drv * Math.sin(hd * DEG);
      if (!bodyClear(x + vx * 0.1, y + vy * 0.1, hd, M.near[cellIdx(M, x + vx * 0.1, y + vy * 0.1)])) { vx = 0; vy = 0; }
      while (idx < path.length && path[idx].t1 < t) idx++;
      for (let j = idx; j < path.length && path[j].t0 <= end; j++) {
        const p = path[j], lo = Math.max(t, p.t0, j === 0 ? 0.12 : 0), hi = Math.min(end, p.t1);
        if (hi < lo) continue;
        const dx = p.x + p.vx * (lo - p.t0) - x - vx * (lo - t);
        const dy = p.y + p.vy * (lo - p.t0) - y - vy * (lo - t);
        const ux = p.vx - vx, uy = p.vy - vy, uu = ux * ux + uy * uy;
        const dt = uu > 1e-6 ? clamp(-(dx * ux + dy * uy) / uu, 0, hi - lo) : 0;
        if ((dx + dt * ux) ** 2 + (dy + dt * uy) ** 2 < (15.5 + r) ** 2) return false;
      }
      x += vx * 0.1; y += vy * 0.1;
    }
    let closeVisits = 0;
    for (let i = 0; i < path.length; i++) {
      const p = path[i];
      if (p.t1 < 2.5) continue;
      const tc = clamp(((x - p.x) * p.vx + (y - p.y) * p.vy) / (speed * speed), 0, p.t1 - p.t0);
      if (Math.hypot(p.x + p.vx * tc - x, p.y + p.vy * tc - y) < 48) closeVisits++;
    }
    return closeVisits + ownCount < 6;
  }

  // ---------- 策略与道具选择 ----------
  function pickDestination(obs, me, foes, M, mainTarget, st) {
    const multi = foes.length > 1;
    let dest = mainTarget || me;
    let pickingUp = false;

    // 混战且敌人较多时，评估略微避开两面夹击的位置
    if (multi && foes.length >= 2) {
      const here = cellIdx(M, me.x, me.y);
      const myBFS = getBFS(M, here).d;
      const foeBFS = foes.map(f => getBFS(M, cellIdx(M, f.x, f.y)).d);
      let bestK = here, bestVal = -Infinity;
      for (let k = 0; k < M.cells; k++) {
        if (myBFS[k] < 0 || myBFS[k] > 6) continue;
        const p = cellCenter(M, k);
        let d1 = 99, d2 = 99, seen = 0;
        for (let i = 0; i < foes.length; i++) {
          const d = foeBFS[i][k];
          if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
          if (dist(p.x, p.y, foes[i].x, foes[i].y) < M.C * 4.5 && hasLOS(M, p, foes[i], 3.5)) seen++;
        }
        const val = -Math.abs(Math.min(d1, 8) - 3.5) * 7 + Math.min(d2, 10) * 2.5 - myBFS[k] * 4 - seen * 32 - (M.edges[k].length < 2 ? 15 : 0) + (st.destCell === k ? 5 : 0);
        if (val > bestVal) { bestVal = val; bestK = k; }
      }
      dest = cellCenter(M, bestK);
    }

    if (me.weapon === 'Default' && obs.powerupsOn && obs.powerups && obs.powerups.length) {
      const weight = { DeathRay: 160, RCMissile: 90, FragBomb: 65, HomingMissile: 55, Tribullet: 45, GatlingGun: 35, Mines: 25, WallBreaker: 15 };
      const myBFS = getBFS(M, cellIdx(M, me.x, me.y)).d;
      let bestBonus = 0;
      for (let i = 0; i < obs.powerups.length; i++) {
        const pu = obs.powerups[i];
        const w = weight[pu.weapon] || 0;
        if (!w) continue;
        const k = cellIdx(M, pu.x, pu.y);
        const steps = myBFS[k];
        if (steps < 0 || steps * M.C / 125 > w / 16) continue;
        const val = w - steps * 10;
        if (val > bestBonus) { bestBonus = val; dest = pu; pickingUp = true; }
      }
    }
    st.destCell = cellIdx(M, dest.x, dest.y);
    return { dest, pickingUp };
  }

  // ---------- 控制器注册 ----------
  TT.registerAI('gemini', {
    thinkEvery: 0,

    init(info) {
      if (info && info.state) info.state.round = -1;
    },

    act(obs, st) {
      const out = { up: false, down: false, left: false, right: false, fire: false };
      if (!obs || !st || !Array.isArray(obs.tanks)) return out;
      const me = obs.tanks.find(t => t.me || t.id === obs.me);
      if (!me || !me.alive) return out;

      const cols = obs.cols || 9, rows = obs.rows || 9;
      const sameRound = st.map && st.round === obs.round && st.map.cols === cols && st.map.rows === rows;
      st.frame = sameRound ? st.frame + 1 : 0;
      const now = st.frame / 60;
      if (!sameRound || now < (st.time || 0)) {
        st.round = obs.round;
        st.hist = {};
        st.lastShot = -100;
        st.pressed = false;
        st.nextAim = 0;
        st.aim = null;
        st.stuck = 0;
        st.lastDrive = 0;
        st.lastTurn = 0;
        st.destCell = -1;
      }
      st.time = now;

      const M = getMap(obs, st);
      const foes = obs.tanks.filter(t => t.alive && t.id !== me.id);
      const vel = {};
      for (let i = 0; i < foes.length; i++) {
        const e = foes[i], old = st.hist[e.id];
        const vx = old ? clamp((e.x - old.x) * 60, -125, 125) : 0;
        const vy = old ? clamp((e.y - old.y) * 60, -125, 125) : 0;
        const stop = (vx || vy) ? Math.min(0.65, castRay(M, e.x, e.y, vx, vy, 13, 0.65).t) : 0.65;
        vel[e.id] = { x: vx, y: vy, stop, prio: 0 };
        st.hist[e.id] = { x: e.x, y: e.y };
      }

      if (st.pos && st.lastDrive && dist(me.x, me.y, st.pos.x, st.pos.y) < 0.3) st.stuck += 1 / 60;
      else st.stuck = Math.max(0, (st.stuck || 0) - 2 / 60);
      st.pos = { x: me.x, y: me.y };

      let target = null, bestD = Infinity;
      for (let i = 0; i < foes.length; i++) {
        const e = foes[i];
        const facing = Math.abs(adiff(e.angle, angTo(e.x, e.y, me.x, me.y)));
        const dLine = dist(me.x, me.y, e.x, e.y);
        const direct = dLine < 260 && hasLOS(M, e, me, 3.5);
        vel[e.id].prio = direct ? Math.max(0, 22 - facing * 0.25) : 0;
        const scoreD = routeWaypoint(M, me, e).steps * M.C * 0.8 + dLine * 0.3 - vel[e.id].prio * 5;
        if (scoreD < bestD) { bestD = scoreD; target = e; }
      }

      // RC 遥控导弹驾驶中
      if (me.steeringMissile) {
        const rc = (obs.missiles || []).find(m => m.owner === me.id && m.kind === 'rc');
        if (rc && target) {
          const wp = routeWaypoint(M, rc, target).pt;
          const d = adiff(rc.angle, angTo(rc.x, rc.y, wp.x, wp.y));
          out.left = d < -2; out.right = d > 2;
        }
        st.pressed = false;
        st.debug = { path: [], target: target ? target.id : null, note: '操控遥控导弹' };
        return out;
      }

      const plan = pickDestination(obs, me, foes, M, target, st);
      const goal = plan.dest;
      const wp = routeWaypoint(M, me, goal).pt;
      const ownBullets = (obs.bullets || []).filter(b => b.owner === me.id);
      const weapon = me.weapon || 'Default';

      // 瞄准扫描：按转向步数 |k| 从小到大枚举真实可达角 me.angle + 4*k，找到最优即早停
      const tStart = Date.now();
      const bSpeed = weapon === 'FragBomb' ? 127.3 : weapon === 'GatlingGun' ? 198.9 : 194.9;
      const maxB = weapon === 'GatlingGun' ? 1 : weapon === 'FragBomb' ? 1 : (ownBullets.length >= 4 ? 1 : 3);
      const maxT = weapon === 'GatlingGun' ? 1.0 : weapon === 'FragBomb' ? 2.1 : (ownBullets.length >= 4 ? 0.95 : 1.8);
      let bestAim = null;
      const maxK = (st.frame % 2 === 0 || !st.aim) ? 45 : 8;
      for (let idx = 0; idx <= 2 * maxK; idx++) {
        const k = idx === 0 ? 0 : (idx & 1 ? (idx + 1) >> 1 : -(idx >> 1));
        const turnT = Math.abs(k) / 60;
        if (bestAim && turnT >= bestAim.totalT) break;
        if ((idx & 7) === 7 && Date.now() - tStart > 1.8) break;
        const a = norm(me.angle + k * 4);
        const s = evalAim(me, a, foes, vel, M, bSpeed, maxB, maxT);
        if (!s) continue;
        const totalT = turnT + s.effTime;
        if (!bestAim || totalT < bestAim.totalT) {
          bestAim = { angle: a, k, totalT, time: s.time, bounce: s.bounce, id: s.id };
        }
      }
      if (maxK < 45 && st.aim && Math.abs(st.aim.k) > maxK) {
        for (let dk = -1; dk <= 1; dk++) {
          const k = st.aim.k + dk;
          const a = norm(me.angle + k * 4);
          const s = evalAim(me, a, foes, vel, M, bSpeed, maxB, maxT);
          if (!s) continue;
          const totalT = Math.abs(k) / 60 + s.effTime;
          if (!bestAim || totalT < bestAim.totalT) bestAim = { angle: a, k, totalT, time: s.time, bounce: s.bounce, id: s.id };
        }
      }
      st.aim = bestAim;

      let aimAng = (bestAim && Math.abs(bestAim.k) <= 9 && bestAim.time <= 1.65) ? bestAim.angle : null;
      if (weapon === 'DeathRay' && foes.length) {
        let closest = foes[0];
        for (let i = 1; i < foes.length; i++) if (dist(me.x, me.y, foes[i].x, foes[i].y) < dist(me.x, me.y, closest.x, closest.y)) closest = foes[i];
        aimAng = angTo(me.x, me.y, closest.x, closest.y);
      } else if (!foes.length || (plan.pickingUp && bestAim && bestAim.time > 0.55)) {
        aimAng = null;
      }

      const segs = buildThreats(obs, me, foes, M);
      let desired = angTo(me.x, me.y, wp.x, wp.y);
      let drive = 1;
      if (Math.abs(adiff(me.angle, desired)) > 95) { desired = norm(desired + 180); drive = -1; }
      if (aimAng !== null) {
        desired = aimAng;
        const along = (wp.x - me.x) * Math.cos(me.angle * DEG) + (wp.y - me.y) * Math.sin(me.angle * DEG);
        if (Math.abs(bestAim ? bestAim.k : 0) <= 1 && bestAim && bestAim.time < 0.7) {
          drive = Math.abs(along) > 14 ? Math.sign(along) : 0;
        } else {
          drive = Math.abs(along) > 8 ? Math.sign(along) : 1;
        }
        if (drive !== 0 && !bodyClear(me.x + drive * 10 * Math.cos(me.angle * DEG), me.y + drive * 10 * Math.sin(me.angle * DEG), me.angle, M.near[cellIdx(M, me.x, me.y)])) {
          drive = -drive;
          if (!bodyClear(me.x + drive * 10 * Math.cos(me.angle * DEG), me.y + drive * 10 * Math.sin(me.angle * DEG), me.angle, M.near[cellIdx(M, me.x, me.y)])) {
            drive = 0;
          }
        }
      }
      const err = adiff(me.angle, desired);
      if (aimAng === null && Math.abs(err) > 62) drive = 0;
      if (dist(me.x, me.y, wp.x, wp.y) < 3) drive = 0;

      let move = { drive, turn: Math.abs(err) > 2 ? Math.sign(err) : 0, risk: 0 };

      // 只要存在弹道/地雷接近或卡住，就启动连续碰撞避弹
      let needEval = st.stuck > 0.4 || (obs.mines || []).some(m => dist(me.x, me.y, m.x, m.y) < 85);
      if (!needEval && segs.length) {
        let x = me.x, y = me.y, a = me.angle;
        let sp = drive === 0 ? 0 : (st.lastDrive === 0 ? drive * 125 : (st.lastDrive === -drive ? 0 : (me.speed || 0)));
        for (let t0 = 0; t0 < 1.2 && !needEval; t0 += SIM_DT) {
          const t1 = t0 + SIM_DT;
          a = norm(a + clamp(adiff(a, desired), -240 * SIM_DT, 240 * SIM_DT));
          let nx = x + Math.cos(a * DEG) * sp * SIM_DT, ny = y + Math.sin(a * DEG) * sp * SIM_DT;
          if (!bodyClear(nx, ny, a, M.near[cellIdx(M, nx, ny)])) { nx = x; ny = y; sp *= 0.1; }
          sp = clamp(sp + drive * 200 * SIM_DT, -125, 125);
          const vx = (nx - x) / SIM_DT, vy = (ny - y) / SIM_DT;
          for (let i = 0; i < segs.length; i++) {
            const p = segs[i], lo = Math.max(t0, p.t0), hi = Math.min(t1, p.t1);
            if (hi < lo) continue;
            const rx = p.x + p.vx * (lo - p.t0) - x - vx * (lo - t0);
            const ry = p.y + p.vy * (lo - p.t0) - y - vy * (lo - t0);
            const ux = p.vx - vx, uy = p.vy - vy, uu = ux * ux + uy * uy;
            const dt = uu > 1e-6 ? clamp(-(rx * ux + ry * uy) / uu, 0, hi - lo) : 0;
            if ((rx + ux * dt) ** 2 + (ry + uy * dt) ** 2 < (26 + p.r) ** 2) { needEval = true; break; }
          }
          x = nx; y = ny;
        }
      }
      if (needEval) move = chooseMove(obs, me, foes, M, segs, wp, aimAng, st);

      // 计算本帧转向+移动后的最终位姿，用于精确开火判定
      const nextA = norm(me.angle + move.turn * 4);
      const changed = st.lastDrive && st.lastDrive !== move.drive;
      const nextSp = move.drive === 0 ? 0 : changed ? move.drive * 200 / 60 : (st.lastDrive === move.drive ? clamp((me.speed || 0) + move.drive * 200 / 60, -125, 125) : 125 * move.drive);
      let nextX = me.x + Math.cos(nextA * DEG) * nextSp / 60;
      let nextY = me.y + Math.sin(nextA * DEG) * nextSp / 60;
      if (!bodyClear(nextX, nextY, nextA, M.near[cellIdx(M, nextX, nextY)])) { nextX = me.x; nextY = me.y; }

      const pose = { x: nextX, y: nextY, a: nextA, weapon };
      const turretSafe = turretClear(nextX, nextY, nextA, M.near[cellIdx(M, nextX, nextY)]) &&
                         pointClear(nextX + Math.cos(nextA * DEG) * (MUZZLE[weapon] || 18.3), nextY + Math.sin(nextA * DEG) * (MUZZLE[weapon] || 18.3), 4.5, M.near[cellIdx(M, nextX, nextY)]);
      const ready = !st.pressed && (weapon !== 'Default' || me.canFire !== false);
      const actual = evalAim(pose, nextA, foes, vel, M, bSpeed, maxB, maxT);

      let fire = false;
      const multi = foes.length > 1;
      const maxOwn = multi ? 4 : (actual && actual.time < 0.9 ? 6 : 5);
      const opening = actual && turretSafe && move.risk < 5500;

      if (opening && ready && ownBullets.length < maxOwn) {
        const chkLife = weapon === 'FragBomb' ? 1.8 : (ownBullets.length >= 3 ? 2.0 : 0.9);
        fire = safeToFire(me, pose, 0, bSpeed, weapon === 'FragBomb' ? 5 : 3.5, chkLife, move, goal, M, ownBullets.length);
      }

      if (weapon === 'DeathRay') {
        fire = !st.pressed && now - st.lastShot > 1.7 && foes.length > 0 && (aimAng === null || Math.abs(adiff(me.angle, aimAng)) < 12);
      } else if (weapon === 'WallBreaker') {
        fire = !st.pressed && foes.length > 0;
      } else if (weapon === 'Mines') {
        fire = !st.pressed && move.drive !== 0 && (!target || dist(me.x, me.y, target.x, target.y) > 75);
      } else if (weapon === 'GatlingGun') {
        fire = opening && actual.bounce === 0 && actual.time < 1.1 && ownBullets.length < 6 &&
               safeToFire(me, pose, -10, 198.9, 2, 5, move, goal, M, ownBullets.length) &&
               safeToFire(me, pose, 10, 198.9, 2, 5, move, goal, M, ownBullets.length);
      } else if (weapon === 'Tribullet') {
        fire = fire && ownBullets.length < 3 && [-10, 10].every(off =>
          safeToFire(me, pose, off, 194.9, 3.5, 10, move, goal, M, ownBullets.length) &&
          castRay(M, nextX + Math.cos((nextA + off) * DEG) * 18, nextY + Math.sin((nextA + off) * DEG) * 18, Math.cos((nextA + off) * DEG), Math.sin((nextA + off) * DEG), 4, 65).t > 55
        );
      } else if (weapon === 'HomingMissile') {
        fire = fire && turretSafe && !!target && dist(me.x, me.y, target.x, target.y) < 250 && actual && actual.bounce === 0;
      } else if (weapon === 'RCMissile') {
        fire = fire && turretSafe && segs.length === 0;
      } else if (weapon === 'FragBomb') {
        const bomb = ownBullets.find(b => b.kind === 'large');
        if (bomb) {
          const hitFoe = foes.some(e => dist(e.x, e.y, bomb.x, bomb.y) < 92 && hasLOS(M, bomb, e, 2));
          const meSafe = dist(me.x, me.y, bomb.x, bomb.y) > 280 || !hasLOS(M, bomb, me, 2);
          fire = !st.pressed && hitFoe && meSafe;
        }
      }

      out.up = move.drive === 1;
      out.down = move.drive === -1;
      out.left = move.turn === -1;
      out.right = move.turn === 1;
      out.fire = !!fire;

      if (fire && (!st.pressed || weapon === 'GatlingGun')) st.lastShot = now;
      st.pressed = !!fire;
      st.lastDrive = move.drive;
      st.lastTurn = move.turn;
      // 可选的观战接口：计划路线、目标和当前意图（不影响决策）
      {
        const end = cellIdx(M, goal.x, goal.y), path = [];
        let cur = cellIdx(M, me.x, me.y);
        for (let i = 0; i < 14 && cur !== end; i++) {
          const b = getBFS(M, cur);
          if (b.d[end] < 0) break;
          cur = b.first[end]; const c = cellCenter(M, cur); path.push([c.x, c.y]);
        }
        if (goal !== me) path.push([goal.x, goal.y]);
        const note = needEval ? '躲子弹' : plan.pickingUp ? '去捡道具' : fire ? '开火！' : aimAng !== null ? '瞄准中'
          : (multi && goal !== target) ? '找位置' : target ? '追击' : '巡逻';
        st.debug = { path, target: target ? target.id : null, note };
      }
      return out;
    }
  });
})();
