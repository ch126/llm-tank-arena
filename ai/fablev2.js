/*
 * fablev2.js —— 迷宫坦克对战 AI（Fable v2，基于 fable.js）
 *
 * 整体策略
 * 1. 精确预测：按引擎同样的子步长模拟每颗子弹未来 80 帧的轨迹（含反弹），并跨帧缓存；
 *    敌人炮口当前指向的"假想子弹"也算作软威胁，提前离开火线。
 * 2. 躲弹：用一个动作库（转 n 帧 → 前进/后退/停 → 可选停下）逐帧模拟自己的车身（旋转矩形 + 撞墙反弹减速），
 *    选存活最久、离子弹最远、又最符合当前意图的方案；每帧重新规划。自己的子弹同样计入。
 * 3. 瞄准：坦克每帧只能转 4°，所以只枚举"转得到的"90 个朝向，逐个精确模拟子弹（0~多次反弹），
 *    记录能打中敌人且不会先打回自己的朝向，选"转向时间 + 飞行时间"最短的。
 * 4. 开火：每帧模拟"本帧转完、走完之后"真正会射出的那颗子弹；只要炮口不在墙里、按预判能命中敌人、
 *    并且未来 4 秒内不会弹回自己的位置，就按下开火（实测：持续的压制火力比省子弹赢得多）。
 *    敌人在一组躲避动作下逃不掉的"必杀"机会，则只要求 1 秒内不弹回自己。
 * 5. 寻路：格子图 BFS（按 obs.cols/rows 动态建图）接近目标；多人混战前期保守，人少了再出击。
 * 6. 道具：激光对准最近敌人蓄力；追踪导弹保证敌人比自己离导弹近；遥控导弹沿 BFS 路线操控；
 *    破片弹靠近敌人再引爆；地雷/拆墙尽快用掉换回普通子弹。
 * v2 相对 fable.js 的改动（均经对战对照确认）：
 *   - 反弹射击的搜索从 2 秒飞行/5 次反弹放宽到 3.3 秒/8 次反弹，能在更远处把子弹送进对方所在区域；
 *   - 压制射击：打不中预判位置、但会贴着敌人 15px 内飞过的子弹也打；自己在场子弹上限 30 → 60；
 *   - 死亡射线：自己发射前后不前进不转向（不开进自己的光束）；混战中不当离持枪者最近的坦克；
 *   - 追踪导弹：发射条件收紧，并且任何追踪导弹在飞时都保证有别的坦克比自己离它近得多；
 *   - 自弹限额：开火前把子弹整个寿命（约 10 秒）模拟完，会绕回自己身边 70px 内的子弹同时最多 3 颗
 *     （场上 ≥4 辆坦克时 2 颗，单挑时 8 颗）；不回来的子弹不受限，必杀机会不受限；
 *   - 躲避：动作库全灭时改用集束搜索（每 6 帧可换动作）找曲折路线，找到后锁定执行。
 * 7. 卡住检测、按键边沿处理（换向/撞墙后松一帧再按，立刻回到满速）；
 *    撞墙后实际移动方向会变成反弹方向再慢慢回正，逐帧跟踪它，保证贴墙时的躲弹模拟和引擎一致。
 */
