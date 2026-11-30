/* ================= doubao.js — 迷宫坦克 AI（v5） =================
 * 按内部测试的诊断重写，要点：
 *  1) 取消"炮口前方一格有墙就不打"的一刀切；自伤只看真实反弹轨迹，
 *     且只看到命中敌人之前 + 约 1 秒；场上自己的普通子弹上限 5 颗。
 *  2) 瞄准整圈 4° 一档（正好等于每帧 4° 的转向），最多 4 次反弹，
 *     每帧/隔帧更新；能直射就先直射，打不到再找反弹线。
 *  3) 子弹起点用车体中心前 18.3px；开火前仍按 15px 处的炮塔框判墙。
 *  4) 躲弹按引擎逐帧规则模拟（a/m 分离、按键瞬间 ±125、撞墙反射后速度 ×0.1、
 *     24×19 旋转矩形），动作用"转 n 帧后直走/后退/停"组合，每帧重选。
 *  5) 自己打出去的旧子弹与敌人子弹一起算威胁，按"多快会碰到我"排序。
 *  6) 没射击解才寻路接近；有解就朝那个角度转（能边转边走就边走），打完短距离换位。
 *     落脚点优先挑"有射线、又不在敌人炮口正前"的格子，少在迷宫里空走。
 *  7) 把敌人"下一枪的那条直线"当成一颗迎面飞来的子弹来躲（他看得到我时才有威胁）。
 *  8) 近距离扇射：朝向和目标方向夹得够小、炮口安全且不会自伤时，不要求精确解也开火，
 *     用来弥补"预判 1 秒后位置"必然存在的误差。
 *  9) state.debug.note 用中文；注册名 doubao。
 * ================================================================== */
