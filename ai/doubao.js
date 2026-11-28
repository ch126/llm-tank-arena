/* ================= doubao.js — 迷宫坦克 AI（第三版，按第二轮诊断重写） =================
 * 本轮改动与原因：
 * 1) 自弹硬闸门：上一轮 30% 的死亡是被自己子弹打死（9 次在开火后 0.3s 内、只反弹 1 次、
 *    开火时离墙仅 26-32px）。现在开火前用"转完+走完"后的炮口位姿，把子弹 1.5s 内最多 4 次
 *    反弹的轨迹采样出来，同时按当前按键推算自车未来 1.5s 的轨迹，两条轨迹按时间对齐比对，
 *    只要可能相交就绝不开火；炮管前方 72px 内有正对的墙也不打（子弹必然原路弹回）。
 * 2) 炮口入墙：判定余量从 0.8px 提到 2.5px，并检查炮口前后三个点，杜绝当场自杀。
 * 3) 躲弹升为最高优先级：视野从 1.2s 拉到 1.5s，按时间对齐比较；追击时避开敌人炮口直线。
 * 4) 会去捡道具（上一轮一次没捡），7 种武器全部加了安全门。
 * 第三轮修复：① 自伤判定跳过刚出膛的前 3 个采样点，消除"炮口距中心 21px<阈值 28.5px"的
 *    误判（此前会导致完全不开火）；② 车身/子弹轨迹数组索引统一为扁平 [i]（原来写 [i]、
 *    读 2*i，时间对不上）；③ 网格尺寸改读 obs.cols/obs.rows（宽屏），不再写死 9×9；
 *    保留观战接口 state.debug = { path, target, note }。
 * 整体策略：安全 > "确认能命中"的射击 > 走位。BFS 寻路接近，交火保持约 200px 并侧向游走。
 * ====================================================================================== */