(function () {
  'use strict';

  const DEG = Math.PI / 180, DT = 1 / 60;
  const TSPD = 125, TACC = 200 / 60, TURN = 4;          // 坦克：速度、每帧加速、每帧转角
  const HW = 11.95, HH = 9.68, BCX = -0.45, BCY = -0.16; // 车身碰撞盒（略偏后）
  const MUZ = { Default: 18.3, Tribullet: 18.3, GatlingGun: 16.9, FragBomb: 18.9, HomingMissile: 19.2, RCMissile: 22.8, DeathRay: 18.6 };
  const BV = 194.9, BR = 3.5;                            // 普通子弹速度、半径
  const H = 80, R1 = H + 1;                              // 预测帧数
  const NSLOT = 90;                                      // 可达朝向数（360/4）
  const KSCAN = 200, KFIRE = 220;                        // 瞄准扫描 / 开火校验的最长飞行帧数
  const PAD = 1.8;                                       // 躲弹安全余量(px)
  const GOOD = { DeathRay: 6, HomingMissile: 5, Tribullet: 4, GatlingGun: 3, FragBomb: 2 };

  const norm180 = d => { d %= 360; if (d > 180) d -= 360; else if (d < -180) d += 360; return d; };
  const none = () => ({ up: false, down: false, left: false, right: false, fire: false });

  // ───────────── 地图缓存：墙矩形 + 空间桶 + 格子连通 ─────────────
  function buildWorld(obs, sig) {
    const cols = obs.cols | 0, rows = obs.rows | 0, cell = obs.cell || 72;
    const ox = obs.origin ? obs.origin.x : 0, oy = obs.origin ? obs.origin.y : 0;
    const src = obs.walls || [];
    const keep = [];
    for (let i = 0; i < src.length; i++) {             // 去掉被墙段完全盖住的墙柱
      const w = src[i];
      if (w.x1 - w.x0 < 4 && w.y1 - w.y0 < 4) {
        let inside = false;
        for (let j = 0; j < src.length && !inside; j++) {
          const v = src[j];
          if (j !== i && (v.x1 - v.x0 > 4 || v.y1 - v.y0 > 4) && v.x0 <= w.x0 + 1e-6 && v.x1 >= w.x1 - 1e-6 && v.y0 <= w.y0 + 1e-6 && v.y1 >= w.y1 - 1e-6) inside = true;
        }
        if (inside) continue;
      }
      keep.push(w);
    }
    const n = keep.length;
    const W = {
      sig, cols, rows, cell, ox, oy, n, nc: cols * rows, gw: cols + 2, gh: rows + 2,
      X0: new Float64Array(n), Y0: new Float64Array(n), X1: new Float64Array(n), Y1: new Float64Array(n),
      tight: [], wide: [], open: new Uint8Array(Math.max(1, cols * rows * 4)), bfsC: new Map(),
    };
    for (let i = 0; i < n; i++) { W.X0[i] = keep[i].x0; W.Y0[i] = keep[i].y0; W.X1[i] = keep[i].x1; W.Y1[i] = keep[i].y1; }
    for (let gx = 0; gx < W.gw; gx++) for (let gy = 0; gy < W.gh; gy++) {
      const bx0 = ox + (gx - 1) * cell, by0 = oy + (gy - 1) * cell, bx1 = bx0 + cell, by1 = by0 + cell;
      const t = [], w = [];
      for (let i = 0; i < n; i++) {
        if (W.X1[i] >= bx0 - 6.5 && W.X0[i] <= bx1 + 6.5 && W.Y1[i] >= by0 - 6.5 && W.Y0[i] <= by1 + 6.5) t.push(i);
        if (W.X1[i] >= bx0 - 18 && W.X0[i] <= bx1 + 18 && W.Y1[i] >= by0 - 18 && W.Y0[i] <= by1 + 18) w.push(i);
      }
      W.tight.push(t); W.wide.push(w);
    }
    const mz = obs.maze || [];
    const has = (x, y, ch) => { const col = mz[x]; const s = col ? col[y] : null; return typeof s === 'string' && s.indexOf(ch) >= 0; };
    for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
      const c = (i * rows + j) * 4;
      W.open[c] = j > 0 && !has(i, j, 'R') ? 1 : 0;                 // 上
      W.open[c + 1] = i < cols - 1 && !has(i + 1, j, 'D') ? 1 : 0;  // 右
      W.open[c + 2] = j < rows - 1 && !has(i, j + 1, 'R') ? 1 : 0;  // 下
      W.open[c + 3] = i > 0 && !has(i, j, 'D') ? 1 : 0;             // 左
    }
    W.delta = [-1, rows, 1, -rows];
    return W;
  }
  function bidx(W, x, y) {
    let gx = Math.floor((x - W.ox) / W.cell) + 1, gy = Math.floor((y - W.oy) / W.cell) + 1;
    if (gx < 0) gx = 0; else if (gx >= W.gw) gx = W.gw - 1;
    if (gy < 0) gy = 0; else if (gy >= W.gh) gy = W.gh - 1;
    return gx * W.gh + gy;
  }
  function cellOf(W, x, y) {
    let i = Math.floor((x - W.ox) / W.cell), j = Math.floor((y - W.oy) / W.cell);
    if (i < 0) i = 0; else if (i >= W.cols) i = W.cols - 1;
    if (j < 0) j = 0; else if (j >= W.rows) j = W.rows - 1;
    return i * W.rows + j;
  }
  const cellX = (W, c) => W.ox + W.cell * (Math.floor(c / W.rows) + 0.5);
  const cellY = (W, c) => W.oy + W.cell * ((c % W.rows) + 0.5);
  function bfs(W, src) {
    let d = W.bfsC.get(src);
    if (d) return d;
    d = new Int16Array(W.nc).fill(-1);
    const q = new Int16Array(W.nc);
    let h = 0, t = 0;
    d[src] = 0; q[t++] = src;
    while (h < t) {
      const c = q[h++];
      for (let k = 0; k < 4; k++) {
        if (!W.open[c * 4 + k]) continue;
        const nb = c + W.delta[k];
        if (nb < 0 || nb >= W.nc || d[nb] >= 0) continue;
        d[nb] = d[c] + 1; q[t++] = nb;
      }
    }
    W.bfsC.set(src, d);
    return d;
  }
  // 线段是否不碰任何墙（墙外扩 pad）
  function los(W, ax, ay, bx_, by_, pad) {
    const dx = bx_ - ax, dy = by_ - ay;
    for (let i = 0; i < W.n; i++) {
      let t0 = 0, t1 = 1;
      const x0 = W.X0[i] - pad, x1 = W.X1[i] + pad, y0 = W.Y0[i] - pad, y1 = W.Y1[i] + pad;
      if (Math.abs(dx) < 1e-9) { if (ax < x0 || ax > x1) continue; }
      else { let a = (x0 - ax) / dx, b = (x1 - ax) / dx; if (a > b) { const q = a; a = b; b = q; } if (a > t0) t0 = a; if (b < t1) t1 = b; if (t0 > t1) continue; }
      if (Math.abs(dy) < 1e-9) { if (ay < y0 || ay > y1) continue; }
      else { let a = (y0 - ay) / dy, b = (y1 - ay) / dy; if (a > b) { const q = a; a = b; b = q; } if (a > t0) t0 = a; if (b < t1) t1 = b; if (t0 > t1) continue; }
      return false;
    }
    return true;
  }

  // ───────────── 子弹：与引擎一致的子步推进 + 弹性反弹 ─────────────
  let bx = 0, by = 0, bvx = 0, bvy = 0, bBounce = 0;
  function stepBullet(W, r) {
    const sp = Math.sqrt(bvx * bvx + bvy * bvy) * DT;
    const n = sp > 1.2 ? Math.ceil(sp / 1.2) : 1, f = DT / n, rr = r * r;
    const X0 = W.X0, Y0 = W.Y0, X1 = W.X1, Y1 = W.Y1;
    for (let i = 0; i < n; i++) {
      bx += bvx * f; by += bvy * f;
      const L = W.tight[bidx(W, bx, by)];
      for (let q = 0; q < L.length; q++) {
        const w = L[q], x0 = X0[w], x1 = X1[w], y0 = Y0[w], y1 = Y1[w];
        const qx = bx < x0 ? x0 : bx > x1 ? x1 : bx, qy = by < y0 ? y0 : by > y1 ? y1 : by;
        const dx = bx - qx, dy = by - qy, d2 = dx * dx + dy * dy;
        if (d2 > rr) continue;
        let nx, ny, dep;
        if (d2 > 1e-9) { const d = Math.sqrt(d2); nx = dx / d; ny = dy / d; dep = r - d; }
        else {
          const a = bx - x0, b = x1 - bx, c = by - y0, e = y1 - by;
          let m = a; nx = -1; ny = 0;
          if (b < m) { m = b; nx = 1; ny = 0; }
          if (c < m) { m = c; nx = 0; ny = -1; }
          if (e < m) { m = e; nx = 0; ny = 1; }
          dep = r + m;
        }
        bx += nx * dep; by += ny * dep;
        const dot = bvx * nx + bvy * ny;
        if (dot < 0) { bvx -= 2 * dot * nx; bvy -= 2 * dot * ny; bBounce++; }
      }
    }
  }

  // ───────────── 车身：旋转矩形 vs 墙（SAT，返回最小推出向量）─────────────
  let mNx = 0, mNy = 0, mD = 0;
  function tankOverlap(W, x, y, c, s) {
    const ocx = x + BCX * c - BCY * s, ocy = y + BCX * s + BCY * c;
    const L = W.wide[bidx(W, ocx, ocy)];
    if (!L.length) return false;
    const ac = c < 0 ? -c : c, as = s < 0 ? -s : s;
    const ex = HW * ac + HH * as, ey = HW * as + HH * ac;
    const p1 = ocx * c + ocy * s, p2 = -ocx * s + ocy * c;
    const X0 = W.X0, Y0 = W.Y0, X1 = W.X1, Y1 = W.Y1;
    for (let q = 0; q < L.length; q++) {
      const w = L[q], x0 = X0[w], x1 = X1[w], y0 = Y0[w], y1 = Y1[w];
      let o1 = x1 - (ocx - ex), o2 = (ocx + ex) - x0;
      if (o1 <= 0 || o2 <= 0) continue;
      let d = o1 < o2 ? o1 : o2, nx = o1 < o2 ? 1 : -1, ny = 0;
      o1 = y1 - (ocy - ey); o2 = (ocy + ey) - y0;
      if (o1 <= 0 || o2 <= 0) continue;
      let dd = o1 < o2 ? o1 : o2;
      if (dd < d) { d = dd; nx = 0; ny = o1 < o2 ? 1 : -1; }
      const rcx = (x0 + x1) * 0.5, rcy = (y0 + y1) * 0.5, rhw = (x1 - x0) * 0.5, rhh = (y1 - y0) * 0.5;
      let rc = rcx * c + rcy * s, rh = rhw * ac + rhh * as;
      o1 = (rc + rh) - (p1 - HW); o2 = (p1 + HW) - (rc - rh);
      if (o1 <= 0 || o2 <= 0) continue;
      dd = o1 < o2 ? o1 : o2;
      if (dd < d) { d = dd; const sg = o1 < o2 ? 1 : -1; nx = c * sg; ny = s * sg; }
      rc = -rcx * s + rcy * c; rh = rhw * as + rhh * ac;
      o1 = (rc + rh) - (p2 - HH); o2 = (p2 + HH) - (rc - rh);
      if (o1 <= 0 || o2 <= 0) continue;
      dd = o1 < o2 ? o1 : o2;
      if (dd < d) { d = dd; const sg = o1 < o2 ? 1 : -1; nx = -s * sg; ny = c * sg; }
      mNx = nx; mNy = ny; mD = d;
      return true;
    }
    return false;
  }
  // 任意小矩形（炮口）是否碰墙
  function boxHitsWall(W, cx, cy, c, s, hw, hh) {
    const L = W.wide[bidx(W, cx, cy)];
    const ac = Math.abs(c), as = Math.abs(s);
    const ex = hw * ac + hh * as, ey = hw * as + hh * ac;
    const p1 = cx * c + cy * s, p2 = -cx * s + cy * c;
    for (let q = 0; q < L.length; q++) {
      const w = L[q], x0 = W.X0[w], x1 = W.X1[w], y0 = W.Y0[w], y1 = W.Y1[w];
      if (x1 <= cx - ex || x0 >= cx + ex || y1 <= cy - ey || y0 >= cy + ey) continue;
      const rcx = (x0 + x1) * 0.5, rcy = (y0 + y1) * 0.5, rhw = (x1 - x0) * 0.5, rhh = (y1 - y0) * 0.5;
      let rc = rcx * c + rcy * s, rh = rhw * ac + rhh * as;
      if (rc + rh <= p1 - hw || rc - rh >= p1 + hw) continue;
      rc = -rcx * s + rcy * c; rh = rhw * as + rhh * ac;
      if (rc + rh <= p2 - hh || rc - rh >= p2 + hh) continue;
      return true;
    }
    return false;
  }
  const turretClear = (W, x, y, c, s) => !boxHitsWall(W, x + 15 * c, y + 15 * s, c, s, 5.8, 6.2);

  // ───────────── 坦克运动模拟（复刻引擎的 Car 行为）─────────────
  // T: {x,y,a,m,s,held,c,sn,bump}；mv: 1 前进 / -1 后退 / 0 停；tr: 1 顺时针 / -1 逆时针
  // 按键边沿：按下瞬间速度直接到 ±125，松开归零；直接换向或撞墙后要先松一帧（effMove）
  function effMove(mv, held, s) {
    if (mv !== held) return (held !== 0 && mv !== 0) ? 0 : mv;
    if (mv !== 0 && (s < 0 ? -s : s) < 100) return 0;
    return mv;
  }
  function pushOut(W, T) {
    for (let k = 0; k < 6; k++) {
      if (!tankOverlap(W, T.x, T.y, T.c, T.sn)) return;
      T.x += mNx * (mD + 0.05); T.y += mNy * (mD + 0.05);
    }
  }
  function simStep(W, T, mv, tr) {
    const e = effMove(mv, T.held, T.s);
    if (e !== T.held) { T.s = e * TSPD; T.held = e; }
    if (tr) {
      T.a += TURN * tr; T.m = T.a;
      T.c = Math.cos(T.a * DEG); T.sn = Math.sin(T.a * DEG);
      pushOut(W, T);
    }
    if (e > 0) { T.s += TACC; if (T.s > TSPD) T.s = TSPD; }
    else if (e < 0) { T.s -= TACC; if (T.s < -TSPD) T.s = -TSPD; }
    let mc = T.c, ms = T.sn;
    if (T.m !== T.a) {
      let diff = norm180(T.a - T.m);
      const ad = diff < 0 ? -diff : diff;
      let rec = 200 / 60; if (ad > 90) rec += ad - 90;
      if (ad <= rec) T.m = T.a; else T.m += diff > 0 ? rec : -rec;
      if (T.m !== T.a) { mc = Math.cos(T.m * DEG); ms = Math.sin(T.m * DEG); }
    }
    if (T.s !== 0) {
      const lx = T.x, ly = T.y, st = T.s * DT;
      T.x += mc * st; T.y += ms * st;
      if (tankOverlap(W, T.x, T.y, T.c, T.sn)) {
        const sg = T.s < 0 ? -1 : 1, vx = mc * sg, vy = ms * sg, d = vx * mNx + vy * mNy;
        const rx = vx - 2 * d * mNx, ry = vy - 2 * d * mNy;
        T.x = lx; T.y = ly;
        T.m = Math.atan2(ry, rx) / DEG;
        T.s = T.s < 0 ? -T.s : T.s;
        T.x += rx * T.s * DT; T.y += ry * T.s * DT;
        T.s *= 0.1;
        pushOut(W, T);
        T.bump++;
      }
    }
  }
  function setT(T, x, y, a, s, held) {
    T.x = x; T.y = y; T.a = a; T.m = a; T.s = s; T.held = held; T.bump = 0;
    T.c = Math.cos(a * DEG); T.sn = Math.sin(a * DEG);
  }
  const mkT = () => ({ x: 0, y: 0, a: 0, m: 0, s: 0, held: 0, c: 1, sn: 0, bump: 0 });
  const TA = mkT(), TB = mkT(), TC = mkT();

  // 圆心到车身矩形外沿的距离（<0 表示在内部）
  function hullDist(px, py, x, y, c, s) {
    const dx = px - x, dy = py - y;
    let lx = dx * c + dy * s - BCX, ly = -dx * s + dy * c - BCY;
    if (lx < 0) lx = -lx; if (ly < 0) ly = -ly;
    lx -= HW; ly -= HH;
    if (lx <= 0 && ly <= 0) return lx > ly ? lx : ly;
    if (lx < 0) lx = 0; if (ly < 0) ly = 0;
    return Math.sqrt(lx * lx + ly * ly);
  }

  // ───────────── 子弹轨迹缓存（环形缓冲，逐帧滚动）─────────────
  const pool = [];
  function allocTrack() { return pool.pop() || { px: new Float32Array(R1), py: new Float32Array(R1), head: 0, ex: 0, ey: 0, evx: 0, evy: 0, r: BR, owner: 0, kind: 'med', life: 0, soft: false, used: false }; }
  function fillTrack(W, t, x, y, vx, vy, r, n) {
    t.head = 0; t.r = r;
    bx = x; by = y; bvx = vx; bvy = vy;
    t.px[0] = bx; t.py[0] = by;
    for (let k = 1; k <= H; k++) {
      if (k <= n) stepBullet(W, r);
      t.px[k] = bx; t.py[k] = by;
    }
    t.ex = bx; t.ey = by; t.evx = bvx; t.evy = bvy;
  }
  const LIFE = { med: 10, ai: 10, small: 5, large: 5 };
  function updateTracks(W, st, bullets) {
    const old = st.tracks, nw = [];
    for (let i = 0; i < old.length; i++) old[i].used = false;
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      let m = null;
      for (let j = 0; j < old.length; j++) {
        const t = old[j];
        if (t.used || t.owner !== b.owner || t.kind !== b.kind) continue;
        const q = (t.head + 1) % R1;
        const ddx = t.px[q] - b.x, ddy = t.py[q] - b.y;
        if (ddx < 0.13 && ddx > -0.13 && ddy < 0.13 && ddy > -0.13) { m = t; break; }
      }
      if (m) {
        m.used = true;
        bx = m.ex; by = m.ey; bvx = m.evx; bvy = m.evy;
        stepBullet(W, m.r);
        m.ex = bx; m.ey = by; m.evx = bvx; m.evy = bvy;
        m.px[m.head] = bx; m.py[m.head] = by;       // 旧的第 0 帧位置正好是新的第 H 帧
        m.head = (m.head + 1) % R1;
        m.life--;
      } else {
        m = allocTrack();
        m.used = true; m.owner = b.owner; m.kind = b.kind; m.soft = false;
        m.life = Math.round(((LIFE[b.kind] || 10) - (b.age || 0)) * 60) + 4;
        fillTrack(W, m, b.x, b.y, b.vx, b.vy, b.r || BR, H);
      }
      m.vx0 = b.vx; m.vy0 = b.vy; m.x0 = b.x; m.y0 = b.y;
      nw.push(m);
    }
    for (let i = 0; i < old.length; i++) if (!old[i].used) pool.push(old[i]);
    st.tracks = nw;
  }
  // 这条轨迹在未来有没有可能碰到我（我每帧最多挪 2.1px）
  function relevant(t, x, y, base) {
    const n = t.life < H ? t.life : H;
    for (let k = 0; k <= n; k += 2) {
      const i = (t.head + k) % R1, dx = t.px[i] - x, dy = t.py[i] - y, reach = base + 2.1 * k;
      if (dx * dx + dy * dy < reach * reach) return true;
    }
    return false;
  }

  // ───────────── 射击模拟 ─────────────
  const CMAX = 240;
  const cX = new Float32Array(CMAX + 1), cY = new Float32Array(CMAX + 1);
  let shotId = 0, shotK = 0, shotSelf = 0, shotN = 0, shotMinD = 0, maxBounce = 5;
  // 从 (x,y) 沿 ang 发射；en 为敌人列表（带速度预判），self 为我的静止姿态（可为 null）
  function simShot(W, x, y, ang, r, speed, maxK, en, sx, sy, sc, ss, checkSelf, record, lead) {
    bx = x; by = y; bvx = Math.cos(ang * DEG) * speed; bvy = Math.sin(ang * DEG) * speed;
    shotId = 0; shotK = 0; shotSelf = 0; shotMinD = 1e9; bBounce = 0;
    if (record) { cX[0] = bx; cY[0] = by; }
    for (let k = 1; k <= maxK; k++) {
      stepBullet(W, r);
      if (record) { cX[k] = bx; cY[k] = by; }
      const lk = (k < lead ? k : lead) * DT;
      for (let i = 0; i < en.length; i++) {
        const e = en[i], ex = e.x + e.vx * lk, ey = e.y + e.vy * lk;
        const dx = bx - ex, dy = by - ey, d2 = dx * dx + dy * dy;
        if (d2 > 900) continue;
        const d = hullDist(bx, by, ex, ey, e.c, e.s);
        if (d < shotMinD) shotMinD = d;
        if (d <= r) { shotId = e.id; shotK = k; shotN = k; return; }
      }
      if (checkSelf && k > 4) {
        const dx = bx - sx, dy = by - sy;
        if (dx * dx + dy * dy < 500 && hullDist(bx, by, sx, sy, sc, ss) <= r + 3.5) { shotSelf = k; shotN = k; return; }
      }
      if (bBounce > maxBounce && en.length) { shotN = k; return; }
    }
    shotN = maxK;
  }

  // 这颗子弹在整个寿命（约 10 秒）里，最后一次回到 (sx,sy) 附近 R 以内是第几帧（0 = 再也不回来）
  function lastReturn(W, x, y, ang, sx, sy, R) {
    bx = x; by = y; bvx = Math.cos(ang * DEG) * BV; bvy = Math.sin(ang * DEG) * BV;
    const r2 = R * R;
    let last = 0;
    for (let k = 1; k <= 590; k++) {
      stepBullet(W, BR);
      if (k > 40) { const dx = bx - sx, dy = by - sy; if (dx * dx + dy * dy < r2) last = k; }
    }
    return last;
  }
  // 敌人逃生测试：给敌人一组躲避动作，看有几种能躲开"候选子弹 + 场上已有子弹"
  const ESC = [];
  (function () {
    for (const mv of [0, 1, -1]) ESC.push([0, 0, mv, mv]);
    for (const tr of [1, -1]) {
      for (const mv of [1, -1]) ESC.push([tr, 99, mv, mv]);
      for (const n of [6, 12, 20]) for (const mv of [1, -1]) ESC.push([tr, n, 0, mv]);
      for (const mv of [1, -1]) ESC.push([tr, 12, mv, mv]);
    }
  })();
  function enemyEscapes(W, e, kEnd, nCand, tracks, st) {
    if (e.rc) return 0;                                  // 正在操控遥控导弹的敌人动不了
    const near = st.tmpNear; near.length = 0;
    for (let i = 0; i < tracks.length; i++) if (relevant(tracks[i], e.x, e.y, 30)) near.push(tracks[i]);
    if (kEnd > H) kEnd = H;
    let esc = 0;
    for (let p = 0; p < ESC.length; p++) {
      const P = ESC[p];
      setT(TC, e.x, e.y, e.a, 0, 0);
      let dead = false;
      for (let k = 1; k <= kEnd && !dead; k++) {
        if (k <= P[1]) simStep(W, TC, P[2], P[0]); else simStep(W, TC, P[3], 0);
        for (let q = 0; q < nCand && !dead; q++) {
          const o = q * (CMAX + 1);
          if (k <= candN[q] && hullDist(candX[o + k], candY[o + k], TC.x, TC.y, TC.c, TC.sn) <= candR + 0.8) dead = true;
        }
        for (let i = 0; i < near.length && !dead; i++) {
          const t = near[i];
          if (k >= t.life) continue;
          const j = (t.head + k) % R1;
          if (hullDist(t.px[j], t.py[j], TC.x, TC.y, TC.c, TC.sn) <= t.r + 0.8) dead = true;
        }
      }
      if (!dead) esc++;
    }
    return esc;
  }
  const candX = new Float32Array(3 * (CMAX + 1)), candY = new Float32Array(3 * (CMAX + 1)), candN = [0, 0, 0];
  let candR = BR;
  function saveCand(q) { const o = q * (CMAX + 1); for (let k = 0; k <= shotN; k++) { candX[o + k] = cX[k]; candY[o + k] = cY[k]; } candN[q] = shotN; }

  // ───────────── 躲弹动作库 ─────────────
  // {tr, n, mA, mB, n2}：先以 (mA, tr) 走 n 帧，再以 mB 直行 n2 帧（0 = 一直走），然后停
  const PLANS = [];
  (function () {
    PLANS.push({ tr: 0, n: 0, mA: 0, mB: 0, n2: 0 });
    for (const mB of [1, -1]) for (const n2 of [0, 10, 22]) PLANS.push({ tr: 0, n: 0, mA: 0, mB, n2 });
    for (const tr of [1, -1]) for (const n of [4, 9, 14, 20, 28, 40]) {
      PLANS.push({ tr, n, mA: 0, mB: 0, n2: 0 });
      for (const pr of [[1, 1], [-1, -1], [0, 1], [0, -1]]) for (const n2 of [0, 18]) PLANS.push({ tr, n, mA: pr[0], mB: pr[1], n2 });
    }
  })();

  let evDead = 0, evMin = 0, evSoft = 0, evVirt = 0;
  // 模拟一个方案，返回得分（越大越好）。goal: {k:'nav',x,y} | {k:'aim',a} | {k:'hold'}
  function evalPlan(W, st, me, P, thr, mines, goal) {
    setT(TA, me.x, me.y, me.angle, me.speed || 0, st.held); TA.m = st.mNow;
    let dead = 0, minC = 99, soft = 0, virt = 0, stopped = false;
    const nStop = P.n2 ? P.n + P.n2 : 9999;
    for (let k = 1; k <= H; k++) {
      if (k <= P.n) simStep(W, TA, P.mA, P.tr);
      else if (k <= nStop) simStep(W, TA, P.mB, 0);
      else if (!stopped) { simStep(W, TA, 0, 0); stopped = true; }
      const x = TA.x, y = TA.y, c = TA.c, s = TA.sn;
      for (let i = 0; i < thr.length; i++) {
        const t = thr[i];
        if (k >= t.life) continue;
        const j = (t.head + k) % R1, dx = t.px[j] - x, dy = t.py[j] - y;
        if (dx * dx + dy * dy > 1300) continue;
        const d = hullDist(t.px[j], t.py[j], x, y, c, s) - t.r;
        if (t.soft) { if (d < 3 && !(virt & (1 << (i & 30)))) { virt |= 1 << (i & 30); soft += k < 54 ? 110 - 2 * k : 2; } }
        else if (d < PAD) { dead = k; break; }
        else if (d < minC) minC = d;
      }
      if (dead) break;
      for (let i = 0; i < mines.length; i++) {
        const m = mines[i];
        if (m.on) continue;
        const dx = m.x - x, dy = m.y - y;
        if (dx * dx + dy * dy < 900 && hullDist(m.x, m.y, x, y, c, s) < 12) { dead = k; break; }
      }
      if (dead) break;
    }
    let sc = dead ? -6000 + dead * 50 : 0;
    sc -= soft;
    sc -= TA.bump * 4;
    if (minC < 9) sc -= (9 - minC) * 7;
    const mvd = Math.hypot(TA.x - me.x, TA.y - me.y);
    if (goal.k === 'nav') sc -= Math.hypot(TA.x - goal.x, TA.y - goal.y) * 0.45;
    else if (goal.k === 'aim') {
      const d = norm180(goal.a - TA.a); sc -= (d < 0 ? -d : d) * 0.35;
      sc -= mvd * 0.12;
    }
    else sc -= mvd * 0.1;
    evDead = dead; evMin = minC; evSoft = soft; evVirt = virt;
    return sc;
  }
  // —— 第二级搜索：动作库全灭时做集束搜索（每 SEG 帧可换一次动作），找更曲折的逃生路线；找到后锁定执行 ——
  const BW = 26, SEG = 6, BDEP = Math.floor(H / SEG);
  const ACTS = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  let beamDead = 0, beamSeq = null, gMin = 99;
  function hitAt(k, x, y, c, sn, thr, mines) {
    for (let i = 0; i < thr.length; i++) {
      const t = thr[i];
      if (t.soft || k >= t.life) continue;
      const j = (t.head + k) % R1, dx = t.px[j] - x, dy = t.py[j] - y;
      if (dx * dx + dy * dy > 1300) continue;
      const dd = hullDist(t.px[j], t.py[j], x, y, c, sn) - t.r;
      if (dd < PAD) return 1;
      if (dd < gMin) gMin = dd;
    }
    for (let i = 0; i < mines.length; i++) { const m = mines[i]; if (!m.on && hullDist(m.x, m.y, x, y, c, sn) < 12) return 1; }
    return 0;
  }
  function beamSearch(W, st, me, thr, mines, goal) {
    let cur = [{ x: me.x, y: me.y, a: me.angle, m: st.mNow, s: me.speed || 0, held: st.held, minC: 99, bump: 0, sc: 0, seq: [] }];
    let lateK = 0, lateSeq = null;
    for (let d = 0; d < BDEP; d++) {
      const next = [];
      for (let ni = 0; ni < cur.length; ni++) {
        const nd = cur[ni];
        for (let ai = 0; ai < 9; ai++) {
          const mv = ACTS[ai][0], tr = ACTS[ai][1];
          TA.x = nd.x; TA.y = nd.y; TA.a = nd.a; TA.m = nd.m; TA.s = nd.s; TA.held = nd.held; TA.bump = nd.bump;
          TA.c = Math.cos(nd.a * DEG); TA.sn = Math.sin(nd.a * DEG);
          let dead = 0; gMin = nd.minC;
          for (let k = d * SEG + 1; k <= (d + 1) * SEG; k++) {
            simStep(W, TA, mv, tr);
            if (hitAt(k, TA.x, TA.y, TA.c, TA.sn, thr, mines)) { dead = k; break; }
          }
          if (dead) { if (dead > lateK) { lateK = dead; lateSeq = nd.seq.concat(ai); } continue; }
          let sc = (gMin < 10 ? gMin : 10) * 6 - TA.bump * 3;
          if (goal.k === 'nav') sc -= Math.hypot(TA.x - goal.x, TA.y - goal.y) * 0.1;
          if (nd.seq.length && nd.seq[nd.seq.length - 1] === ai) sc += 1.5;
          next.push({ x: TA.x, y: TA.y, a: TA.a, m: TA.m, s: TA.s, held: TA.held, minC: gMin, bump: TA.bump, sc, seq: nd.seq.concat(ai) });
        }
      }
      if (!next.length) { beamDead = lateK; beamSeq = lateSeq; return; }
      next.sort((p, q) => q.sc - p.sc);
      const seen = new Set(); cur = [];
      for (let i = 0; i < next.length && cur.length < BW; i++) {
        const nd = next[i];
        const key = ((Math.floor(nd.x / 5) & 1023) * 1024 + (Math.floor(nd.y / 5) & 1023)) * 64 + ((Math.floor((((nd.a % 360) + 360) % 360) / 12) << 1) | (nd.held ? 1 : 0));
        if (seen.has(key)) continue;
        seen.add(key); cur.push(nd);
      }
    }
    beamDead = 0; beamSeq = cur[0].seq;
  }
  function evalSeq(W, st, me, seq, off, thr, mines) {
    setT(TA, me.x, me.y, me.angle, me.speed || 0, st.held); TA.m = st.mNow;
    const n = seq.length * SEG - off;
    gMin = 99;
    for (let k = 1; k <= n; k++) {
      const a = ACTS[seq[Math.floor((off + k - 1) / SEG)]];
      simStep(W, TA, a[0], a[1]);
      if (hitAt(k, TA.x, TA.y, TA.c, TA.sn, thr, mines)) return k;
    }
    for (let k = n + 1; k <= H; k++) if (hitAt(k, TA.x, TA.y, TA.c, TA.sn, thr, mines)) return k;
    return 0;
  }
  const firstMv = P => (P.n > 0 ? P.mA : P.mB);
  const firstTr = P => (P.n > 0 ? P.tr : 0);

  // ───────────── 导航 ─────────────
  // 朝 (wx,wy) 开；allowRev 时可倒车
  function steerTo(me, wx, wy, allowRev, out) {
    const dx = wx - me.x, dy = wy - me.y, dist = Math.hypot(dx, dy);
    out.mv = 0; out.tr = 0;
    if (dist < 2.5) return;
    const ang = Math.atan2(dy, dx) / DEG;
    let d = norm180(ang - me.angle), dir = 1;
    if (allowRev && Math.abs(d) > 95) { d = norm180(ang + 180 - me.angle); dir = -1; }
    const ad = Math.abs(d);
    if (ad > 2) out.tr = d > 0 ? 1 : -1;
    if (ad < 32 || (ad < 60 && dist > 60)) out.mv = dir;
  }
  // 沿 BFS 路线的下一个路点；返回 false 表示走不到
  function wayTo(W, me, tc, tx, ty, out, pathOut) {
    const c0 = cellOf(W, me.x, me.y);
    const d = bfs(W, tc);
    if (d[c0] < 0) return false;
    if (pathOut) { pathOut.length = 0; pathOut.push([me.x, me.y]); }
    if (c0 === tc) { out.x = tx; out.y = ty; if (pathOut) pathOut.push([tx, ty]); return true; }
    let c1 = -1, c2 = -1;
    for (let k = 0; k < 4; k++) if (W.open[c0 * 4 + k]) { const nb = c0 + W.delta[k]; if (d[nb] === d[c0] - 1) { c1 = nb; break; } }
    if (c1 < 0) return false;
    if (c1 !== tc) for (let k = 0; k < 4; k++) if (W.open[c1 * 4 + k]) { const nb = c1 + W.delta[k]; if (d[nb] === d[c1] - 1 && nb - c1 === c1 - c0) { c2 = nb; break; } }
    if (pathOut) { let c = c0, g = 0; while (c !== tc && g++ < 100) { let nx = -1; for (let k = 0; k < 4; k++) if (W.open[c * 4 + k]) { const nb = c + W.delta[k]; if (d[nb] === d[c] - 1) { nx = nb; break; } } if (nx < 0) break; c = nx; pathOut.push([cellX(W, c), cellY(W, c)]); } }
    const x0 = cellX(W, c0), y0 = cellY(W, c0), x1 = cellX(W, c1), y1 = cellY(W, c1);
    const horiz = Math.abs(x1 - x0) > 1;
    const lat = horiz ? me.y - y0 : me.x - x0;
    if (Math.abs(lat) > 11) {                      // 先回到通道中线，再过门
      const sg = horiz ? Math.sign(x1 - x0) : Math.sign(y1 - y0);
      const along = horiz ? me.x - x0 : me.y - y0;
      const a2 = Math.max(-30, Math.min(30, along * sg + 14)) * sg;
      out.x = horiz ? x0 + a2 : x0; out.y = horiz ? y0 : y0 + a2;
      return true;
    }
    const t = c2 >= 0 ? c2 : c1;
    out.x = cellX(W, t); out.y = cellY(W, t);
    if (t === tc && c2 < 0) { /* 最后一格：直接去目标点（若同轴） */ }
    return true;
  }

  // ───────────── 每局状态 ─────────────
  function initState(st) {
    st.init = true; st.f = 0; st.W = null; st.tracks = []; st.prev = {};
    st.held = 0; st.lastFire = false; st.lastMv = 0; st.lastTr = 0;
    st.scK = new Int16Array(NSLOT); st.scF = new Int32Array(NSLOT).fill(-999); st.scId = new Int16Array(NSLOT); st.scPtr = 0;
    st.thr = []; st.vtr = []; st.mtr = []; st.tmpNear = []; st.mines = [];
    st.stuckX = 0; st.stuckY = 0; st.stuckF = 0; st.unstick = 0; st.unDir = 1;
    st.rayT = -1; st.fragF = -1; st.homF = -999; st.gat = -1; st.wpnF = 0; st.wpn = 'Default';
    st.larges = []; st.zones = []; st.pf = -9; st.pm = 0; st.ppx = 0; st.ppy = 0; st.mNow = 0; st.lx = 0; st.ly = 0; st.la = 0; st.ret = []; st.bseq = null; st.bseqF = 0; 
    st.fleeC = -1; st.fleeF = -999; st.lastShotF = -999; st.holdC = -1; st.holdF = -999;
  }
  const wp = { x: 0, y: 0 }, des = { mv: 0, tr: 0 };

  // 重新评估一个朝向槽：从当前位置朝该朝向开火能否命中
  function evalSlot(W, st, me, en, n, base, kmax) {
    const ang = base + 4 * n, c = Math.cos(ang * DEG), s = Math.sin(ang * DEG);
    st.scF[n] = st.f; st.scK[n] = 0;
    if (!turretClear(W, me.x, me.y, c, s)) return;
    simShot(W, me.x + 18.3 * c, me.y + 18.3 * s, ang, BR, BV, kmax, en, me.x, me.y, c, s, true, false, 18);
    if (shotId) { st.scK[n] = shotK; st.scId[n] = shotId; }
  }

  function think(obs, st) {
    const tanks = obs.tanks || [];
    let me = null;
    for (let i = 0; i < tanks.length; i++) if (tanks[i].id === obs.me) me = tanks[i];
    if (!me || !me.alive) return none();
    if (!st.init) initState(st);
    const f = ++st.f;
    const sig = obs.cols + 'x' + obs.rows + ':' + (obs.walls ? obs.walls.length : 0) + ':' + obs.round;
    if (!st.W || st.W.sig !== sig) { st.W = buildWorld(obs, sig); for (const t of st.tracks) pool.push(t); st.tracks = []; st.scF.fill(-999); }
    const W = st.W;
    if (!W.nc) return none();
    const meC = Math.cos(me.angle * DEG), meS = Math.sin(me.angle * DEG);
    // 实际移动方向：撞墙后会变成反弹方向并慢慢回正，不等于车头方向；逐帧跟踪，对不上时用实际位移反推
    let mNow = me.angle;
    if (st.pf === f - 1) {
      const err = Math.hypot(me.x - st.ppx, me.y - st.ppy);
      if (err < 0.35) mNow = st.pm;
      else {
        const ddx = me.x - st.lx, ddy = me.y - st.ly;
        if (Math.hypot(ddx, ddy) > 0.6) { mNow = Math.atan2(ddy, ddx) / DEG + ((me.speed || 0) < 0 ? 180 : 0); }
      }
      if (st.la !== me.angle || Math.abs(norm180(mNow - me.angle)) < 1.5) mNow = me.angle;
    }
    st.mNow = mNow; st.lx = me.x; st.ly = me.y; st.la = me.angle;

    // —— 敌人列表 + 速度估计 ——
    const en = [];
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i];
      if (!t.alive || t.id === me.id) continue;
      const p = st.prev[t.id];
      let vx = 0, vy = 0;
      if (p && p.f === f - 1) {
        vx = 0.6 * (t.x - p.x) * 60 + 0.4 * p.vx; vy = 0.6 * (t.y - p.y) * 60 + 0.4 * p.vy;
        const v = Math.hypot(vx, vy); if (v > 130) { vx *= 130 / v; vy *= 130 / v; }
      }
      st.prev[t.id] = { x: t.x, y: t.y, vx, vy, f };
      en.push({ id: t.id, x: t.x, y: t.y, a: t.angle, c: Math.cos(t.angle * DEG), s: Math.sin(t.angle * DEG), vx, vy,
        weapon: t.weapon, rc: !!t.steeringMissile, d: Math.hypot(t.x - me.x, t.y - me.y), pd: 999 });
    }
    updateTracks(W, st, obs.bullets || []);
    const tracks = st.tracks;
    let myLive = 0;
    for (let i = 0; i < tracks.length; i++) if (tracks[i].owner === me.id && tracks[i].life > 30) myLive++;
    if (me.weapon !== st.wpn) { st.wpn = me.weapon; st.wpnF = f; st.rayT = -1; st.fragF = -1; st.gat = -1; }

    const out = none();
    const dbg = { note: '', target: 0, path: null };
    st.debug = dbg;
    const missiles = obs.missiles || [];

    // —— 遥控导弹操控中：坦克不能动，只管导弹转向 ——
    if (me.steeringMissile) {
      let m = null;
      for (let i = 0; i < missiles.length; i++) if (missiles[i].kind === 'rc' && missiles[i].owner === me.id) m = missiles[i];
      dbg.note = '操控遥控导弹';
      if (m && en.length) {
        const mc = cellOf(W, m.x, m.y), dm = bfs(W, mc);
        let best = null, bs = 1e9;
        for (const e of en) { const pd = dm[cellOf(W, e.x, e.y)]; const sc = (pd < 0 ? 50 : pd) * 72 + Math.hypot(e.x - m.x, e.y - m.y) * 0.3; if (sc < bs) { bs = sc; best = e; } }
        let wx = best.x, wy = best.y;
        const tc = cellOf(W, best.x, best.y);
        if (tc !== mc && !los(W, m.x, m.y, best.x, best.y, 5)) {
          const dt = bfs(W, tc);
          if (dt[mc] > 0) {
            for (let k = 0; k < 4; k++) if (W.open[mc * 4 + k]) { const nb = mc + W.delta[k]; if (dt[nb] === dt[mc] - 1) { wx = cellX(W, nb); wy = cellY(W, nb); break; } }
            if (!los(W, m.x, m.y, wx, wy, 5)) { wx = cellX(W, mc); wy = cellY(W, mc); }
          }
        }
        // 别让导弹掉头撞上自己
        const dd = norm180(Math.atan2(wy - m.y, wx - m.x) / DEG - m.angle);
        if (dd > 3) out.right = true; else if (dd < -3) out.left = true;
        dbg.target = best.id; dbg.path = [[m.x, m.y], [wx, wy]];
      }
      st.held = 0; st.lastFire = false;
      return out;
    }

    // —— 路径距离、目标选择 ——
    const myCell = cellOf(W, me.x, me.y), dMe = bfs(W, myCell);
    let tgt = null;
    for (const e of en) {
      const pd = dMe[cellOf(W, e.x, e.y)];
      e.pd = pd < 0 ? 999 : pd;
      if (!tgt || e.pd * 72 + e.d * 0.5 < tgt.pd * 72 + tgt.d * 0.5) tgt = e;
    }
    const nAlive = en.length + 1;
    // 正在操控遥控导弹的敌人自己动不了：锁定它，瞄准扫描放宽到 4 秒飞行、最多 10 次反弹
    let rcE = null;
    for (const e of en) if (e.rc && e.pd < 999 && (!rcE || e.d < rcE.d)) rcE = e;
    if (rcE) tgt = rcE;
    const scanEn = rcE ? [rcE] : en, kScan = rcE ? 235 : KSCAN, kFire = rcE ? 235 : KFIRE;
    maxBounce = rcE ? 10 : 8;

    // —— 威胁列表：真实子弹 + 导弹 + 敌人炮口的假想子弹 ——
    const thr = st.thr; thr.length = 0;
    for (let i = 0; i < tracks.length; i++) if (relevant(tracks[i], me.x, me.y, 34)) thr.push(tracks[i]);
    let fleeFrom = null;                       // 需要远离的点（追踪导弹 / 破片弹）
    if (nAlive >= 3) for (const e of en) {
      if (e.weapon !== 'DeathRay') continue;
      let dO = 1e9; for (const o of en) if (o !== e) dO = Math.min(dO, Math.hypot(o.x - e.x, o.y - e.y));
      if (e.d < dO + 60 && (!fleeFrom || e.d < Math.hypot(fleeFrom.x - me.x, fleeFrom.y - me.y))) fleeFrom = e;   // 射线锁定离持有者最近的坦克：让别人更近
    }
    let nm = 0;
    for (let i = 0; i < missiles.length; i++) {
      const m = missiles[i];
      const t = st.mtr[nm] || (st.mtr[nm] = allocTrack()); nm++;
      t.soft = false; t.life = H + 1; t.owner = m.owner; t.kind = 'missile';
      const sp = m.speed || 150;
      if (m.kind === 'homing' && m.homing) {
        // 追踪阶段：按"直扑我"的最坏情况预测；若目标不是我，就让它直扑它的目标
        let tx = me.x, ty = me.y;
        if (m.target !== me.id) { for (const e of en) if (e.id === m.target) { tx = e.x; ty = e.y; } }
        let x = m.x, y = m.y, v = sp;
        t.head = 0; t.r = 6;
        for (let k = 0; k <= H; k++) {
          t.px[k] = x; t.py[k] = y;
          const dx = tx - x, dy = ty - y, d = Math.hypot(dx, dy) || 1;
          v = Math.min(170, v + 500 * DT);
          const stp = Math.min(d, v * DT);
          x += dx / d * stp; y += dy / d * stp;
        }
        if (m.target === me.id) fleeFrom = m;
        else {                              // 目标随时会换成离它最近的坦克：保证别人比我近得多
          let dO = 1e9; for (const e of en) dO = Math.min(dO, Math.hypot(e.x - m.x, e.y - m.y));
          if (Math.hypot(me.x - m.x, me.y - m.y) < dO + 80) fleeFrom = fleeFrom || m;
        }
      } else {
        fillTrack(W, t, m.x, m.y, Math.cos(m.angle * DEG) * sp, Math.sin(m.angle * DEG) * sp, 5, H);
        t.r = 6.5;
        if (m.kind === 'homing' && (m.owner === me.id || Math.hypot(m.x - me.x, m.y - me.y) < 260)) fleeFrom = fleeFrom || m;
        if (m.kind === 'rc' && m.owner !== me.id && Math.hypot(m.x - me.x, m.y - me.y) < (rcE ? 120 : 220)) fleeFrom = fleeFrom || m;
      }
      if (relevant(t, me.x, me.y, 36)) thr.push(t);
    }
    // 破片弹：随时可能炸出看不见的弹片（obs 里没有弹片），离远点；炸过的位置再记 3 秒
    const larges = [];
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      if (t.kind !== 'large') continue;
      larges.push({ x: t.x0, y: t.y0 });
      const d = Math.hypot(t.x0 - me.x, t.y0 - me.y);
      if (d < 250 && (!fleeFrom) && los(W, t.x0, t.y0, me.x, me.y, 0)) fleeFrom = { x: t.x0, y: t.y0 };
    }
    for (const o of st.larges) {
      let still = false;
      for (const n of larges) if (Math.abs(n.x - o.x) < 6 && Math.abs(n.y - o.y) < 6) still = true;
      if (!still) st.zones.push({ x: o.x, y: o.y, f });
    }
    st.larges = larges;
    if (st.zones.length) {
      st.zones = st.zones.filter(z => f - z.f < 190);
      for (const z of st.zones) if (!fleeFrom && Math.hypot(z.x - me.x, z.y - me.y) < 330 && los(W, z.x, z.y, me.x, me.y, 0)) fleeFrom = z;
    }
    let nv = 0;
    for (const e of en) {
      if (e.d > 330 || e.rc) continue;
      if (e.weapon !== 'Default' && e.weapon !== 'Tribullet' && e.weapon !== 'GatlingGun' && e.weapon !== 'FragBomb') continue;
      const t = st.vtr[nv] || (st.vtr[nv] = allocTrack()); nv++;
      t.soft = true; t.owner = e.id; t.kind = 'virt'; t.life = 62;
      fillTrack(W, t, e.x + 18.3 * e.c, e.y + 18.3 * e.s, e.c * BV, e.s * BV, BR, 62);
      if (relevant(t, me.x, me.y, 30)) thr.push(t);
    }
    const mines = st.mines; mines.length = 0;
    for (const m of (obs.mines || [])) mines.push({ x: m.x, y: m.y, on: hullDist(m.x, m.y, me.x, me.y, meC, meS) < 10 });

    // —— 瞄准扫描：每帧刷新一部分朝向槽 ——
    const base = ((me.angle % 4) + 4) % 4;
    const slot0 = ((Math.round((me.angle - base) / 4) % NSLOT) + NSLOT) % NSLOT;
    let sol = -1, solCost = 1e9;
    const canShoot = me.weapon === 'Default' || me.weapon === 'Tribullet' || me.weapon === 'GatlingGun';
    if (en.length && canShoot) {
      const moved = Math.hypot(me.x - (st.scX || 0), me.y - (st.scY || 0));
      const per = nAlive > 4 ? 6 : 9;
      for (let q = 0; q < per; q++) { evalSlot(W, st, me, scanEn, st.scPtr, base, kScan); st.scPtr = (st.scPtr + 1) % NSLOT; }
      for (let n = 0; n < NSLOT; n++) {
        if (!st.scK[n] || f - st.scF[n] > 16) continue;
        let dn = Math.abs(n - slot0); if (dn > NSLOT / 2) dn = NSLOT - dn;
        const cost = st.scK[n] + dn * 1.2 + (n === st.solSlot ? -6 : 0);
        if (cost < solCost) { solCost = cost; sol = n; }
      }
      if (sol >= 0 && st.scF[sol] !== f) {           // 选中的解每帧复核
        evalSlot(W, st, me, scanEn, sol, base, kScan);
        if (!st.scK[sol]) { sol = -1; solCost = 1e9; }
      }
      // 直视目标时，把正对它的两个槽也立即刷新（最常用的解）
      if (tgt && tgt.d < 420 && (f & 1) === 0 && los(W, me.x, me.y, tgt.x, tgt.y, 3)) {
        const a = Math.atan2(tgt.y - me.y, tgt.x - me.x) / DEG;
        const n1 = ((Math.floor((a - base) / 4) % NSLOT) + NSLOT) % NSLOT, n2 = (n1 + 1) % NSLOT;
        for (const n of [n1, n2]) {
          if (st.scF[n] !== f) evalSlot(W, st, me, scanEn, n, base, kScan);
          if (st.scK[n]) { let dn = Math.abs(n - slot0); if (dn > NSLOT / 2) dn = NSLOT - dn; const cost = st.scK[n] + dn * 1.2; if (cost < solCost) { solCost = cost; sol = n; } }
        }
      }
      st.scX = me.x; st.scY = me.y; void moved;
    }
    st.solSlot = sol;
    const solAng = sol >= 0 ? base + 4 * sol : 0, solK = sol >= 0 ? st.scK[sol] : 0;

    // —— 决定意图：goal（给躲弹搜索打分用）+ des（无威胁时直接执行的动作）——
    let goal = { k: 'hold' };
    des.mv = 0; des.tr = 0;
    let navC = -1, navX = 0, navY = 0, allowRev = false;
    const cautious = nAlive >= 4 && obs.time < 50;       // 混战前期：不主动找人，守株待兔
    const wpn = me.weapon;

    // 想捡的道具
    let pu = null;
    if (wpn === 'Default' && obs.powerups && obs.powerups.length) {
      let bs = -1e9;
      for (const p of obs.powerups) {
        const g = GOOD[p.weapon]; if (!g) continue;
        const pd = dMe[cellOf(W, p.x, p.y)]; if (pd < 0 || pd > 7) continue;
        const sc = g * 1.5 - pd;
        if (sc > bs) { bs = sc; pu = p; }
      }
      if (pu && tgt && tgt.d < 110 && solK) pu = null;
    }

    let aimAng = null;                                   // 想把炮口转到的角度
    let special = false;
    if (fleeFrom) {
      // 逃离：选一个离威胁远、路又近的格子
      if (f - st.fleeF > 12 || st.fleeC < 0) {
        let bc = myCell, bs = -1e9;
        for (let c = 0; c < W.nc; c++) {
          const pd = dMe[c]; if (pd < 0 || pd > 5) continue;
          const cx = cellX(W, c), cy = cellY(W, c);
          let sc = Math.hypot(cx - fleeFrom.x, cy - fleeFrom.y) - pd * 22;
          if (!los(W, cx, cy, fleeFrom.x, fleeFrom.y, 1)) sc += 120;
          if (sc > bs) { bs = sc; bc = c; }
        }
        st.fleeC = bc; st.fleeF = f;
      }
      navC = st.fleeC; navX = cellX(W, navC); navY = cellY(W, navC); allowRev = true;
      dbg.note = '远离导弹/炸弹';
    }

    // 特殊武器
    if (wpn === 'DeathRay' && tgt) {
      let ne = en[0]; for (const e of en) if (e.d < ne.d) ne = e;
      aimAng = Math.atan2(ne.y - me.y, ne.x - me.x) / DEG; special = true;
      dbg.note = '死亡射线蓄力'; dbg.target = ne.id;
      const off = Math.abs(norm180(aimAng - me.angle));
      if (st.rayT < 0) { if (off < 14 && !st.lastFire) { out.fire = true; st.rayT = f; } }
      else if (f - st.rayT > 100 && ((f - st.rayT) % 45) < 2 && !st.lastFire) out.fire = true;   // 射线发出后再按一次换回普通子弹
    } else if (wpn === 'Mines') {
      if (!st.lastFire && f - st.wpnF > 2) out.fire = true;   // 地雷：立刻丢掉
      special = false;
    } else if (wpn === 'WallBreaker') {
      // 找一个炮口前方是"可拆内墙"的朝向
      special = true; dbg.note = '拆墙';
      let bestN = -1, bd = 1e9;
      for (let n = 0; n < NSLOT; n += 1) {
        let dn = n > NSLOT / 2 ? NSLOT - n : n;
        if (dn >= bd) continue;
        const a = me.angle + 4 * n;
        if (wallBreakable(W, me.x, me.y, a)) { bd = dn; bestN = n; }
      }
      if (bestN === 0) { if (!st.lastFire && f - st.wpnF > 2) out.fire = true; }
      else if (bestN > 0) aimAng = me.angle + 4 * bestN;
      else special = false;
    } else if (wpn === 'HomingMissile' && tgt) {
      special = true; dbg.note = '追踪导弹';
      if (f - st.homF > 200) {
        // 找一个朝向：导弹直飞 2 秒后的位置离敌人明显比离我近
        let bestA = null, bs = -1e9;
        for (let n = 0; n < NSLOT; n += 2) {
          const a = me.angle + 4 * n, c = Math.cos(a * DEG), s = Math.sin(a * DEG);
          if (!turretClear(W, me.x, me.y, c, s)) continue;
          bx = me.x + 19.2 * c; by = me.y + 19.2 * s; bvx = c * 120; bvy = s * 120;
          let nearMe = false;
          for (let k = 1; k <= 120; k++) { stepBullet(W, 4); if (k > 12 && Math.hypot(bx - me.x, by - me.y) < 34) { nearMe = true; break; } }
          if (nearMe) continue;
          let de = 1e9; for (const e of en) de = Math.min(de, Math.hypot(e.x - bx, e.y - by));
          const dm = Math.hypot(me.x - bx, me.y - by);
          let dn = n > NSLOT / 2 ? NSLOT - n : n;
          const sc = dm - de - dn * 2;
          if (dm > de + 120 && de < 220 && sc > bs) { bs = sc; bestA = n; }
        }
        if (bestA === 0) { if (!st.lastFire) { out.fire = true; st.homF = f; } }
        else if (bestA !== null) aimAng = me.angle + 4 * bestA;
        else special = false;                             // 没有安全朝向：先靠近/换位置
      }
    } else if (wpn === 'RCMissile' && tgt) {
      special = true; dbg.note = '准备遥控导弹';
      // 朝通往敌人的第一步方向发射；周围有子弹威胁时先不发
      let danger = false;
      for (let i = 0; i < thr.length; i++) if (!thr[i].soft) danger = true;
      const tc = cellOf(W, tgt.x, tgt.y);
      if (wayTo(W, me, tc, tgt.x, tgt.y, wp, null)) {
        aimAng = Math.atan2(wp.y - me.y, wp.x - me.x) / DEG;
        const off = Math.abs(norm180(aimAng - me.angle));
        const c = meC, s = meS;
        if (off < 10 && !danger && !st.lastFire && turretClear(W, me.x, me.y, c, s) && !boxHitsWall(W, me.x + 26 * c, me.y + 26 * s, c, s, 8, 6)) out.fire = true;
      } else special = false;
    } else if (wpn === 'FragBomb') {
      special = true; dbg.note = '破片弹';
      let bomb = null;
      for (const b of (obs.bullets || [])) if (b.kind === 'large' && b.owner === me.id) bomb = b;
      if (st.fragF >= 0) {
        if (!bomb) { if (!st.lastFire && f - st.fragF > 6) out.fire = true; }      // 炸弹没了但武器没换回：再按一次复位
        else {
          let de = 1e9, near = null;
          for (const e of en) { const d = Math.hypot(e.x - bomb.x, e.y - bomb.y); if (d < de) { de = d; near = e; } }
          const dm = Math.hypot(me.x - bomb.x, me.y - bomb.y);
          const safe = dm > 150 || !los(W, bomb.x, bomb.y, me.x, me.y, 1);
          if (near && de < 62 && safe && los(W, bomb.x, bomb.y, near.x, near.y, 1) && !st.lastFire) out.fire = true;
        }
        special = false;
      }
    }

    // 普通意图
    if (!fleeFrom) {
      if (special && aimAng !== null) { /* 由特殊武器决定朝向 */ }
      else if (pu) { navC = cellOf(W, pu.x, pu.y); navX = pu.x; navY = pu.y; dbg.note = '捡道具 ' + pu.weapon; }
      else if (sol >= 0 && solK <= (wpn === 'GatlingGun' ? 55 : rcE ? 240 : cautious ? 80 : 180) && canShoot) { aimAng = solAng; dbg.note = '瞄准' + (solK > 40 ? '（反弹/远射）' : ''); dbg.target = st.scId[sol]; }
      else if (tgt && (!cautious || rcE) && tgt.pd < 999) { navC = cellOf(W, tgt.x, tgt.y); navX = tgt.x; navY = tgt.y; dbg.note = '接近目标'; dbg.target = tgt.id; }
      else if (tgt && cautious) {
        // 守株待兔：炮口对着最近敌人过来的方向
        if (tgt.pd < 999 && wayTo(W, me, cellOf(W, tgt.x, tgt.y), tgt.x, tgt.y, wp, null)) aimAng = Math.atan2(wp.y - me.y, wp.x - me.x) / DEG;
        dbg.note = '观望'; dbg.target = tgt.id;
      } else if (tgt) { aimAng = Math.atan2(tgt.y - me.y, tgt.x - me.x) / DEG; dbg.note = '够不着'; }
    }

    if (navC >= 0) {
      const pth = [];
      if (wayTo(W, me, navC, navX, navY, wp, pth)) {
        steerTo(me, wp.x, wp.y, allowRev, des);
        goal = { k: 'nav', x: wp.x, y: wp.y };
        dbg.path = pth;
      }
    } else if (aimAng !== null) {
      const d = norm180(aimAng - me.angle);
      des.tr = Math.abs(d) > 2 ? (d > 0 ? 1 : -1) : 0;
      goal = { k: 'aim', a: aimAng };
      // 直视且较远时边瞄边压上
      if (!special && sol >= 0 && solK > 42 && solK < 100 && Math.abs(d) < 6 && tgt && nAlive <= 3 && los(W, me.x, me.y, tgt.x, tgt.y, 12)) des.mv = 1;
    }

    // —— 卡住检测 ——
    if (st.unstick > 0) { st.unstick--; des.mv = -1; des.tr = st.unDir; }
    else if (goal.k === 'nav') {
      if (f - st.stuckF >= 40) {
        if (Math.hypot(me.x - st.stuckX, me.y - st.stuckY) < 4) { st.unstick = 16; st.unDir = Math.random() < 0.5 ? 1 : -1; }
        st.stuckX = me.x; st.stuckY = me.y; st.stuckF = f;
      }
    } else { st.stuckF = f; st.stuckX = me.x; st.stuckY = me.y; }

    // —— 躲弹：先验证"按意图走"是否安全，不安全才搜索动作库 ——
    let mv = des.mv, tr = des.tr;
    if (thr.length || mines.length) {
      let turnN = 8;
      if (goal.k === 'aim') turnN = Math.min(45, Math.round(Math.abs(norm180(goal.a - me.angle)) / 4));
      const gate = { tr: des.tr, n: des.tr ? turnN : (des.mv ? 12 : 0), mA: des.mv, mB: goal.k === 'aim' ? 0 : des.mv, n2: 0 };
      let bestSc = evalPlan(W, st, me, gate, thr, mines, goal);
      const unsafe = evDead || evSoft > 0 || evMin < 7, gateDead = evDead;
      let follow = false;
      if (!gateDead) st.bseq = null;
      else if (st.bseq) {
        const off = f - st.bseqF;
        if (off < st.bseq.length * SEG && !evalSeq(W, st, me, st.bseq, off, thr, mines)) {
          const a = ACTS[st.bseq[Math.floor(off / SEG)]];
          mv = a[0]; tr = a[1]; follow = true; dbg.note = '躲子弹（穿缝）';
        } else st.bseq = null;
      }
      evDead = gateDead;
      if (!follow && unsafe) {
        bestSc += 5;
        let bDead = evDead;
        for (let p = 0; p < PLANS.length; p++) {
          const P = PLANS[p];
          let sc = evalPlan(W, st, me, P, thr, mines, goal);
          const m1 = firstMv(P), t1 = firstTr(P);
          if (m1 === st.lastMv && t1 === st.lastTr) sc += 3;
          if (sc > bestSc) { bestSc = sc; mv = m1; tr = t1; bDead = evDead; }
        }
        if (bDead) {
          beamSearch(W, st, me, thr, mines, goal);
          if (beamSeq && (!beamDead || beamDead > bDead + 2)) { const a = ACTS[beamSeq[0]]; mv = a[0]; tr = a[1]; st.bseq = beamSeq; st.bseqF = f; bDead = beamDead; }
        }
        if (bDead) dbg.note = '躲不开了…'; else if (mv !== des.mv || tr !== des.tr) dbg.note = '躲子弹';
      }
    }

    // 自己的射线发射前后：不前进、不转向，免得开进自己的光束（只允许后退）
    if (wpn === 'DeathRay' && st.rayT >= 0 && f - st.rayT >= 78 && (f - st.rayT < 125 || obs.deathRays > 0)) { if (mv > 0) mv = 0; tr = 0; }
    // —— 本帧执行后的姿态（引擎先转向、再移动、最后开火）——
    setT(TB, me.x, me.y, me.angle, me.speed || 0, st.held); TB.m = st.mNow;
    simStep(W, TB, mv, tr);
    st.pm = TB.m; st.ppx = TB.x; st.ppy = TB.y; st.pf = f;
    const px = TB.x, py = TB.y, pc = TB.c, ps = TB.sn, pa = TB.a;
    const clear = turretClear(W, px, py, pc, ps);

    // —— 开火判断（普通子弹 / 三连发 / 机枪 / 破片弹首发）——
    if (!out.fire && en.length && clear && !st.lastFire) {
      if (wpn === 'Default' && me.canFire) {
        const mz = MUZ.Default;
        pendRet = 0;
        simShot(W, px + mz * pc, py + mz * ps, pa, BR, BV, kFire, en, px, py, pc, ps, true, true, 18);
        if (shotId && !shotSelf) {
          const kh = shotK, id = shotId;
          let e = null; for (const q of en) if (q.id === id) e = q;
          saveCand(0); candR = BR;
          let ok = false, escN = 0;
          if (kh <= 22) ok = true;
          else {
            escN = enemyEscapes(W, e, kh + 8, 1, tracks, st);
            // 实测：只要这一发按预判能命中、又不会弹回自己，就该打——压制火力越足赢得越多
            ok = myLive < 60;
          }
          if (ok && kh > 14) {
            // 没打中的话，这颗子弹多久会弹回我这里？太快就不打
            const strong = escN <= 3;
            const look = strong ? 70 : 240;
            simShot(W, px + mz * pc, py + mz * ps, pa, BR, BV, look, NOEN, px, py, pc, ps, true, false, 0);
            if (shotSelf && (shotSelf < 55 || !strong)) ok = false;
          }
          if (ok && escN > 3) {
            // 会绕回我身边的子弹要限额：把它整个寿命模拟完，"还会回来"的子弹同时最多 3 颗（场上 ≥4 辆时 2 颗，单挑时 8 颗）
            const ret = lastReturn(W, px + mz * pc, py + mz * ps, pa, px, py, 70);
            if (ret) { if (retLoad(st, f, px, py) >= (nAlive >= 4 ? 2 : nAlive === 2 ? 8 : 3)) ok = false; else pendRet = ret; }
          }
          if (ok) { out.fire = true; dbg.target = id; }
        } else if (!shotId && !shotSelf && shotMinD < 15 && myLive < 60) {
          // 压制射击：打不中预判位置、但会贴着敌人飞过的子弹也打（同样要求 4 秒内不弹回自己）
          simShot(W, px + mz * pc, py + mz * ps, pa, BR, BV, 240, NOEN, px, py, pc, ps, true, false, 0);
          let ok2 = !shotSelf;
          if (ok2) {
            const ret = lastReturn(W, px + mz * pc, py + mz * ps, pa, px, py, 70);
            if (ret) { if (retLoad(st, f, px, py) >= (nAlive >= 4 ? 2 : nAlive === 2 ? 8 : 3)) ok2 = false; else pendRet = ret; }
          }
          if (ok2) out.fire = true;
        }
      } else if (wpn === 'Tribullet') {
        let hit = 0, bad = false, kmin = 999;
        for (let q = 0; q < 3; q++) {
          const a = pa + (q - 1) * 10;
          simShot(W, px + 18.3 * pc, py + 18.3 * ps, a, BR, BV, 110, en, px, py, pc, ps, true, false, 18);
          if (shotSelf && shotSelf < 70) bad = true;
          if (shotId) { hit++; if (shotK < kmin) kmin = shotK; }
        }
        if (hit && !bad && (kmin < 70 || myLive < 4)) out.fire = true;
      } else if (wpn === 'GatlingGun') {
        simShot(W, px + 16.9 * pc, py + 16.9 * ps, pa, 2, 199, 70, en, px, py, pc, ps, true, false, 12);
        if (shotId && shotK < 60 && !shotSelf) st.gat = f;
      } else if (wpn === 'FragBomb' && st.fragF < 0) {
        simShot(W, px + 18.9 * pc, py + 18.9 * ps, pa, 5, 127.3, 170, en, px, py, pc, ps, true, false, 10);
        if ((shotId || shotMinD < 30) && !shotSelf) { out.fire = true; st.fragF = f; }
      }
    }
    if (wpn === 'GatlingGun' && clear && st.gat >= 0 && f - st.gat < 10) out.fire = true;   // 机枪按住
    if (!clear && wpn !== 'Mines' && wpn !== 'DeathRay' && wpn !== 'WallBreaker') out.fire = false;
    if (wpn === 'WallBreaker' && out.fire && !wallBreakable(W, px, py, pa)) out.fire = false;

    // —— 输出按键（处理换向/撞墙后的"松一帧"）——
    const e = effMove(mv, st.held, me.speed || 0);
    out.up = e > 0; out.down = e < 0;
    out.right = tr > 0; out.left = tr < 0;
    st.held = e; st.lastMv = mv; st.lastTr = tr;
    st.lastFire = out.fire;
    if (out.fire) { st.lastShotF = f; if (pendRet && wpn === 'Default') st.ret.push({ exp: f + pendRet, x: px, y: py }); }
    pendRet = 0;
    return out;
  }
  const NOEN = [];
  let pendRet = 0;
  // 还会回到我当前位置附近的自己子弹数
  function retLoad(st, f, x, y) {
    let n = 0, w = 0;
    for (let i = 0; i < st.ret.length; i++) {
      const r = st.ret[i];
      if (r.exp <= f) continue;
      st.ret[w++] = r;
      const dx = r.x - x, dy = r.y - y;
      if (dx * dx + dy * dy < 10000) n++;
    }
    st.ret.length = w;
    return n;
  }

  // 拆墙器：炮管前方第一段墙是不是可拆的内墙
  function wallBreakable(W, x, y, ang) {
    const dx = Math.cos(ang * DEG), dy = Math.sin(ang * DEG);
    let bt = 1200, bi = -1;
    for (let i = 0; i < W.n; i++) {
      const x0 = W.X0[i], x1 = W.X1[i], y0 = W.Y0[i], y1 = W.Y1[i];
      if (x1 - x0 < 4 && y1 - y0 < 4) continue;
      let t0 = 0, t1 = bt;
      if (Math.abs(dx) < 1e-12) { if (x < x0 || x > x1) continue; }
      else { let a = (x0 - x) / dx, b = (x1 - x) / dx; if (a > b) { const q = a; a = b; b = q; } if (a > t0) t0 = a; if (b < t1) t1 = b; if (t0 > t1) continue; }
      if (Math.abs(dy) < 1e-12) { if (y < y0 || y > y1) continue; }
      else { let a = (y0 - y) / dy, b = (y1 - y) / dy; if (a > b) { const q = a; a = b; b = q; } if (a > t0) t0 = a; if (b < t1) t1 = b; if (t0 > t1) continue; }
      if (t0 > 1e-6 && t0 < bt) { bt = t0; bi = i; }
    }
    if (bi < 0) return false;
    const x0 = W.X0[bi], x1 = W.X1[bi], y0 = W.Y0[bi], y1 = W.Y1[bi];
    if (x1 - x0 > y1 - y0) { const cy = (y0 + y1) / 2; return Math.abs(cy - W.oy) > 3 && Math.abs(cy - (W.oy + W.rows * W.cell)) > 3; }
    const cx = (x0 + x1) / 2; return Math.abs(cx - W.ox) > 3 && Math.abs(cx - (W.ox + W.cols * W.cell)) > 3;
  }

  TT.registerAI('fablev2', {
    thinkEvery: 0,
    init(info) { if (info && info.state) initState(info.state); },
    act(obs, state) {
      try { return think(obs, state || {}); }
      catch (err) { if (typeof FABLE_DEV !== 'undefined') throw err; return none(); }
    },
  });
})();