(function () {
  'use strict';

  var DEG = Math.PI / 180, R2D = 180 / Math.PI;
  var FRAME = 1 / 60;
  var TURN = 240, VMAX = 125, ACC = 200;
  var BSPD = 195, BR = 2.1, MUZ = 18.3;
  var HW = 11.95, HH = 9.68;                 // 引擎 TANK_BOX 半长/半宽
  var SIMN = 66;                             // 躲弹前瞻 1.1s，逐帧
  var THN = 72;                              // 威胁前瞻 1.2s，逐帧
  var MAXOWN = 5;                            // 自己的普通子弹上限
  var FIRE_GAP = 0.13;
  var HITR = 11.5;                           // 瞄准命中半径（不含弹径）
  var SELF_MARGIN = 1.1;

  function wrapd(a) { a %= 360; if (a > 180) a -= 360; else if (a < -180) a += 360; return a; }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function hypot(a, b) { return Math.sqrt(a * a + b * b); }

  /* ============================ 地图 / 射线 ============================ */
  function MapData(obs) {
    var walls = obs.walls || [], i, w;
    this.C = obs.cell; this.cols = obs.cols; this.rows = obs.rows;
    this.ox = obs.origin.x; this.oy = obs.origin.y;
    this.bx0 = obs.board.x0; this.by0 = obs.board.y0;
    this.bx1 = obs.board.x1; this.by1 = obs.board.y1;
    this.n = walls.length;
    var W = this.W = new Float64Array(walls.length * 4);
    for (i = 0; i < walls.length; i++) {
      w = walls[i]; if (!w) continue;
      var x0 = +w.x0, y0 = +w.y0, x1 = +w.x1, y1 = +w.y1;
      if (!isFinite(x0) || !isFinite(y0) || !isFinite(x1) || !isFinite(y1)) continue;
      if (x1 < x0) { var t0 = x0; x0 = x1; x1 = t0; }
      if (y1 < y0) { var t1 = y0; y0 = y1; y1 = t1; }
      W[i * 4] = x0; W[i * 4 + 1] = y0; W[i * 4 + 2] = x1; W[i * 4 + 3] = y1;
    }
    this.nx = this.cols + 2; this.ny = this.rows + 2;
    this.gx0 = this.bx0 - this.C; this.gy0 = this.by0 - this.C;
    this.rayL = new Array(this.nx * this.ny);
    this.bodL = new Array(this.nx * this.ny);
    for (i = 0; i < this.nx * this.ny; i++) { this.rayL[i] = null; this.bodL[i] = null; }
    for (i = 0; i < this.n; i++) {
      x0 = W[i * 4]; y0 = W[i * 4 + 1]; x1 = W[i * 4 + 2]; y1 = W[i * 4 + 3];
      this._add(this.rayL, x0 - 6, y0 - 6, x1 + 6, y1 + 6, i);
      this._add(this.bodL, x0 - 16, y0 - 16, x1 + 16, y1 + 16, i);
    }
  }
  MapData.prototype._add = function (arr, ax, ay, bx, by, id) {
    var ix0 = clamp(Math.floor((ax - this.gx0) / this.C), 0, this.nx - 1);
    var ix1 = clamp(Math.floor((bx - this.gx0) / this.C), 0, this.nx - 1);
    var iy0 = clamp(Math.floor((ay - this.gy0) / this.C), 0, this.ny - 1);
    var iy1 = clamp(Math.floor((by - this.gy0) / this.C), 0, this.ny - 1);
    for (var j = iy0; j <= iy1; j++) for (var i = ix0; i <= ix1; i++) {
      var k = i + j * this.nx, L = arr[k];
      if (!L) arr[k] = L = [];
      L.push(id);
    }
  };

  var HT = { t: -1, nx: 0, ny: 0 };
  var CASTPAD = 0;   // 子弹/车体有半径：把墙按半径外扩，和引擎的圆-矩形碰撞对齐
  // 单位方向射线，maxT 像素；返回距离或 -1；法线在 HT
  MapData.prototype.cast = function (px, py, dx, dy, maxT) {
    var C = this.C, gx0 = this.gx0, gy0 = this.gy0, nx = this.nx, ny = this.ny, W = this.W;
    var ix = clamp(Math.floor((px - gx0) / C), 0, nx - 1);
    var iy = clamp(Math.floor((py - gy0) / C), 0, ny - 1);
    var trav = 0, best = maxT, bnx = 0, bny = 0, got = false, guard = 0;
    while (guard++ < 48) {
      var L = this.rayL[ix + iy * nx];
      if (L) {
        for (var k = 0; k < L.length; k++) {
          var id = L[k], o = id * 4;
          var x0 = W[o] - CASTPAD, y0 = W[o + 1] - CASTPAD, x1 = W[o + 2] + CASTPAD, y1 = W[o + 3] + CASTPAD;
          var t0x, t1x, t0y, t1y, ent, ext, a, b2, sw;
          if (dx > -1e-9 && dx < 1e-9) {
            if (px < x0 || px > x1) continue;
            t0x = -1e9; t1x = 1e9;
          } else {
            a = (x0 - px) / dx; b2 = (x1 - px) / dx;
            if (a > b2) { sw = a; a = b2; b2 = sw; }
            t0x = a; t1x = b2;
          }
          if (dy > -1e-9 && dy < 1e-9) {
            if (py < y0 || py > y1) continue;
            t0y = -1e9; t1y = 1e9;
          } else {
            a = (y0 - py) / dy; b2 = (y1 - py) / dy;
            if (a > b2) { sw = a; a = b2; b2 = sw; }
            t0y = a; t1y = b2;
          }
          ent = t0x > t0y ? t0x : t0y;
          ext = t1x < t1y ? t1x : t1y;
          if (ent > ext || ext < 0) continue;
          if (ent < 0) ent = 0;
          var tot = trav + ent;
          if (tot < best) {
            best = tot; got = true;
            if (t0x > t0y) { bnx = dx > 0 ? -1 : 1; bny = 0; }
            else { bnx = 0; bny = dy > 0 ? -1 : 1; }
          }
        }
      }
      var stx = dx > 1e-9 ? (gx0 + (ix + 1) * C - px) / dx : (dx < -1e-9 ? (gx0 + ix * C - px) / dx : 1e9);
      var sty = dy > 1e-9 ? (gy0 + (iy + 1) * C - py) / dy : (dy < -1e-9 ? (gy0 + iy * C - py) / dy : 1e9);
      var step = (stx < sty ? stx : sty) + 0.0003;
      if (!(step > 0) || !isFinite(step)) break;
      if (got && best <= trav + step) break;
      if (trav + step >= maxT) break;
      trav += step;
      px += dx * step; py += dy * step;
      ix = clamp(Math.floor((px - gx0) / C), 0, nx - 1);
      iy = clamp(Math.floor((py - gy0) / C), 0, ny - 1);
    }
    HT.t = got ? best : -1;
    HT.nx = bnx; HT.ny = bny;
    return HT.t;
  };

  var CNX = 0, CNY = 0, CDP = 0;
  MapData.prototype.circle = function (x, y, r) {
    var ix = clamp(Math.floor((x - this.gx0) / this.C), 0, this.nx - 1);
    var iy = clamp(Math.floor((y - this.gy0) / this.C), 0, this.ny - 1);
    var L = this.bodL[ix + iy * this.nx];
    if (!L) return 0;
    var W = this.W, best = 0, bnx = 0, bny = 0;
    for (var k = 0; k < L.length; k++) {
      var o = L[k] * 4, x0 = W[o], y0 = W[o + 1], x1 = W[o + 2], y1 = W[o + 3];
      var qx = x < x0 ? x0 : (x > x1 ? x1 : x);
      var qy = y < y0 ? y0 : (y > y1 ? y1 : y);
      var dx = x - qx, dy = y - qy, d2 = dx * dx + dy * dy;
      if (d2 >= r * r) continue;
      var d, nx2, ny2, dp;
      if (d2 > 1e-9) { d = Math.sqrt(d2); nx2 = dx / d; ny2 = dy / d; dp = r - d; }
      else {
        var o1 = x - x0, o2 = x1 - x, o3 = y - y0, o4 = y1 - y;
        var mn = o1, ax = -1, ay = 0;
        if (o2 < mn) { mn = o2; ax = 1; ay = 0; }
        if (o3 < mn) { mn = o3; ax = 0; ay = -1; }
        if (o4 < mn) { mn = o4; ax = 0; ay = 1; }
        nx2 = ax; ny2 = ay; dp = r + mn;
      }
      if (dp > best) { best = dp; bnx = nx2; bny = ny2; }
    }
    if (best <= 0) return 0;
    CNX = bnx; CNY = bny; CDP = best;
    return 1;
  };

  MapData.prototype.pushOut = function (x, y, r) {
    for (var k = 0; k < 3; k++) {
      if (!this.circle(x, y, r)) return;
      x += CNX * (CDP + 0.05); y += CNY * (CDP + 0.05);
    }
  };

  MapData.prototype.pointWall = function (x, y, pad) {
    var ix = clamp(Math.floor((x - this.gx0) / this.C), 0, this.nx - 1);
    var iy = clamp(Math.floor((y - this.gy0) / this.C), 0, this.ny - 1);
    var L = this.bodL[ix + iy * this.nx];
    if (!L) return false;
    for (var k = 0; k < L.length; k++) {
      var o = L[k] * 4;
      if (x > this.W[o] - pad && x < this.W[o + 2] + pad && y > this.W[o + 1] - pad && y < this.W[o + 3] + pad) return true;
    }
    return false;
  };

  // 开火位姿：15px 处炮塔框 + 18.3px 处弹丸都不能在墙内
  MapData.prototype.muzzleSafe = function (x, y, ang) {
    var c = Math.cos(ang * DEG), s = Math.sin(ang * DEG);
    if (this.pointWall(x + c * 15, y + s * 15, 3.8)) return false;
    if (this.pointWall(x + c * 18.3, y + s * 18.3, 2.35)) return false;
    return true;
  };

  /* ============================ BFS ============================ */
  function wallAt(maze, x, y, dir, cols, rows) {
    if (!maze || x < 0 || y < 0 || x > cols || y > rows) return true;
    var c = maze[x]; if (!c) return true;
    if (dir === 0) { var a0 = c[y]; return !!(a0 && a0.indexOf('R') >= 0); }
    if (dir === 2) { var a2 = c[y + 1]; return !!(a2 && a2.indexOf('R') >= 0); }
    if (dir === 3) { var a3 = c[y]; return !!(a3 && a3.indexOf('D') >= 0); }
    var c1 = maze[x + 1], a1 = c1 && c1[y];
    return !!(a1 && a1.indexOf('D') >= 0);
  }
  function bfsAll(maze, sx, sy, cols, rows) {
    var N = cols * rows, dist = new Int16Array(N), prev = new Int16Array(N), q = new Int16Array(N), i;
    for (i = 0; i < N; i++) { dist[i] = -1; prev[i] = -1; }
    var s = sx + sy * cols;
    if (s < 0 || s >= N) return null;
    dist[s] = 0; q[0] = s; var h = 0, tl = 1;
    while (h < tl) {
      var c = q[h++], x = c % cols, y = (c / cols) | 0, d = dist[c];
      for (var k = 0; k < 4; k++) {
        var nx = x + (k === 1 ? 1 : k === 3 ? -1 : 0);
        var ny = y + (k === 2 ? 1 : k === 0 ? -1 : 0);
        if (nx < 0 || nx > cols - 1 || ny < 0 || ny > rows - 1) continue;
        if (wallAt(maze, x, y, k, cols, rows)) continue;
        var ni = nx + ny * cols;
        if (dist[ni] >= 0) continue;
        dist[ni] = d + 1; prev[ni] = c; q[tl++] = ni;
      }
    }
    return { dist: dist, prev: prev };
  }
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
    return out.length ? out : null;
  }

  /* ============================ 瞄准轨迹 ============================ */
  var SG = [];
  for (var sgI = 0; sgI < 8; sgI++) SG.push({ x: 0, y: 0, dx: 0, dy: 0, len: 0 });
  var SH = { id: 0, tHit: 0, b: 0, len: 0, n: 0, ang: 0 };

  function traceShot(m, mx, my, ang, foes, maxT, maxB, spd, pr) {
    var dx = Math.cos(ang * DEG), dy = Math.sin(ang * DEG), t = 0, left = spd * maxT, b = 0;
    var tHit = 1e9, hitId = 0, len = 0;
    SH.n = 0;
    var hr = (HITR + pr) * (HITR + pr);
    CASTPAD = pr;
    for (b = 0; b <= maxB; b++) {
      var th = m.cast(mx, my, dx, dy, left);
      var seg = th >= 0 ? th : left;
      for (var f = 0; f < foes.length; f++) {
        var e = foes[f];
        var qx = e.x + e.vx * t, qy = e.y + e.vy * t;
        var rx = mx - qx, ry = my - qy;
        var wx = dx * spd - e.vx, wy = dy * spd - e.vy;
        var ww = wx * wx + wy * wy;
        var u = ww > 1e-9 ? -(rx * wx + ry * wy) / ww : 0;
        if (u < 0) u = 0; else if (u > seg / spd) u = seg / spd;
        var ex = rx + wx * u, ey = ry + wy * u;
        if (ex * ex + ey * ey < hr) {
          var tt = t + u;
          if (tt < tHit) { tHit = tt; hitId = e.id; }
        }
      }
      if (SH.n < 8) {
        var s = SG[SH.n];
        s.x = mx; s.y = my; s.dx = dx; s.dy = dy; s.len = seg;
        SH.n++;
      }
      if (hitId) break;
      if (th < 0) break;
      mx += dx * th; my += dy * th; len += th;
      var dot = dx * HT.nx + dy * HT.ny;
      if (dot < 0) { dx -= 2 * dot * HT.nx; dy -= 2 * dot * HT.ny; }
      mx += dx * 0.05; my += dy * 0.05;
      left -= th; t += th / spd;
    }
    SH.id = hitId; SH.tHit = hitId ? tHit : 0; SH.b = b; SH.len = len; SH.ang = ang;
    return hitId;
  }

  // 轨迹上某时刻的位置（写 OUT）
  var PP = { x: 0, y: 0 };
  function pathPoint(spd, tf) {
    var d = tf * spd, i, sg;
    for (i = 0; i < SH.n; i++) {
      sg = SG[i];
      if (d <= sg.len || i === SH.n - 1) {
        var u = sg.len > 1e-6 ? clamp(d / sg.len, 0, 1) : 0;
        PP.x = sg.x + sg.dx * sg.len * u;
        PP.y = sg.y + sg.dy * sg.len * u;
        return;
      }
      d -= sg.len;
    }
    PP.x = 0; PP.y = 0;
  }

  // 轨迹在 t <= maxT 内是否离某个车身矩形太近
  function pathHitsPose(spd, maxT, x, y, a, pr) {
    var c = Math.cos(a * DEG), s = Math.sin(a * DEG);
    var rr = pr + SELF_MARGIN;
    var steps = Math.min(220, Math.ceil(maxT * 60));
    for (var i = 2; i < steps; i++) {
      pathPoint(spd, i / 60);
      var dx = PP.x - x, dy = PP.y - y;
      var lx = dx * c + dy * s, ly = -dx * s + dy * c;
      var qx = lx < -HW ? -HW : (lx > HW ? HW : lx);
      var qy = ly < -HH ? -HH : (ly > HH ? HH : ly);
      var e1 = lx - qx, e2 = ly - qy;
      if (e1 * e1 + e2 * e2 < rr * rr) return true;
    }
    return false;
  }

  /* ============================ 威胁路径 ============================ */
  function newThreat() {
    return { kind: 0, r: BR, own: 0, d0: 0, x: new Float32Array(THN), y: new Float32Array(THN) };
  }
  function sampleThreat(m, T, x, y, ang, spd) {
    CASTPAD = T.r;
    var dx = Math.cos(ang * DEG), dy = Math.sin(ang * DEG);
    var segs = [], left = spd * (THN / 60), t = 0, n = 0;
    while (left > 1e-6 && n < 7) {
      var th = m.cast(x, y, dx, dy, left);
      var ln = th >= 0 ? th : left;
      segs.push({ x: x, y: y, dx: dx, dy: dy, len: ln, t: t, spd: spd });
      if (th < 0) break;
      x += dx * th; y += dy * th; left -= th; t += th / spd;
      var d = dx * HT.nx + dy * HT.ny;
      if (d < 0) { dx -= 2 * d * HT.nx; dy -= 2 * d * HT.ny; }
      x += dx * 0.05; y += dy * 0.05;
      n++;
    }
    if (!segs.length) segs.push({ x: x, y: y, dx: 1, dy: 0, len: 0, t: 0, spd: spd });
    CASTPAD = 0;
    var si = 0;
    for (var f = 0; f < THN; f++) {
      var tf = f / 60;
      while (si < segs.length - 1 && tf > segs[si].t + segs[si].len / segs[si].spd) si++;
      var sg = segs[si];
      var off = tf - sg.t;
      var mo = sg.len / sg.spd;
      if (off < 0) off = 0; else if (off > mo) off = mo;
      T.x[f] = sg.x + sg.dx * sg.spd * off;
      T.y[f] = sg.y + sg.dy * sg.spd * off;
    }
  }

  function buildThreats(obs, me, m, list, foes) {
    var n = 0, i, b, ms, mn, bs = [], o;
    var bullets = obs.bullets || [], missiles = obs.missiles || [], mines = obs.mines || [];
    // 先按"离我多近"排序，自己的旧子弹再加急（它们会飞回来）
    for (i = 0; i < bullets.length; i++) {
      b = bullets[i]; if (!b) continue;
      var bx0 = +b.x, by0 = +b.y;
      if (!isFinite(bx0) || !isFinite(by0)) continue;
      var vx0 = +b.vx || 0, vy0 = +b.vy || 0, sp0 = hypot(vx0, vy0);
      if (sp0 < 40) continue;
      var own1 = b.owner === me.id ? 1 : 0;
      var raw = hypot(bx0 - me.x, by0 - me.y);
      bs.push({ b: b, x: bx0, y: by0, sp: sp0, own: own1, d: raw, key: raw - own1 * 60 });
    }
    bs.sort(function (p, q) { return p.key - q.key; });
    for (i = 0; i < bs.length && n < list.length; i++) {
      o = bs[i];
      if (o.d > o.sp * (THN / 60) + (o.own ? 90 : 50)) continue;
      var T = list[n++] || (list[n - 1] = newThreat());
      T.kind = 1; T.r = (+o.b.r) || BR; T.own = o.b.owner === me.id ? 1 : 0; T.d0 = o.d;
      sampleThreat(m, T, o.x, o.y, Math.atan2(+o.b.vy || 0, +o.b.vx || 0) * R2D, o.sp);
    }
    // 敌人的"下一枪"：他和我之间有直线视野时，把这条线当成一颗迎面飞来的子弹
    if (foes && foes.length) {
      for (i = 0; i < foes.length && n < list.length; i++) {
        var F = foes[i];
        var dxf = me.x - F.x, dyf = me.y - F.y, df = hypot(dxf, dyf);
        if (df < 50 || df > 340) continue;
        if (F.canFire === false) continue;
        var angf = Math.atan2(dyf, dxf) * R2D;
        var ux = Math.cos(angf * DEG), uy = Math.sin(angf * DEG);
        CASTPAD = 2.1;
        var thf = m.cast(F.x + ux * MUZ, F.y + uy * MUZ, ux, uy, df - 34);
        CASTPAD = 0;
        if (thf < df - 40) continue;                  // 中间有墙挡着，他打不到我
        T = list[n++] || (list[n - 1] = newThreat());
        T.kind = 4; T.r = 3.1; T.own = 0; T.d0 = df;
        sampleThreat(m, T, F.x + ux * MUZ, F.y + uy * MUZ, angf, BSPD);
      }
    }
    for (i = 0; i < missiles.length && n < list.length; i++) {
      ms = missiles[i]; if (!ms) continue;
      var mx = +ms.x, my = +ms.y;
      if (!isFinite(mx) || !isFinite(my)) continue;
      if (ms.kind === 'rc' && ms.owner === me.id) continue;
      var spd = +ms.speed || 120, d2 = hypot(mx - me.x, my - me.y);
      if (d2 > spd * (THN / 60) + 70) continue;
      T = list[n++] || (list[n - 1] = newThreat());
      T.kind = 2; T.r = 5; T.own = 0; T.d0 = d2;
      sampleThreat(m, T, mx, my, +ms.angle || 0, spd);
    }
    for (i = 0; i < mines.length && n < list.length; i++) {
      mn = mines[i]; if (!mn || !mn.armed) continue;
      var gx = +mn.x, gy = +mn.y;
      if (!isFinite(gx) || !isFinite(gy)) continue;
      if (hypot(gx - me.x, gy - me.y) > 120) continue;
      T = list[n++] || (list[n - 1] = newThreat());
      T.kind = 3; T.r = 25; T.own = 0; T.d0 = hypot(gx - me.x, gy - me.y);
      for (var f = 0; f < THN; f++) { T.x[f] = gx; T.y[f] = gy; }
    }
    return n;
  }

  /* ============================ 逐帧车体模拟 ============================ */
  // pol: 前 tn 帧转 tr、动 mvA；之后动 mvB
  var bodyBump = 0;
  function simBody(m, me, st, pol) {
    var x = me.x, y = me.y, a = me.angle, mv = me.angle, s = me.speed || 0;
    var pu = st.kUp, pd = st.kDown, pl = st.kLeft, pr = st.kRight;
    var bump = 0, f, up, down, left, right;
    for (f = 0; f < SIMN; f++) {
      if (f < pol.tn) {
        left = pol.tr < 0; right = pol.tr > 0;
        up = pol.mvA > 0; down = pol.mvA < 0;
      } else {
        left = false; right = false;
        up = pol.mvB > 0; down = pol.mvB < 0;
      }
      if (up && !pu) s = VMAX;
      if (down && !pd) s = -VMAX;
      if ((pu && !up) || (pd && !down)) s = 0;
      if (up && !down) s = Math.min(VMAX, s + ACC * FRAME);
      if (down && !up) s = Math.max(-VMAX, s - ACC * FRAME);
      if (left || right) { a += right ? 4 : -4; mv = a; }
      var diff = Math.abs(wrapd(mv - a));
      var rec = 200 * FRAME;
      if (diff > 90) rec += diff - 90;
      if (diff <= rec) mv = a;
      else mv = mv + (wrapd(mv - a) > 0 ? 1 : -1) * rec;
      if (s !== 0) {
        var ux = Math.cos(mv * DEG), uy = Math.sin(mv * DEG);
        var nx = x + ux * s * FRAME, ny = y + uy * s * FRAME;
        if (m.circle(nx, ny, 10.6)) {
          var vx = ux * (s > 0 ? 1 : -1), vy = uy * (s > 0 ? 1 : -1);
          var dot = vx * CNX + vy * CNY;
          var rx = vx - 2 * dot * CNX, ry = vy - 2 * dot * CNY;
          mv = Math.atan2(ry, rx) * R2D;
          s = Math.abs(s);
          x += Math.cos(mv * DEG) * s * FRAME; y += Math.sin(mv * DEG) * s * FRAME;
          s *= 0.1;
          m.pushOut(x, y, 10.6);
          bump++;
        } else { x = nx; y = ny; }
      }
      if (x < m.bx0) x = m.bx0; else if (x > m.bx1) x = m.bx1;
      if (y < m.by0) y = m.by0; else if (y > m.by1) y = m.by1;
      st.bx[f] = x; st.by[f] = y; st.ba[f] = a;
      pu = up; pd = down; pl = left; pr = right;
    }
    bodyBump = bump;
    return bump;
  }

  // 返回最早命中帧（99 安全），最小间距写 RCLEAR
  var RCLEAR = 99;
  function riskOf(st, th, thN) {
    var hit = 99, clear = 99, f, j;
    for (j = 0; j < thN; j++) {
      var T = th[j];
      var rad = 14.6 + T.r;
      var rad2 = rad * rad;
      for (f = 0; f < SIMN; f++) {
        var dx = st.bx[f] - T.x[f], dy = st.by[f] - T.y[f];
        var d2 = dx * dx + dy * dy;
        if (d2 < rad2 && f < hit) hit = f;
        if (f < 26) {
          if (d2 < (rad + 45) * (rad + 45)) {
            var dd = Math.sqrt(d2) - rad;
            if (dd < clear) clear = dd;
          }
        }
      }
      if (hit === 0) break;
    }
    RCLEAR = clear;
    return hit;
  }

  /* ============================ 瞄准 ============================ */
  function planAim(m, me, foes, maxB, maxT, spd, pr, bunched, st) {
    var best = null, i, k, ang, turnT, mx, my;
    // 锁定一个解：转向它期间不要因为别的解更"优"就换目标，否则永远对不准
    if (st.lock && st.t < st.lock.until) {
      ang = st.lock.ang;
      mx = me.x + Math.cos(ang * DEG) * MUZ;
      my = me.y + Math.sin(ang * DEG) * MUZ;
      if (m.muzzleSafe(me.x, me.y, ang) &&
          traceShot(m, mx, my, ang, foes, maxT, maxB, spd, pr) &&
          !pathHitsPose(spd, Math.min(SH.tHit + 0.12, 1.0), me.x, me.y, me.angle, pr)) {
        k = Math.round(wrapd(ang - me.angle) / 4);
        if (k > 45) k = 45; else if (k < -45) k = -45;
        return { k: k, ang: ang, id: SH.id, tHit: SH.tHit, b: SH.b, score: Math.abs(k) / 60 + SH.tHit + SH.b * 0.08, len: SH.len };
      }
      st.lock = null;
    }
    for (i = 0; i <= 90; i++) {
      k = i === 0 ? 0 : (i & 1 ? (i + 1) >> 1 : -(i >> 1));
      ang = me.angle + 4 * k;
      turnT = Math.abs(k) / 60;
      if (best && turnT > best.score + 0.3) break;
      if (!m.muzzleSafe(me.x, me.y, ang)) continue;
      mx = me.x + Math.cos(ang * DEG) * MUZ;
      my = me.y + Math.sin(ang * DEG) * MUZ;
      if (!traceShot(m, mx, my, ang, foes, maxT, maxB, spd, pr)) continue;
      if (SH.tHit > maxT) continue;
      if (bunched && (SH.tHit > 0.6 || SH.b > 1)) continue;
      // 自伤：子弹在命中敌人之前先回到自己身上 → 不打
      if (pathHitsPose(spd, Math.min(SH.tHit + 0.12, 1.0), me.x, me.y, me.angle, pr)) continue;
      if (SH.tHit > 1.0) continue;
      var sc = turnT + SH.tHit * 1.25 + SH.b * 0.08;
      // 目标角度粘性：已经在瞄/刚瞄过的角度优先，避免每帧在几个解之间来回跳
      if (st.prefAng !== undefined) { var pa = wrapd(ang - st.prefAng); if (pa > -4.5 && pa < 4.5) sc -= 0.22; }
      if (!best || sc < best.score) {
        best = { k: k, ang: ang, id: SH.id, tHit: SH.tHit, b: SH.b, score: sc, len: SH.len };
      }
    }
    if (best) {
      st.prefAng = best.ang;
      if (!st.lock || best.score < (st.lock.score || 1e9) - 0.25) st.lock = { ang: best.ang, until: st.t + 0.3, score: best.score };
    }
    return best;
  }

  /* ============================ 主流程 ============================ */
  function act(obs, state) {
    var out = { up: false, down: false, left: false, right: false, fire: false };
    if (!state || typeof state !== 'object') state = {};
    try { step(obs, state, out); } catch (e) {
      out.up = false; out.down = false; out.left = false; out.right = false; out.fire = false;
      state.kUp = state.kDown = state.kLeft = state.kRight = false;
    }
    return out;
  }

  function step(obs, st, out) {
    var tanks = obs.tanks || [], i, t, me = null;
    for (i = 0; i < tanks.length; i++) {
      t = tanks[i];
      if (t && (t.me || t.id === obs.me)) { me = t; break; }
    }
    if (!me || !me.alive) { st.debug = null; return; }

    st.f = (st.f || 0) + 1;
    st.t = (st.t || 0) + FRAME;

    var walls = obs.walls || [];
    if (!st.m || st.wn !== walls.length) { st.m = new MapData(obs); st.wn = walls.length; st.bfs = null; st.path = null; }
    var m = st.m;
    var cell = obs.cell, cols = obs.cols, rows = obs.rows, ox = obs.origin.x, oy = obs.origin.y;

    var foes = [];
    st.en = st.en || {};
    for (i = 0; i < tanks.length; i++) {
      t = tanks[i];
      if (!t || t.me || t.id === me.id || !t.alive) continue;
      if (!isFinite(+t.x) || !isFinite(+t.y)) continue;
      var ex = +t.x, ey = +t.y, rec = st.en[t.id];
      if (!rec) rec = st.en[t.id] = { x: ex, y: ey, vx: 0, vy: 0, t: st.t };
      var dt2 = st.t - rec.t;
      if (dt2 > 0.6) { rec.vx = 0; rec.vy = 0; rec.t = st.t; rec.x = ex; rec.y = ey; }
      else {
        var nvx = (ex - rec.x) / Math.max(dt2 || FRAME, FRAME), nvy = (ey - rec.y) / Math.max(dt2 || FRAME, FRAME);
        if (hypot(nvx, nvy) < 165) { rec.vx = rec.vx * 0.68 + nvx * 0.32; rec.vy = rec.vy * 0.68 + nvy * 0.32; }
        else { rec.vx = 0; rec.vy = 0; }
        var vv = hypot(rec.vx, rec.vy);
        if (vv > 130) { rec.vx *= 130 / vv; rec.vy *= 130 / vv; }
        rec.x = ex; rec.y = ey; rec.t = st.t;
      }
      foes.push({ id: t.id, x: ex, y: ey, angle: +t.angle || 0, weapon: t.weapon, vx: rec.vx, vy: rec.vy, speed: +t.speed || 0 });
    }
    if (!foes.length) { st.firePrev = false; st.debug = null; return; }

    var myBullets = 0, bullets = obs.bullets || [];
    for (i = 0; i < bullets.length; i++) if (bullets[i] && bullets[i].owner === me.id) myBullets++;

    if (me.steeringMissile) { steerRC(obs, me, foes, m, out, st); return; }

    if (!st.th) { st.th = []; for (i = 0; i < 20; i++) st.th.push(newThreat()); }
    var thN = buildThreats(obs, me, m, st.th, foes);
    if (!st.bx) { st.bx = new Float32Array(SIMN); st.by = new Float32Array(SIMN); st.ba = new Float32Array(SIMN); }

    var tgt = pickTarget(obs, me, foes, m, st, cell, cols, rows, ox, oy);
    var weapon = me.weapon || 'Default';
    var isGun = weapon === 'Default' || weapon === 'Tribullet' || weapon === 'GatlingGun';
    var aim = null;
    if (isGun) {
      var bunched = myBullets >= MAXOWN;
      aim = planAim(m, me, foes, weapon === 'GatlingGun' ? 2 : 4,
        weapon === 'GatlingGun' ? 1.0 : 1.45,
        weapon === 'GatlingGun' ? 199 : BSPD,
        weapon === 'GatlingGun' ? 2.0 : 2.1, bunched, st);
    }

    // 车头正前方这一枪：只要打得中就打，不用等"最优解"，这是开火数量的主要来源
    var nose = null;
    if (isGun) {
      var nspd = weapon === 'GatlingGun' ? 199 : BSPD;
      var npr = weapon === 'GatlingGun' ? 2.0 : 2.1;
      if (m.muzzleSafe(me.x, me.y, me.angle)) {
        var nmx = me.x + Math.cos(me.angle * DEG) * MUZ;
        var nmy = me.y + Math.sin(me.angle * DEG) * MUZ;
        if (traceShot(m, nmx, nmy, me.angle, foes, weapon === 'GatlingGun' ? 1.0 : 1.6,
            weapon === 'GatlingGun' ? 2 : 4, nspd, npr)) {
          if (!pathHitsPose(nspd, Math.min(SH.tHit + 0.12, 1.0), me.x, me.y, me.angle, npr)) {
            nose = { ang: me.angle, k: 0, id: SH.id, tHit: SH.tHit, b: SH.b, score: SH.tHit + SH.b * 0.08 };
          }
        }
      }
    }

    // 敌人炮口直线（软危险：尽量别停在别人的枪口延长线上）
    st.foeLine = st.foeLine || [];
    st.foeLine.length = 0;
    for (i = 0; i < foes.length; i++) {
      var fo = foes[i];
      var ca = Math.cos(fo.angle * DEG), sa = Math.sin(fo.angle * DEG);
      if (m.cast(fo.x + ca * MUZ, fo.y + sa * MUZ, ca, sa, 340) < 0) {
        st.foeLine.push({ x: fo.x, y: fo.y, dx: ca, dy: sa });
      } else {
        st.foeLine.push({ x: fo.x, y: fo.y, dx: ca, dy: sa });
      }
    }

    var want = decideWant(me, tgt, aim, m, st);
    st.wantMv = want.mv; st.wantTr = want.tr;

    var chosen = evalDodge(m, me, st, thN, want);
    simBody(m, me, st, chosen);       // 把最佳动作的轨迹重新放进 st.bx/by/ba
    st.kUp = chosen.up; st.kDown = chosen.down; st.kLeft = chosen.left; st.kRight = chosen.right;
    out.up = chosen.up; out.down = chosen.down; out.left = chosen.left; out.right = chosen.right;

    /* ---- 开火 ---- */
    var fire = false;
    var shot = (aim && aim.k === 0) ? aim : nose;
    // 近距离扇射：朝向和目标方向的夹角够小就开火，不要求精确命中解（远距离不算）
    var spray = null;
    if (!shot && isGun && !chosen.turn && chosen.safe && myBullets < 5 && foes.length &&
        st.t - (st.lastSpray === undefined ? -9 : st.lastSpray) > 0.16) {
      for (var si = 0; si < foes.length; si++) {
        var Fq = foes[si];
        var dfq = hypot(Fq.x - me.x, Fq.y - me.y);
        if (dfq > 250 || dfq < 40) continue;
        var wantA = Math.atan2(Fq.y - me.y, Fq.x - me.x) * R2D;
        if (Math.abs(wrapd(wantA - me.angle)) > 9) continue;
        if (!m.muzzleSafe(me.x, me.y, me.angle)) continue;
        spray = me.angle; break;
      }
    }
    if (spray !== null) {
      shot = { k: 0, ang: spray, b: 0, tHit: 1.0, id: -1 };
      st.lastSpray = st.t;
    }
    if (isGun) {
      if (shot && !chosen.turn && chosen.safe) {
        if (weapon === 'GatlingGun') fire = myBullets < 9;
        else if (weapon === 'Tribullet') fire = myBullets < 7;
        else fire = myBullets < MAXOWN && me.canFire !== false && (st.t - (st.lastFire === undefined ? -9 : st.lastFire)) >= FIRE_GAP &&
          (shot === aim || shot.b <= 2 || shot.tHit <= 0.9);
      }
    } else {
      fire = weaponFire(obs, me, foes, m, st, chosen, weapon);
    }
    if (fire) {
      // 引擎顺序：转向 → 移动 → 开火；按最终位姿查炮口
      var a1 = me.angle + (chosen.right ? 4 : chosen.left ? -4 : 0);
      var v1 = chosen.up ? VMAX : chosen.down ? -VMAX : 0;
      var p1x = me.x + Math.cos(a1 * DEG) * v1 * FRAME;
      var p1y = me.y + Math.sin(a1 * DEG) * v1 * FRAME;
      if (!m.muzzleSafe(p1x, p1y, a1)) fire = false;
    }
    if (fire && isGun && shot) {
      var sh = shot;
      // 最终自伤复查：按真正执行的动作轨迹
      var spd2 = weapon === 'GatlingGun' ? 199 : BSPD;
      var pr2 = weapon === 'GatlingGun' ? 2.0 : 2.1;
      var mx0 = me.x + Math.cos(sh.ang * DEG) * MUZ;
      var my0 = me.y + Math.sin(sh.ang * DEG) * MUZ;
      var fanShot = spray !== null;
      traceShot(m, mx0, my0, sh.ang, foes, fanShot ? 3.0 : 1.6, weapon === 'GatlingGun' ? 2 : (fanShot ? 6 : 4), spd2, pr2);
      var lim = fanShot ? 2.6 : Math.min(SH.tHit + 0.15, 1.05);
      var stx = st.bx[0], sty = st.by[0], sta = st.ba[0];
      if (pathHitsPose(spd2, lim, stx, sty, sta, pr2)) fire = false;
    }
    if (fire) {
      st.lastFire = st.t;
      st.firePrev = true;
      st.repositionUntil = st.t + 0.4;
      st.repTr = (st.f % 4 < 2) ? 1 : -1;
    } else if (!isGun || !aim || aim.k !== 0) {
      st.firePrev = false;
    } else {
      st.firePrev = false;
    }
    out.fire = fire;

    /* ---- 卡住脱困 ---- */
    if (st.f % 8 === 0) {
      var moved = st.chk ? hypot(me.x - st.chk.x, me.y - st.chk.y) : 99;
      if (st.chk && st.chk.move && moved < 6) st.stuckN = (st.stuckN || 0) + 1;
      else st.stuckN = 0;
      st.chk = { x: me.x, y: me.y, move: !!(out.up || out.down) };
      if (st.stuckN >= 3 && !(st.escapeUntil && st.t < st.escapeUntil)) {
        st.escapeUntil = st.t + 0.45; st.escTr = (st.f % 16 < 8) ? 1 : -1; st.stuckN = 0;
      }
    }
    if (st.escapeUntil && st.t < st.escapeUntil) {
      out.up = false; out.down = true; out.left = st.escTr < 0; out.right = st.escTr > 0; out.fire = false;
      st.kUp = false; st.kDown = true; st.kLeft = st.escTr < 0; st.kRight = st.escTr > 0;
    }

    st.debug = {
      path: st.dbgPath || null,
      target: tgt ? { x: tgt.x, y: tgt.y, id: tgt.id } : null,
      note: noteOf(st, chosen, aim, weapon, tgt)
    };
  }

  /* ---- 目标 / 寻路 ---- */
  // 在敌人周围挑一个"有射线、又不在他炮口正前"的落脚格
  function pickSpot(me, foe, m, cell, cols, rows, ox, oy) {
    var best = -1, bs = 1e9, dx0, dy0, i, j;
    var ex = (foe.x - ox) / cell, ey = (foe.y - oy) / cell;
    var fx = Math.cos(foe.angle * DEG), fy = Math.sin(foe.angle * DEG);
    for (i = 0; i < cols; i++) {
      for (j = 0; j < rows; j++) {
        var relx = i + 0.5 - ex, rely = j + 0.5 - ey;
        var dd = hypot(relx, rely);
        if (dd < 1.5 || dd > 3.4) continue;
        var cxp = ox + cell * (i + 0.5), cyp = oy + cell * (j + 0.5);
        // 在敌人炮口正前方 25° 内、又不到 260px：是活靶位，跳过
        var ux = relx / dd, uy = rely / dd;
        var cosn = ux * fx + uy * fy;
        if (cosn > 0.9 && dd * cell < 260) continue;
        var sc = Math.abs(dd - 2.05);
        var th = m.cast(cxp, cyp, ux, uy, dd * cell + 40);
        if (th >= dd * cell - 30) sc -= 0.8;          // 有直射视野
        sc += hypot(cxp - me.x, cyp - me.y) / cell * 0.25;
        if (sc < bs) { bs = sc; best = i + j * cols; }
      }
    }
    return best;
  }

  function pickTarget(obs, me, foes, m, st, cell, cols, rows, ox, oy) {
    var cx = clamp(Math.floor((me.x - ox) / cell), 0, cols - 1);
    var cy = clamp(Math.floor((me.y - oy) / cell), 0, rows - 1);
    var ci = cx + cy * cols;
    if (!st.bfs || st.bfsCell !== ci || (st.f % 30) === 0) {
      st.bfs = bfsAll(obs.maze, cx, cy, cols, rows);
      st.bfsCell = ci;
    }
    var best = null, bs = 1e9, i;
    for (i = 0; i < foes.length; i++) {
      var f = foes[i];
      var ex = clamp(Math.floor((f.x - ox) / cell), 0, cols - 1);
      var ey = clamp(Math.floor((f.y - oy) / cell), 0, rows - 1);
      var ei = ex + ey * cols;
      var dv = st.bfs ? st.bfs.dist[ei] : -1;
      if (dv === undefined || dv < 0) dv = 30;
      var s = dv + hypot(f.x - me.x, f.y - me.y) / cell * 0.35;
      if (f.weapon === 'DeathRay') s -= 1.0;      // 死光持有者优先打
      if (s < bs) { bs = s; best = f; }
    }
    if (!best) return foes[0] || null;
    var gx = clamp(Math.floor((best.x - ox) / cell), 0, cols - 1);
    var gy = clamp(Math.floor((best.y - oy) / cell), 0, rows - 1);
    var gi = gx + gy * cols;
    if (!st.spot || (st.f % 24) === 0) {
      var sp2 = pickSpot(me, best, m, cell, cols, rows, ox, oy);
      if (sp2 >= 0) st.spot = sp2;
    }
    if (st.spot !== undefined && st.spot >= 0) gi = st.spot;
    if (!st.path || st.pathGoal !== gi || (st.f % 24) === 0) {
      st.path = buildPath(st.bfs, gi, ox, oy, cell, cols);
      st.pathGoal = gi;
      // 路点不要每次重建都归零：挑离自己最近的那个，否则会一直掉头回自己格心
      st.wp = 0;
      if (st.path) {
        var np0 = st.path.length / 2, bw = 0, bd = 1e9;
        for (var q = 0; q < np0; q++) {
          var dq = hypot(me.x - st.path[q * 2], me.y - st.path[q * 2 + 1]);
          if (dq < bd) { bd = dq; bw = q; }
        }
        st.wp = bw;
      }
    }
    if (st.path) {
      var np = st.path.length / 2;
      while (st.wp < np - 1 && hypot(me.x - st.path[st.wp * 2], me.y - st.path[st.wp * 2 + 1]) < 18) st.wp++;
      st.dbgPath = st.path;
    } else st.dbgPath = null;
    return best;
  }

  /* ---- 期望动作 ---- */
  function decideWant(me, tgt, aim, m, st) {
    var want = { mv: 0, tr: 0 };
    // 只有在"近、快、反弹少"的射击解出现时才停下来打；远距离绕射继续靠近
    if (aim && aim.tHit <= 0.9 && aim.b <= 2) {
      if (aim.k > 0) want.tr = 1;
      else if (aim.k < 0) want.tr = -1;
      want.mv = 1;                 // 边绕圈边对准，不停车
      return want;
    }
    if (st.repositionUntil && st.t < st.repositionUntil) {
      want.mv = 1;                    // 打完别沿原路后退（子弹原路回来），往前拐走
      want.tr = st.repTr || 1;
      return want;
    }
    if (!tgt || !st.path) {
      want.tr = (Math.floor(st.t * 4) % 2) ? 1 : -1;
      want.mv = 1;
      return want;
    }
    var wx = st.path[st.wp * 2], wy = st.path[st.wp * 2 + 1];
    var dx = wx - me.x, dy = wy - me.y, dl = hypot(dx, dy);
    if (dl < 20 && st.wp < st.path.length / 2 - 1) {
      st.wp++;
      wx = st.path[st.wp * 2]; wy = st.path[st.wp * 2 + 1];
      dx = wx - me.x; dy = wy - me.y;
    }
    var wa = Math.atan2(dy, dx) * R2D;
    var err = wrapd(wa - me.angle);
    if (Math.abs(err) > 3) want.tr = err > 0 ? 1 : -1;
    // 边转边开（画弧比"停下来转"快得多）；只有大角度才先原地转
    if (Math.abs(err) < 30) want.mv = 1;
    // 车头正前方 22px 内是墙时不要硬顶（大角度时本来就停着转）
    if (want.mv > 0 && Math.abs(err) < 12 &&
        m.pointWall(me.x + Math.cos(me.angle * DEG) * 22, me.y + Math.sin(me.angle * DEG) * 22, 7)) want.mv = 0;
    return want;
  }

  /* ---- 躲避 ---- */
  function evalDodge(m, me, st, thN, want) {
    var cand = [], i, j;
    function add(tr, tn, mvA, mvB, tag) { cand.push({ tr: tr, tn: tn, mvA: mvA, mvB: mvB, tag: tag }); }
    add(0, 0, 0, 0, 'idle');
    add(0, 0, 1, 1, 'fwd');
    add(0, 0, -1, -1, 'back');
    // 注意：tn=0 表示"整段都不转"，所以纯转向必须写 99
    add(-1, 99, 0, 0, 'l');
    add(1, 99, 0, 0, 'r');
    add(-1, 99, 1, 1, 'lf');
    add(1, 99, 1, 1, 'rf');
    add(-1, 99, -1, -1, 'lb');
    add(1, 99, -1, -1, 'rb');
    // "先转 n 帧再走/再退"：处理"车头不对、硬走会撞墙"的局面
    var nt = [3, 7, 12], q, nn;
    for (q = 0; q < nt.length; q++) {
      nn = nt[q];
      add(-1, nn, 1, 1, 't' + nn + 'f');
      add(1, nn, 1, 1, 't' + nn + 'f');
      add(-1, nn, -1, -1, 't' + nn + 'b');
      add(1, nn, -1, -1, 't' + nn + 'b');
    }
    if (want.tr === 0 && want.mv === 0) add(0, 0, 0, 0, 'want');
    else if (want.tr === 0) add(0, 0, want.mv, want.mv, 'want');
    else {
      add(want.tr, 99, want.mv, want.mv, 'want');
      add(want.tr, 6, want.mv, want.mv, 'want6');
      add(want.tr, 6, 0, want.mv, 'wantGo');
    }
    if (thN === 0) {
      var up0 = want.mv > 0, down0 = want.mv < 0;
      return { up: up0, down: down0, left: want.tr < 0, right: want.tr > 0, turn: want.tr !== 0,
        hit: 99, clear: 99, safe: true, tag: 'want' };
    }
    var coreN = cand.length;
    var best = null, bestSc = -1e18, bestSafe = false, safeN = 0;
    for (i = 0; i < coreN; i++) {
      var r = evalOne(m, me, st, thN, cand[i], want);
      if (r.score > bestSc) {
        bestSc = r.score; best = cand[i];
        best.hit = r.hit; best.clear = r.clear; best.safe = r.hit === 99;
      }
      if (r.hit === 99 && r.clear > 10) bestSafe = true;
      if (r.hit === 99) safeN++;
    }
    if (!bestSafe) {
      for (j = 0; j < 8; j++) {
        var err2 = wrapd(me.angle + j * 45 - me.angle);
        if (Math.abs(err2) < 10) continue;
        var nn = Math.min(45, Math.ceil(Math.abs(err2) / 4));
        var trr = err2 > 0 ? 1 : -1;
        add(trr, nn, 0, 1, 'go');
        add(trr, nn, 0, -1, 'gob');
        add(trr, nn, 0, 0, 'got');
      }
      for (i = coreN; i < cand.length; i++) {
        var r2 = evalOne(m, me, st, thN, cand[i], want);
        if (r2.score > bestSc) {
          bestSc = r2.score; best = cand[i];
          best.hit = r2.hit; best.clear = r2.clear; best.safe = r2.hit === 99;
        if (r2.hit === 99) safeN++;
        }
      }
    }
    if (!best) best = { tr: 0, tn: 0, mvA: 0, mvB: 0, hit: 99, clear: 99, safe: true, tag: 'idle' };
    var up = best.tn > 0 ? best.mvA > 0 : best.mvB > 0;
    var down = best.tn > 0 ? best.mvA < 0 : best.mvB < 0;
    var left = best.tn > 0 && best.tr < 0, right = best.tn > 0 && best.tr > 0;
    best.up = up; best.down = down; best.left = left; best.right = right;
    best.turn = left || right;
    return best;
  }

  function evalOne(m, me, st, thN, pol, want) {
    simBody(m, me, st, pol);
    var hit = riskOf(st, st.th, thN), clear = RCLEAR, sc;
    if (hit !== 99) sc = 260 + Math.min(hit, 40) * 1.5 - Math.max(0, 9 - clear) * 3;
    else sc = 1000 + Math.min(clear, 26) * 5;
    if (pol.mvA === 0 && pol.mvB === 0) sc -= 55;
    if (pol.mvB !== 0 && pol.mvB === st.wantMv) sc += 12;
    if (pol.tr !== 0 && pol.tr === st.wantTr) sc += 10;
    if (pol.mvB !== 0 && pol.mvB === -(st.wantMv || 0)) sc -= 14;
    if (pol.tag === 'want') sc += 26;
    if (bodyBump > 0) sc -= bodyBump * 14;
    // 敌人炮口直线的软代价（每 6 帧查一次位置）
    for (var j = 0; j < 6; j++) {
      var f = j * 10;
      for (var ei = 0; ei < st.foeLine.length; ei++) {
        var L = st.foeLine[ei];
        var dx = st.bx[f] - L.x, dy = st.by[f] - L.y;
        var proj = dx * L.dx + dy * L.dy;
        if (proj < 20 || proj > 330) continue;
        var px = dx - L.dx * proj, py = dy - L.dy * proj;
        var d2 = px * px + py * py;
        if (d2 < 20 * 20) sc -= 18 - Math.min(14, Math.sqrt(d2));
      }
    }
    return { hit: hit, clear: clear, score: sc };
  }

  /* ---- 其它武器 ---- */
  function weaponFire(obs, me, foes, m, st, chosen, w) {
    var i, near = 1e9;
    for (i = 0; i < foes.length; i++) near = Math.min(near, hypot(foes[i].x - me.x, foes[i].y - me.y));
    var since = st.t - (st.lastFire === undefined ? -9 : st.lastFire);
    if (w === 'FragBomb') {
      var big = null, bs = obs.bullets || [];
      for (i = 0; i < bs.length; i++) if (bs[i] && bs[i].owner === me.id && bs[i].kind === 'large') big = bs[i];
      if (big) {
        var de = 1e9;
        for (i = 0; i < foes.length; i++) de = Math.min(de, hypot(big.x - foes[i].x, big.y - foes[i].y));
        return hypot(big.x - me.x, big.y - me.y) > 100 && de < 90;
      }
      if (since < 0.6) return false;
      if (near > 150) return false;
      var d = hypot(foes[0].x - me.x, foes[0].y - me.y);
      return true;
    }
    if (w === 'HomingMissile') {
      if (since < 0.8) return false;
      if (near > 260) return false;
      if (!m.muzzleSafe(me.x, me.y, me.angle)) return false;
      var tg = nearestFoe(me, foes);
      var md = hypot(me.x - (me.x + Math.cos(me.angle * DEG) * MUZ), me.y - (me.y + Math.sin(me.angle * DEG) * MUZ));
      return hypot(tg.x - me.x, tg.y - me.y) > md + 25;
    }
    if (w === 'RCMissile') {
      if (since < 0.8) return false;
      if (!m.muzzleSafe(me.x, me.y, me.angle)) return false;
      var tg2 = nearestFoe(me, foes);
      if (!tg2) return false;
      var ang = Math.atan2(tg2.y - me.y, tg2.x - me.x) * R2D;
      return Math.abs(wrapd(ang - me.angle)) < 40 && near < 520;
    }
    if (w === 'Mines') {
      return near > 115 && since > 1.0 && m.muzzleSafe(me.x, me.y, me.angle);
    }
    if (w === 'WallBreaker') return true;
    if (w === 'DeathRay') {
      if (near > 520) return false;
      if (!st.rayStage) { st.rayStage = 1; st.rayT0 = st.t; return true; }
      if (st.rayStage === 1 && st.t - st.rayT0 > 1.85) { st.rayStage = 2; return true; }
      return false;
    }
    return false;
  }
  function nearestFoe(me, foes) {
    var best = null, bd = 1e9;
    for (var i = 0; i < foes.length; i++) {
      var d = hypot(foes[i].x - me.x, foes[i].y - me.y);
      if (d < bd) { bd = d; best = foes[i]; }
    }
    return best;
  }

  function steerRC(obs, me, foes, m, out, st) {
    var ms = obs.missiles || [], rc = null, i;
    for (i = 0; i < ms.length; i++) if (ms[i] && ms[i].kind === 'rc' && ms[i].owner === me.id) rc = ms[i];
    st.debug = { path: null, target: null, note: '操控遥控导弹' };
    if (!rc) return;
    var tg = null, bd = 1e9;
    for (i = 0; i < foes.length; i++) {
      var d = hypot(rc.x - foes[i].x, rc.y - foes[i].y);
      if (d < bd) { bd = d; tg = foes[i]; }
    }
    if (!tg) return;
    var wa = Math.atan2(tg.y - rc.y, tg.x - rc.x) * R2D;
    var er = wrapd(wa - (+rc.angle || 0));
    if (er > 1.6) out.right = true; else if (er < -1.6) out.left = true;
    var cx = (m.bx0 + m.bx1) / 2, cy = (m.by0 + m.by1) / 2;
    if (rc.x < m.bx0 + 45 || rc.x > m.bx1 - 45 || rc.y < m.by0 + 45 || rc.y > m.by1 - 45) {
      var ca = Math.atan2(cy - rc.y, cx - rc.x) * R2D;
      var ce = wrapd(ca - (+rc.angle || 0));
      if (ce > 2) out.right = true; else if (ce < -2) out.left = true;
    }
  }

  function noteOf(st, chosen, aim, weapon, tgt) {
    if (st.escapeUntil && st.t < st.escapeUntil) return '卡住了，倒车脱困';
    if (weapon === 'RCMissile') return '操控遥控导弹';
    if (weapon === 'DeathRay') return '死亡射线准备';
    if (chosen && chosen.hit !== 99) return '侧移躲弹';
    if (chosen && chosen.tag === 'want' && st.wantMv === 0 && st.wantTr !== 0) return '转向瞄准';
    if (aim) return aim.b === 0 ? '直射' : ('反弹' + aim.b + '次打拐角');
    if (st.repositionUntil && st.t < st.repositionUntil) return '打完换位';
    if (!tgt) return '找目标';
    return '找射击位置';
  }

  /* ============================ 注册 ============================ */
  if (typeof TT !== 'undefined' && TT && typeof TT.registerAI === 'function') {
    TT.registerAI('doubao', {
      thinkEvery: 0,
      init: function (info) { },
      act: act
    });
  }
})();
//（注：内容由AI生成）