(function () {
  'use strict';

  var FRAME = 1 / 60, DT = 1 / 30, NS = 46;        // 帧长 / 采样步长 / 采样步数(1.5s)
  var TURN = 240, SPEED = 125, BULLET = 195;       // 引擎参数
  var BODY_R = 12.5, BR = 3.5, MUZ = 15;           // 车体半径 / 子弹半径 / 炮口前伸
  var D2R = Math.PI / 180, R2D = 180 / Math.PI;
  var BODY_CLEAR = 19;                             // 自车危险判定半径（>真实 12.5，留余量）
  var MAX_OWN = 3;                                 // 场上自己子弹上限，越少越安全

  function hypot(a, b) { return Math.sqrt(a * a + b * b); }
  function wrapd(a) { a %= 360; if (a > 180) a -= 360; else if (a < -180) a += 360; return a; }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function dst(ax, ay, bx, by) { return hypot(ax - bx, ay - by); }

  /* ============================ 墙几何 ============================ */
  function Geom(walls) {
    var v = [], i, w, x0, y0, x1, y1, tmp;
    for (i = 0; i < walls.length; i++) {
      w = walls[i]; if (!w) continue;
      x0 = +w.x0; y0 = +w.y0; x1 = +w.x1; y1 = +w.y1;
      if (!isFinite(x0) || !isFinite(y0) || !isFinite(x1) || !isFinite(y1)) continue;
      if (x1 < x0) { tmp = x0; x0 = x1; x1 = tmp; }
      if (y1 < y0) { tmp = y0; y0 = y1; y1 = tmp; }
      if (x1 - x0 <= 0 && y1 - y0 <= 0) continue;
      v.push(x0, y0, x1, y1);
    }
    this.n = v.length / 4;
    this.a = new Float64Array(v);
  }

  var HN = { t: -1, nx: 0, ny: 0 };
  // 射线与墙矩形的最近交点（slab 法）。dx,dy 带 px/s 量纲时，返回值单位是"秒"
  function rayHit(px, py, dx, dy, g, maxT) {
    var a = g.a, n = g.n, i, o, best = maxT, bx = 0, by = 0, got = false;
    for (i = 0; i < n; i++) {
      o = i * 4;
      var x0 = a[o], y0 = a[o + 1], x1 = a[o + 2], y1 = a[o + 3];
      var en = 0, ex = 1e18, ax = 0, t1, t2, u1, u2, sw;
      if (dx !== 0) {
        t1 = (x0 - px) / dx; t2 = (x1 - px) / dx;
        if (t1 > t2) { sw = t1; t1 = t2; t2 = sw; }
        en = t1; ex = t2; ax = 1;
      } else if (px < x0 || px > x1) continue;
      if (dy !== 0) {
        u1 = (y0 - py) / dy; u2 = (y1 - py) / dy;
        if (u1 > u2) { sw = u1; u1 = u2; u2 = sw; }
        if (u1 > en) { en = u1; ax = 0; }
        if (u2 < ex) ex = u2;
      } else if (py < y0 || py > y1) continue;
      if (en > ex || en < 0 || en >= best) continue;
      best = en; got = true;
      if (ax) { bx = dx > 0 ? -1 : 1; by = 0; } else { bx = 0; by = dy > 0 ? -1 : 1; }
    }
    HN.t = got ? best : -1; HN.nx = bx; HN.ny = by;
    return HN.t;
  }

  // 点是否落在墙矩形内（pad = 外扩余量）
  function inWall(px, py, g, pad) {
    var a = g.a, n = g.n, i, o;
    for (i = 0; i < n; i++) {
      o = i * 4;
      if (px > a[o] - pad && px < a[o + 2] + pad && py > a[o + 1] - pad && py < a[o + 3] + pad) return true;
    }
    return false;
  }

  function losClear(ax, ay, bx, by, g) {
    var d = dst(ax, ay, bx, by);
    if (d < 2) return true;
    return rayHit(ax, ay, (bx - ax) / d, (by - ay) / d, g, d - 7) < 0;
  }

  /* ============================ 迷宫 & BFS ============================ */
  function wAt(maze, x, y, dir, cols, rows) { // 0 上 1 右 2 下 3 左
    if (!maze || x < 0 || x > cols || y < 0 || y > rows) return true;
    var r = maze[x];
    if (!r) return true;
    if (dir === 0) { var s0 = r[y]; return !!(s0 && s0.indexOf('R') >= 0); }
    if (dir === 2) { var s2 = r[y + 1]; return !!(s2 && s2.indexOf('R') >= 0); }
    if (dir === 3) { var s3 = r[y]; return !!(s3 && s3.indexOf('D') >= 0); }
    var r1 = maze[x + 1], s1 = r1 && r1[y];
    return !!(s1 && s1.indexOf('D') >= 0);
  }

  function bfsAll(maze, sx, sy, cols, rows) {
    var N = cols * rows;
    var dist = new Int16Array(N), prev = new Int16Array(N), q = new Int16Array(N), i;
    for (i = 0; i < N; i++) { dist[i] = -1; prev[i] = -1; }
    var s = sx + sy * cols;
    if (s < 0 || s >= N) return null;
    dist[s] = 0; q[0] = s;
    var h = 0, tl = 1;
    while (h < tl) {
      var c = q[h++], x = c % cols, y = (c / cols) | 0, d = dist[c];
      for (var k = 0; k < 4; k++) {
        var nx = x + (k === 1 ? 1 : k === 3 ? -1 : 0);
        var ny = y + (k === 2 ? 1 : k === 0 ? -1 : 0);
        if (nx < 0 || nx > cols - 1 || ny < 0 || ny > rows - 1) continue;
        if (wAt(maze, x, y, k, cols, rows)) continue;
        var ni = nx + ny * cols;
        if (dist[ni] >= 0) continue;
        dist[ni] = d + 1; prev[ni] = c; q[tl++] = ni;
      }
    }
    return { dist: dist, prev: prev };
  }

  // 返回 [x,y,x,y,...]，首点是自己的格心
  function buildPath(bfs, idx, ox, oy, cell, cols) {
    if (!bfs || idx < 0 || idx >= bfs.dist.length || bfs.dist[idx] < 0) return null;
    var out = [], cur = idx, guard = 0;
    while (cur >= 0 && guard++ < 100) {
      var x = cur % cols, y = (cur / cols) | 0;
      out.push(ox + cell * (x + 0.5), oy + cell * (y + 0.5));
      if (bfs.dist[cur] === 0) break;
      cur = bfs.prev[cur];
    }
    out.reverse();
    return out.length >= 4 ? out : null;
  }

  /* ============================ 轨迹采样 ============================ */
  // 采样子弹 0..NS*DT 秒内的位置（含最多 bounce 次镜面反弹）
  function ballPath(sx, sy, ang, g, px, py, bounce) {
    if (!isFinite(ang)) ang = 0;
    var dx = Math.cos(ang * D2R) * BULLET, dy = Math.sin(ang * D2R) * BULLET;
    var x = sx, y = sy, i, b, th, remain, nx, ny, dot;
    for (i = 0; i < NS; i++) {
      remain = DT; b = 0;
      while (b <= bounce && remain > 1e-6) {
        th = rayHit(x, y, dx, dy, g, remain);
        if (th >= 0) {
          x += dx * th; y += dy * th;
          nx = HN.nx; ny = HN.ny;
          dot = dx * nx + dy * ny;
          dx -= 2 * dot * nx; dy -= 2 * dot * ny;
          x += dx * 1e-4; y += dy * 1e-4;
          remain -= th; b++;
        } else { x += dx * remain; y += dy * remain; remain = 0; }
      }
      px[i] = x; py[i] = y;
    }
  }

  // 车身按 mv/tn 继续走 1.5s 的轨迹（撞墙就停住，保守处理）
  function bodyPath(me, mv, tn, g, px, py, bx0, by0, bx1, by1) {
    var x = me.x, y = me.y, a = me.angle, i, nx, ny;
    for (i = 0; i < NS; i++) {
      a += TURN * tn * DT;
      nx = x + Math.cos(a * D2R) * SPEED * mv * DT;
      ny = y + Math.sin(a * D2R) * SPEED * mv * DT;
      nx = clamp(nx, bx0 + 14, bx1 - 14); ny = clamp(ny, by0 + 14, by1 - 14);
      if (inWall(nx, ny, g, BODY_R)) { px[i] = x; py[i] = y; }
      else { x = nx; y = ny; px[i] = x; py[i] = y; }
    }
  }

  /* ============================ 瞄准 ============================ */
  // 从炮口沿 ang 飞 maxT 秒（最多 bounce 次反弹），是否在途中命中某个敌人
  function traceHit(mx, my, ang, g, enemies, maxT, bounce) {
    var dx = Math.cos(ang * D2R) * BULLET, dy = Math.sin(ang * D2R) * BULLET;
    var x = mx, y = my, t = 0, b = 0, i, e, R = 10.5, u, bestU, bestId, disc, A, B, C, ox, oy, seg, th;
    while (b <= bounce && t < maxT) {
      th = rayHit(x, y, dx, dy, g, maxT - t);
      seg = th >= 0 ? th : (maxT - t);
      bestU = 1e9; bestId = -1;
      for (i = 0; i < enemies.length; i++) {
        e = enemies[i];
        ox = x - e.x; oy = y - e.y;
        A = dx * dx + dy * dy;
        B = 2 * (ox * dx + oy * dy);
        C = ox * ox + oy * oy - R * R;
        disc = B * B - 4 * A * C;
        if (disc < 0) continue;
        u = (-B - Math.sqrt(disc)) / (2 * A);
        if (u < 0 || u > seg || u >= bestU) continue;
        bestU = u; bestId = i;
      }
      if (bestId >= 0 && bestU > 0.012) return { t: t + bestU, id: enemies[bestId].id };
      if (th < 0) break;
      x += dx * th; y += dy * th;
      var nxx = HN.nx, nyy = HN.ny, dot = dx * nxx + dy * nyy;
      dx -= 2 * dot * nxx; dy -= 2 * dot * nyy;
      x += dx * 1e-4; y += dy * 1e-4;
      t += th; b++;
    }
    return null;
  }

  function planAim(me, enemies, g, st) {
    var mx = me.x + Math.cos(me.angle * D2R) * MUZ;
    var my = me.y + Math.sin(me.angle * D2R) * MUZ;
    var best = null, i, j, k, e, ev, d, fl, ang0, offs, a, r, sc;
    var OFF = [0, 4, -4, 9, -9, 16, -16, 26, -26, 40, -40];
    for (i = 0; i < enemies.length; i++) {
      e = enemies[i]; ev = st.ev[e.id] || { vx: 0, vy: 0 };
      d = dst(mx, my, e.x, e.y);
      if (d > 620) continue;
      fl = d / BULLET;
      for (k = 0; k < 2; k++) fl = dst(mx, my, e.x + ev.vx * fl, e.y + ev.vy * fl) / BULLET;
      ang0 = Math.atan2(e.y + ev.vy * fl - my, e.x + ev.vx * fl - mx) * R2D;
      for (j = 0; j < OFF.length; j++) {
        a = ang0 + OFF[j];
        r = traceHit(mx, my, a, g, enemies, Math.min(1.6, d / BULLET * 2.2 + 0.35), 2);
        if (!r) continue;
        sc = r.t + 0.004 * Math.abs(wrapd(a - me.angle)) + (OFF[j] === 0 ? 0 : 0.12);
        if (r.t < 0.14) sc += 0.9;                 // 贴脸射击不稳，降权
        if (!best || sc < best.sc) best = { a: a, t: r.t, sc: sc, id: r.id };
      }
      // 目标较近但被墙挡住：再来一次 15° 粗扫（覆盖反弹角度）
      if (d < 300) {
        for (j = 0; j < 24; j++) {
          a = -180 + j * 15;
          r = traceHit(mx, my, a, g, enemies, 1.4, 2);
          if (!r || r.id !== e.id) continue;
          sc = r.t + 0.004 * Math.abs(wrapd(a - me.angle)) + 0.35;
          if (!best || sc < best.sc) best = { a: a, t: r.t, sc: sc, id: r.id };
        }
      }
    }
    return best;
  }

  /* ============================ 自伤闸门（核心） ============================ */
  // 用最终炮口 + 最终角度，检查子弹 1.5s 反弹轨迹会不会打到自己
  // hitT = 预计命中敌人的时刻（子弹在那时消失，之后不会反弹回来），<=0 表示不知道
  function selfUnsafe(me, mx, my, ang, mv, tn, g, st, bx0, by0, bx1, by1, hitT) {
    var i, j, pass, m2, dd, lim;
    // 1) 炮口正对着很近的墙：子弹会原路弹回（诊断里的 26-32px 情形）
    //    例外：子弹在这面墙之前就打中了敌人（hitT 更早），那就安全
    var cd = Math.cos(ang * D2R), sd = Math.sin(ang * D2R);
    var th = rayHit(mx, my, cd * BULLET, sd * BULLET, g, 1.0);
    if (th >= 0 && th * BULLET < 72 && Math.abs(cd * HN.nx + sd * HN.ny) > 0.45) {
      if (!(hitT > 0 && hitT <= th)) return true;
    }
    // 2) 轨迹比对：子弹 vs 自车（按当前按键走 / 原地不动 两种假设）
    lim = (hitT > 0) ? Math.min(NS, Math.ceil(hitT / DT) + 2) : NS;
    for (pass = 0; pass < 2; pass++) {
      m2 = pass === 0 ? mv : 0;
      var ln = pass === 0 ? lim : Math.min(lim, 18);      // 原地不动只看 0.6s（之后来得及躲）
      ballPath(mx, my, ang, g, st.bpx, st.bpy, 4);
      bodyPath(me, m2, tn, g, st.bdx, st.bdy, bx0, by0, bx1, by1);
      for (i = 3; i < ln; i++) {                       // 跳过刚出膛的前 3 个采样点（炮口距中心本来就近）
        for (j = i - 1; j <= i + 1; j++) {
          if (j < 3 || j >= ln) continue;
          dd = dst(st.bdx[i], st.bdy[i], st.bpx[j], st.bpy[j]);
          if (dd < BODY_CLEAR + BR + 6) return true;
        }
      }
    }
    return false;
  }

  /* ============================ 威胁表 ============================ */
  var TMAX = 14;
  function makeThreats(st, obs, g, me, enemies) {
    if (!st.th) {
      st.th = [];
      for (var i = 0; i < TMAX; i++) {
        st.th.push({ px: new Float64Array(NS), py: new Float64Array(NS), r2: 0, kind: 0 });
      }
    }
    var list = st.th, cnt = 0, i, k, o, b, ms, mn, x0, y0, sp;
    var bullets = obs.bullets || [], missiles = obs.missiles || [], mines = obs.mines || [];

    for (i = 0; i < bullets.length && cnt < TMAX; i++) {
      b = bullets[i]; if (!b) continue;
      x0 = +b.x; y0 = +b.y;
      if (!isFinite(x0) || !isFinite(y0)) continue;
      if (dst(x0, y0, me.x, me.y) > 300) continue;      // 1.5s 内够不着
      var vx = +b.vx || 0, vy = +b.vy || 0;
      if (!isFinite(vx) || !isFinite(vy)) { vx = 0; vy = 0; }
      o = list[cnt++];
      ballPath(x0, y0, Math.atan2(vy, vx) * R2D, g, o.px, o.py, 4);
      o.r2 = (b.owner === me.id ? BR + 16 : BR + 14);    // 自己的子弹更危险
      o.r2 *= o.r2; o.kind = 1;
    }
    for (i = 0; i < missiles.length && cnt < TMAX; i++) {
      ms = missiles[i]; if (!ms) continue;
      x0 = +ms.x; y0 = +ms.y;
      if (!isFinite(x0) || !isFinite(y0)) continue;
      if (dst(x0, y0, me.x, me.y) > 340) continue;
      o = list[cnt++];
      ballPath(x0, y0, (+ms.angle || 0), g, o.px, o.py, 1);
      o.r2 = 14 * 14; o.kind = 2;
    }
    for (i = 0; i < mines.length && cnt < TMAX; i++) {
      mn = mines[i]; if (!mn || !mn.armed) continue;
      x0 = +mn.x; y0 = +mn.y;
      if (!isFinite(x0) || !isFinite(y0)) continue;
      if (dst(x0, y0, me.x, me.y) > 140) continue;
      o = list[cnt++];
      for (k = 0; k < NS; k++) { o.px[k] = x0; o.py[k] = y0; }
      o.r2 = 25 * 25; o.kind = 3;
    }
    // 敌人炮口直线 = 别人的枪口正对着我
    for (i = 0; i < enemies.length && cnt < TMAX; i++) {
      var e = enemies[i];
      var eAng = +e.angle || 0;
      var rel = Math.abs(wrapd(eAng - Math.atan2(me.y - e.y, me.x - e.x) * R2D));
      if (rel > 26) continue;
      if (!losClear(e.x, e.y, me.x, me.y, g)) continue;
      o = list[cnt++];
      ballPath(e.x + Math.cos(eAng * D2R) * MUZ, e.y + Math.sin(eAng * D2R) * MUZ, eAng, g, o.px, o.py, 1);
      o.r2 = 15 * 15; o.kind = 4;
    }
    return { list: list, n: cnt };
  }

  // 某个按键组合在 1.5s 内最危险时刻（秒），99 = 安全
  function riskOf(st, me, mv, tn, th, g, bx0, by0, bx1, by1) {
    bodyPath(me, mv, tn, g, st.bdx, st.bdy, bx0, by0, bx1, by1);
    var worst = 99, i, j, T, dx, dy, r2;
    for (j = 0; j < th.n; j++) {
      T = th.list[j]; r2 = T.r2;
      for (i = 0; i < NS; i++) {
        dx = st.bdx[i] - T.px[i]; dy = st.bdy[i] - T.py[i];
        if (dx * dx + dy * dy < r2) { if (i * DT < worst) worst = i * DT; break; }
      }
    }
    return worst;
  }

  /* ============================ 主流程 ============================ */
  function act(obs, state) {
    var out = { up: false, down: false, left: false, right: false, fire: false };
    if (!state || typeof state !== 'object') state = {};
    try { step(obs, state, out); } catch (e) { /* 任何异常都不许崩 */ }
    return out;
  }

  function step(obs, st, out) {
    var tanks = obs.tanks || [], i, t, me = null;
    for (i = 0; i < tanks.length; i++) {
      t = tanks[i];
      if (t && (t.me || t.id === obs.me)) { me = t; break; }
    }
    if (!me || !me.alive) { st.firePrev = false; st.debug = null; return; }

    st.f = (st.f || 0) + 1;
    st.t = (st.t || 0) + FRAME;
    st.firePrev = !!st.firePrev;
    if (st.lastWeapon !== me.weapon) { st.lastWeapon = me.weapon; st.weaponSince = st.t; }

    /* ---- 墙几何 ---- */
    var walls = obs.walls || [];
    if (!st.g || st.gn !== walls.length || (st.f % 150) === 0) {
      st.g = new Geom(walls); st.gn = walls.length;
    }
    var g = st.g;
    if (!st.bpx) {
      st.bpx = new Float64Array(NS); st.bpy = new Float64Array(NS);
      st.bdx = new Float64Array(NS); st.bdy = new Float64Array(NS);
    }
    if (!st.ev) st.ev = {};

    /* ---- 场地 / 格子 ---- */
    var cell = (+obs.cell > 20 && +obs.cell < 200) ? +obs.cell : 72;
    var cols = (+obs.cols > 2 && +obs.cols < 30) ? +obs.cols : 9;
    var rows = (+obs.rows > 2 && +obs.rows < 30) ? +obs.rows : 9;
    var ox = (obs.origin && isFinite(obs.origin.x)) ? obs.origin.x : 0;
    var oy = (obs.origin && isFinite(obs.origin.y)) ? obs.origin.y : 0;
    var bx0 = (obs.board && isFinite(obs.board.x0)) ? obs.board.x0 : ox;
    var by0 = (obs.board && isFinite(obs.board.y0)) ? obs.board.y0 : oy;
    var bx1 = (obs.board && isFinite(obs.board.x1)) ? obs.board.x1 : ox + cell * cols;
    var by1 = (obs.board && isFinite(obs.board.y1)) ? obs.board.y1 : oy + cell * rows;

    /* ---- 敌人 + 速度估计 ---- */
    var enemies = [], e2, rec, sp;
    for (i = 0; i < tanks.length; i++) {
      t = tanks[i];
      if (!t || t.me || !t.alive || t.id === me.id) continue;
      if (!isFinite(+t.x) || !isFinite(+t.y)) continue;
      e2 = { id: t.id, x: +t.x, y: +t.y, angle: +t.angle || 0, weapon: t.weapon, alive: true };
      rec = st.ev[e2.id];
      if (rec) {
        var nvx = (e2.x - rec.x) / FRAME, nvy = (e2.y - rec.y) / FRAME;
        if (Math.abs(nvx) < 170 && Math.abs(nvy) < 170 && st.t - (rec.t || 0) < 0.3) {
          rec.vx = rec.vx * 0.65 + nvx * 0.35; rec.vy = rec.vy * 0.65 + nvy * 0.35;
          sp = hypot(rec.vx, rec.vy);
          if (sp > 140) { rec.vx *= 140 / sp; rec.vy *= 140 / sp; }
        } else { rec.vx = 0; rec.vy = 0; }
        rec.x = e2.x; rec.y = e2.y; rec.t = st.t;
      } else st.ev[e2.id] = { x: e2.x, y: e2.y, vx: 0, vy: 0, t: st.t };
      enemies.push(e2);
    }
    if (enemies.length === 0) { st.firePrev = false; st.debug = null; return; }

    /* ---- RCMissile 制导中：车身锁死，只能把导弹转过去 ---- */
    if (me.weapon === 'RCMissile' && me.steeringMissile) {
      var ms = obs.missiles || [], rc = null, bd = 1e9, tgt = null;
      for (i = 0; i < ms.length; i++) if (ms[i] && ms[i].kind === 'rc' && ms[i].owner === me.id) rc = ms[i];
      if (rc) {
        for (i = 0; i < enemies.length; i++) {
          var dd0 = dst(rc.x, rc.y, enemies[i].x, enemies[i].y);
          if (dd0 < bd) { bd = dd0; tgt = enemies[i]; }
        }
        var wa = Math.atan2(tgt.y - rc.y, tgt.x - rc.x) * R2D;
        var er0 = wrapd(wa - (+rc.angle || 0));
        if (er0 > 1.8) out.right = true; else if (er0 < -1.8) out.left = true;
      }
      st.firePrev = false;
      st.debug = { path: null, target: enemies[0] ? { x: enemies[0].x, y: enemies[0].y, id: enemies[0].id } : null, note: 'rc' };
      return;
    }

    /* ---- 寻路 ---- */
    var mcx = clamp(Math.floor((me.x - ox) / cell), 0, cols - 1) | 0;
    var mcy = clamp(Math.floor((me.y - oy) / cell), 0, rows - 1) | 0;
    if (!st.bfs || (st.f % 20) === 0 || st.bfsCell !== (mcx + mcy * cols)) {
      st.bfs = bfsAll(obs.maze, mcx, mcy, cols, rows);
      st.bfsCell = mcx + mcy * cols;
      st.path = null; st.pathGoal = -1; st.pi = 0;
    }
    var bfs = st.bfs;

    var primary = enemies[0], pi = -1, pd = 1e9, idx, dv, geo, sc;
    for (i = 0; i < enemies.length; i++) {
      e2 = enemies[i];
      var exi = clamp(Math.floor((e2.x - ox) / cell), 0, cols - 1) | 0;
      var eyi = clamp(Math.floor((e2.y - oy) / cell), 0, rows - 1) | 0;
      idx = exi + eyi * cols;
      dv = bfs ? bfs.dist[idx] : -1;
      if (dv === undefined || dv < 0) dv = 40;
      geo = dst(me.x, me.y, e2.x, e2.y) / cell;
      sc = dv + geo * 0.35;
      if (sc < pd) { pd = sc; pi = idx; primary = e2; }
    }

    /* ---- 道具 ---- */
    var pwr = null;
    if (obs.powerupsOn && me.weapon === 'Default' && bfs) {
      var pus = obs.powerups || [], pw, px2, py2, pidx2, d2, dGeo, nearE, q2;
      nearE = 1e9;
      for (q2 = 0; q2 < enemies.length; q2++) nearE = Math.min(nearE, dst(me.x, me.y, enemies[q2].x, enemies[q2].y));
      for (i = 0; i < pus.length; i++) {
        pw = pus[i]; if (!pw || !isFinite(+pw.x) || !isFinite(+pw.y)) continue;
        if (pw.weapon === 'RCMissile') continue;           // 会锁死车身 15s，不主动捡
        px2 = clamp(Math.floor((+pw.x - ox) / cell), 0, cols - 1) | 0;
        py2 = clamp(Math.floor((+pw.y - oy) / cell), 0, rows - 1) | 0;
        pidx2 = px2 + py2 * cols;
        d2 = bfs.dist[pidx2];
        if (d2 === undefined || d2 < 0 || d2 > 4) continue;
        if (nearE < 120) continue;                          // 敌人贴脸别贪
        dGeo = dst(me.x, me.y, +pw.x, +pw.y);
        if (!pwr || dGeo < pwr.d) pwr = { d: dGeo, x: +pw.x, y: +pw.y, idx: pidx2 };
      }
    }

    var goalIdx = pwr ? pwr.idx : pi;
    if (!st.path || st.pathGoal !== goalIdx || (st.f % 24) === 0) {
      st.path = buildPath(bfs, goalIdx, ox, oy, cell, cols);
      st.pathGoal = goalIdx;
      st.pi = 0;
    }
    if (st.path) {
      var np = st.path.length / 2;
      while (st.pi < np - 1 && dst(me.x, me.y, st.path[2 * st.pi + 2], st.path[2 * st.pi + 3]) < 24) st.pi++;
    }

    /* ---- 期望目标点 ---- */
    var navX = primary.x, navY = primary.y;
    if (pwr) { navX = pwr.x; navY = pwr.y; }
    else if (st.path) {
      var np2 = st.path.length / 2, kk = Math.min(st.pi + 1, np2 - 1);
      navX = st.path[2 * kk]; navY = st.path[2 * kk + 1];
    }
    var goalX = navX, goalY = navY;
    var dP = dst(me.x, me.y, primary.x, primary.y);
    var seeAng = Math.atan2(primary.y - me.y, primary.x - me.x) * R2D;
    var seeClear = losClear(me.x, me.y, primary.x, primary.y, g);

    /* ---- 瞄准 ---- */
    if (!st.aim || (st.f % 6) === 0) st.aim = planAim(me, enemies, g, st);
    var aim = st.aim;

    if (aim && !pwr) {
      var eAngToMe = Math.atan2(me.y - primary.y, me.x - primary.x) * R2D;
      var inLine = Math.abs(wrapd(primary.angle - eAngToMe)) < 22 && seeClear;
      if (dP > 285) { goalX = primary.x; goalY = primary.y; }
      else if (dP < 165) {
        goalX = me.x - Math.cos(seeAng * D2R) * 120;
        goalY = me.y - Math.sin(seeAng * D2R) * 120;
      } else {
        if (st.drift === undefined) st.drift = 1;
        if ((st.f % 45) === 0) {
          if (rayHit(me.x, me.y, Math.cos((seeAng + 90 * st.drift) * D2R),
                     Math.sin((seeAng + 90 * st.drift) * D2R), g, 60) >= 0) st.drift = -st.drift;
        }
        goalX = me.x + Math.cos((seeAng + 90 * st.drift) * D2R) * 100;
        goalY = me.y + Math.sin((seeAng + 90 * st.drift) * D2R) * 100;
      }
      // 侧移/后撤方向直接撞墙（窄走廊）就退回寻路路点，避免退到格心后死锁
      var gdx = goalX - me.x, gdy = goalY - me.y, gdl = hypot(gdx, gdy) || 1;
      if (rayHit(me.x, me.y, gdx / gdl, gdy / gdl, g, Math.min(gdl, 62)) >= 0) { goalX = navX; goalY = navY; }
    }

    /* ---- 基础走位 ---- */
    var mv = 0, tn = 0;
    var rad = me.angle * D2R;
    var aheadClear = rayHit(me.x, me.y, Math.cos(rad), Math.sin(rad), g, 29) < 0;
    var aimErr = aim ? wrapd(aim.a - me.angle) : 999;

    if (aim && !pwr && Math.abs(aimErr) < 60) {
      tn = Math.abs(aimErr) > 2 ? (aimErr > 0 ? 1 : -1) : 0;
      mv = (Math.abs(aimErr) < 15 && aheadClear) ? 1 : 0;
      if (st.t < (st.moveUntil || -9) && aheadClear) mv = 1;
    } else {
      var gx = goalX - me.x, gy = goalY - me.y, gl = hypot(gx, gy);
      var tx = goalX, ty = goalY, blocked = false, ga, dx2, dy2, l2, err;
      if (gl > 3) {
        ga = Math.atan2(gy, gx) * R2D;
        if (rayHit(me.x, me.y, Math.cos(ga * D2R), Math.sin(ga * D2R), g, Math.min(gl, 62)) >= 0) {
          blocked = true;
          tx = ox + cell * (mcx + 0.5); ty = oy + cell * (mcy + 0.5);
          if (dst(me.x, me.y, tx, ty) < 6 && dst(navX, navY, tx, ty) > 22) { tx = navX; ty = navY; }
        }
      }
      dx2 = tx - me.x; dy2 = ty - me.y; l2 = hypot(dx2, dy2);
      if (l2 > 2) {
        var wantA = Math.atan2(dy2, dx2) * R2D;
        if (!aheadClear) {
          // 正前方 29px 内有墙：在目标角周围扫 8 个方向，挑一个开阔的先转过去
          var oh = null, ohScore = 1e9, kk, aa, sdx, sdy, sc2;
          for (kk = 0; kk < 8; kk++) {
            aa = wantA + kk * 45;
            sdx = Math.cos(aa * D2R); sdy = Math.sin(aa * D2R);
            if (rayHit(me.x, me.y, sdx, sdy, g, 30) < 0) {
              sc2 = Math.abs(wrapd(aa - wantA));
              if (sc2 < ohScore) { ohScore = sc2; oh = aa; }
            }
          }
          if (oh !== null) wantA = oh;
        }
        err = wrapd(wantA - me.angle);
        tn = Math.abs(err) > 2.5 ? (err > 0 ? 1 : -1) : 0;
        mv = (Math.abs(err) < (blocked ? 20 : 40) && aheadClear) ? 1 : 0;
      } else { tn = 1; }                     // 无路可走：原地转，绝不死锁
    }

    /* ---- 威胁 & 躲弹（最高优先级） ---- */
    var th = makeThreats(st, obs, g, me, enemies);
    var r0 = th.n ? riskOf(st, me, mv, tn, th, g, bx0, by0, bx1, by1) : 99;
    if (th.n) {
      var bestMv = mv, bestTn = tn, bs = -1e18, c, cmv, ctn, rr, sco, pa;
      for (c = 0; c < 9; c++) {
        cmv = ((c / 3) | 0) - 1; ctn = (c % 3) - 1;
        rr = riskOf(st, me, cmv, ctn, th, g, bx0, by0, bx1, by1);
        sco = 0;
        if (rr < 90) sco -= 1000 + 700 * (1.5 - rr);
        if (r0 < 90 && rr > r0 + 0.12) sco += 30;
        if (cmv === 0 && ctn === 0) sco -= 90;
        sco -= (Math.abs(cmv - mv) + Math.abs(ctn - tn)) * 42;
        if (cmv !== 0) {
          pa = me.angle + TURN * ctn * FRAME;
          if (rayHit(me.x, me.y, Math.cos(pa * D2R), Math.sin(pa * D2R), g, 24) >= 0) sco -= 240;
        }
        if (sco > bs) { bs = sco; bestMv = cmv; bestTn = ctn; }
      }
      if (r0 < 90) { mv = bestMv; tn = bestTn; }
    }
    out.up = mv > 0; out.down = mv < 0; out.left = tn < 0; out.right = tn > 0;

    /* ---- 卡住检测 ---- */
    if (st.f % 6 === 0) {
      var mvd = dst(me.x, me.y, st.chkX === undefined ? me.x : st.chkX, st.chkY === undefined ? me.y : st.chkY);
      st.chkX = me.x; st.chkY = me.y;
      if ((out.up || out.down) && mvd < 5) st.stuckN = (st.stuckN || 0) + 1; else st.stuckN = 0;
      if (st.stuckN >= 5) { st.unstick = 24; st.stuckN = 0; }
    }
    if (st.unstick > 0) {
      st.unstick--;
      out.up = false; out.down = true; out.left = false; out.right = (st.unstick % 2 === 1);
    }

    /* ---- 观战调试接口：state.debug = { path, target, note } ---- */
    var dbgPath = null;
    if (st.path) {
      dbgPath = [];
      for (var dk = 0; dk < st.path.length / 2; dk++) dbgPath.push({ x: st.path[2 * dk], y: st.path[2 * dk + 1] });
    }
    st.debug = {
      path: dbgPath,
      target: primary ? { x: +primary.x, y: +primary.y, id: primary.id } : null,
      note: (th.n && r0 < 90) ? 'dodge' : (aim ? 'aim' : (pwr ? 'powerup' : 'nav'))
    };

    /* ---- 开火 ---- */
    fireControl(obs, st, me, out, aim, th, g, enemies, bx0, by0, bx1, by1);
  }

  /* ============================ 开火控制 ============================ */
  function press(st, out, want) {
    if (want && !st.firePrev) { out.fire = true; st.firePrev = true; return true; }
    if (!want) st.firePrev = false;
    return false;
  }

  function fireControl(obs, st, me, out, aim, th, g, enemies, bx0, by0, bx1, by1) {
    var weapon = me.weapon || 'Default';
    var bullets = obs.bullets || [], i, own = 0, big = null;
    for (i = 0; i < bullets.length; i++) {
      var b = bullets[i];
      if (b && b.owner === me.id) {
        own++;
        if (b.kind === 'large') big = b;
      }
    }
    var tn = out.right ? 1 : (out.left ? -1 : 0);
    var mv = out.up ? 1 : (out.down ? -1 : 0);
    var predA = me.angle + TURN * tn * FRAME;
    var rad = predA * D2R;
    var px = me.x + Math.cos(rad) * SPEED * mv * FRAME;
    var py = me.y + Math.sin(rad) * SPEED * mv * FRAME;
    var mzx = px + Math.cos(rad) * MUZ;
    var mzy = py + Math.sin(rad) * MUZ;

    // 炮口判定：三个点 + 2.5px 余量；炮口进墙必死
    if (inWall(mzx, mzy, g, 2.5) ||
        inWall(mzx + Math.cos(rad) * 4, mzy + Math.sin(rad) * 4, g, 2.2) ||
        inWall(mzx + Math.cos(rad) * 8, mzy + Math.sin(rad) * 8, g, 2.0)) {
      st.firePrev = false; return;
    }
    var sinceFire = st.t - (st.lastFire || -9);
    var aligned = Math.abs(wrapd(predA - (aim ? aim.a : predA)));
    var wall0 = rayHit(mzx, mzy, Math.cos(rad), Math.sin(rad), g, 200);

    if (weapon === 'Default') {
      if (!aim) { press(st, out, false); return; }
      if (th.n && riskOf(st, me, mv, tn, th, g, bx0, by0, bx1, by1) < 0.34) { press(st, out, false); return; }
      if (aligned > 2.6 || !me.canFire || own >= MAX_OWN || sinceFire < 0.3) { press(st, out, false); return; }
      if (aim.t < 0.16) { press(st, out, false); return; }
      if (selfUnsafe(me, mzx, mzy, predA, mv, tn, g, st, bx0, by0, bx1, by1, aim.t)) { press(st, out, false); return; }
      if (press(st, out, true)) { st.lastFire = st.t; st.moveUntil = st.t + 0.42; }
      return;
    }

    if (weapon === 'GatlingGun') {
      var open = wall0 < 0;
      if (aim && aligned < 10 && open && own < 8 && !selfUnsafe(me, mzx, mzy, predA, mv, tn, g, st, bx0, by0, bx1, by1, aim.t * 0.9)) {
        out.fire = true; st.firePrev = true;
      } else if (st.t - (st.weaponSince || 0) > 3.6 && open) {
        out.fire = true; st.firePrev = true; st.lastFire = st.t;
      } else st.firePrev = false;
      return;
    }

    if (weapon === 'FragBomb') {
      if (big) {
        var nb = 1e9, db;
        for (i = 0; i < enemies.length; i++) {
          db = dst(big.x, big.y, enemies[i].x, enemies[i].y);
          if (db < nb) nb = db;
        }
        var dm = dst(big.x, big.y, me.x, me.y);
        if (dm > 95 && (nb < 90 || (big.age || 0) > 1.2)) press(st, out, true);
        else press(st, out, false);
        return;
      }
      if (sinceFire < 0.35) { press(st, out, false); return; }
      if (aligned < 14 || st.t - (st.weaponSince || 0) > 3.6) {
        if (press(st, out, true)) st.lastFire = st.t;
      } else press(st, out, false);
      return;
    }

    if (weapon === 'HomingMissile') {
      if (sinceFire < 0.6) { press(st, out, false); return; }
      var de = 1e9;
      for (i = 0; i < enemies.length; i++) de = Math.min(de, dst(me.x, me.y, enemies[i].x, enemies[i].y));
      if (de < 260 || st.t - (st.weaponSince || 0) > 3.6) {
        if (press(st, out, true)) { st.lastFire = st.t; st.moveUntil = st.t + 0.6; }
      } else press(st, out, false);
      return;
    }

    if (weapon === 'RCMissile') {
      if (sinceFire < 0.5) { press(st, out, false); return; }
      if (press(st, out, true)) st.lastFire = st.t;
      return;
    }

    if (weapon === 'Mines') {
      if ((st.mineN || 0) >= 2 || sinceFire < 0.6) { press(st, out, false); return; }
      if (press(st, out, true)) { st.lastFire = st.t; st.mineN = (st.mineN || 0) + 1; }
      return;
    }

    if (weapon === 'WallBreaker') {
      if (sinceFire < 0.5) { press(st, out, false); return; }
      if (rayHit(mzx, mzy, Math.cos(rad), Math.sin(rad), g, 72) >= 0 ||
          st.t - (st.weaponSince || 0) > 4) {
        if (press(st, out, true)) st.lastFire = st.t;
        return;
      }
      press(st, out, false); return;
    }

    // DeathRay / Tribullet / 未知武器
    if (sinceFire < 0.4) { press(st, out, false); return; }
    if (weapon === 'DeathRay' || aligned < 12 || st.t - (st.weaponSince || 0) > 3.6) {
      if (press(st, out, true)) st.lastFire = st.t;
      return;
    }
    press(st, out, false);
  }

  /* ============================ 注册 ============================ */
  if (typeof TT !== 'undefined' && TT && typeof TT.registerAI === 'function') {
    TT.registerAI('doubao', {
      thinkEvery: 0,
      init: function (info) { /* 每局 state 由引擎重置，无需额外准备 */ },
      act: act
    });
  }
})();
//（注：内容由AI生成）
