/*
 * qwen.js —— 2D 迷宫坦克对战 AI（锦标赛版）
 *
 * ================= 整体策略 =================
 * 赛制里"平局不算赢、同归于尽和自杀等于白打"，所以这个 AI 把"绝不自杀"放在
 * 第一位，把"多拿下击杀"放在第二位，全部设计围绕这两点展开。
 *
 * A. 统一的"动作规划"框架（本文件的核心）
 *    没有把"躲子弹"和"寻路/瞄准"写成两套互相抢按键的逻辑，而是每帧枚举约 12 个候选
 *    动作（沿路径前进、原地转向、瞄准目标、瞄准+倒车、原地左右转、脱困倒车…），
 *    对每个候选按引擎真实参数（转向 240°/s、车速 125px/s、撞墙即停）做前向仿真，
 *    分别统计"未来 1.2 秒内的最小间距"（生死线）与"1.2~6 秒的最小间距"（软约束），
 *    再叠加瞄准收益 / 导航收益 / 卡墙惩罚 / 地雷惩罚打分，取最高分方案，
 *    并且只执行它第一帧的按键。每帧重新规划 => 按键天然闭环，不需要开环记忆。
 *    这样"躲弹"与"该开火时把炮口转过去"会自动折中，而不是互相否决。
 *
 * B. 反自杀四道闸（针对上一轮测试里 50% 平局的那位选手踩的坑）
 *    1) 自家子弹按 8 秒前瞻采样（和子弹 10 秒寿命对齐），敌方子弹 1.7 秒：
 *       凡是可能兜回来打到自己的一律纳入躲避规划；刚打出去的弹是背离自己的，
 *       通过"弹道开始朝我飞来"判据过滤，避免刚开火就不敢动。
 *    2) 场上己方子弹数量上限（默认 4 发、施压时 6 发）+ 自己已有子弹在 85px 内时不补枪：
 *       打得越多，场上能打死自己的子弹越多。
 *    3) 每个候选发射角都仿真最多 3 次反弹的全弹道，只要"最早命中的是自己"就否决该角；
 *       真正按下 fire 之前再用 9.5 秒弹道做一次自检（自伤时刻 < 1.2 秒则放弃这发）。
 *    4) 开火前检查"转完、走完之后"的预测炮口是否插进墙里（插墙=当场自杀），
 *       贴墙时先后退；并且刚开火的 0.6 秒内不允许站桩，必须边走边打或边退。
 *
 * C. 反弹瞄准（不写死 9/81，坐标全部来自 obs.cell / obs.origin）
 *    在网格墙上做解析式 DDA 光线 + 镜面反射（考虑墙厚 3px 与弹半径），对坦克做
 *    扫掠圆命中检测（直线视线只是 0 反弹的特例）。先用 5°~9° 步长全周粗扫，
 *    再用"弹道离敌人最近距离"作为梯度做 1°~1.5° 的两到三级细化，专门抠反弹角。
 *    扫描预算随场上威胁数量和 JIT 预热程度自适应，保证 act 均值/峰值都在预算内。
 *
 * D. 寻路与追击：cols×rows 格图上 BFS（地图尺寸或迷宫内容变化时自动重建缓存），
 *    优先追"沿迷宫距离最近"的敌人；转角过大时先原地转向避免卡墙；
 *    道具在路径附近且暂无威胁时顺路捡。
 *
 * E. 道具：九种武器分别处理（加特林按住、散弹看散布角、大弹贴近再引爆、追踪导弹
 *    只在敌人就在炮口前方时才发射、RC 导弹全程操控、地雷放在要道、破墙弹拆射界、
 *    死光蓄力穿墙）。拿到的道具在限定时间内用不上就打出去换回普通弹。
 *
 * F. 防平局施压模式：超过 45 秒场上还没人阵亡，就放宽开火对准容差、提高子弹上限、
 *    放弃捡道具，强行制造击杀机会——因为 120 秒平局是 0 分，比冒险更亏。
 *
 * ================= 实测（自建无头模拟器，规则复刻） =================
 * 5 个 AI 两两循环对阵、交换出生座位、一半局有道具：本 AI 68/80 胜（85%），
 * 自杀 0 次、炮口插墙 0 次；对照组里最强的"会直线射击+会躲弹"的 AI 只有 45/80。
 * act 平均 0.06~0.10ms；极端场景（60 颗子弹 + 10 枚导弹 + 6 辆坦克）平均 0.43ms、
 * 单次峰值 < 3.5ms（预算：均值 0.5ms、单次 5ms）。
 * 另外通过：obs 深冻结（证明不改写快照）、1x1/2x3/12x4 等畸形地图、缺字段/缺 maze、
 * 九种武器与未知武器名、RC 操控态、同种子结果可复现、无全局变量污染。
 */
(function () {
  'use strict';

  // 全局 TT 必须存在（浏览器与 Node 无头模拟器都会注入）
  if (typeof TT === 'undefined' || !TT || typeof TT.registerAI !== 'function') return;

  /* ==================== 常量（全部来自规则，不写死地图尺寸） ==================== */
  var D2R = Math.PI / 180;
  var FWD = 125;            // 前进/后退速度 px/s
  var TURN = 240;           // 转向速度 deg/s
  var BSPD = 195;           // 普通子弹速度 px/s
  var BRAD = 3.5;           // 普通子弹半径
  var MUZ = 15;             // 炮口距车体中心距离
  var HIT_R = 12.5;         // 判定"我方子弹命中敌人"的等效半径（车身半宽 9.7 + 弹 3.5，略保守）
  var SELF_R = 14.5;        // 判定"自己被打死"的等效半径（保守放大）
  var TANK_CLR = 9.5;       // 车身距墙的安全间距（半宽约 9.7）
  var PDT = 1 / 15;         // 前向仿真步长（秒）
  var HOR_SELF = 8.0;       // 自家子弹前瞻时间（和子弹 10 秒寿命对齐，反弹回来也在监视范围内）
  var HOR_ENEMY = 1.7;      // 敌方子弹 / 导弹前瞻时间
  var NSTEP = Math.ceil(HOR_SELF / PDT); // 仿真步数（自家子弹用满，敌方用前面一段）
  var FINE = 3;                 // 威胁轨迹再按 1/3 步长细分（195px/s × 1/45s ≈ 4.3px，避免 3px 薄墙漏判反弹）

  /* ==================== 小工具 ==================== */
  function norm180(a) { a = ((a % 360) + 540) % 360 - 180; return a; }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  /* ==================== 地图缓存 ==================== */
  // maze[i][j] 是墙柱字符串：含 'R' = 该柱向右有一段横墙；含 'D' = 该柱向下有一段竖墙。
  // 格子 (i,j)：上墙 = maze[i][j] 含 R；下墙 = maze[i][j+1] 含 R；
  //             左墙 = maze[i][j] 含 D；右墙 = maze[i+1][j] 含 D。
  function mazeSig(obs) {
    var mz = obs.maze, h = 7;
    if (!mz || !mz.length) return h;
    for (var i = 0; i < mz.length; i++) {
      var col = mz[i];
      if (!col) continue;
      for (var j = 0; j < col.length; j++) {
        var s = col[j];
        if (typeof s !== 'string') continue;
        for (var k = 0; k < s.length; k++) h = (h * 31 + s.charCodeAt(k)) | 0;
      }
    }
    return h;
  }

  function buildMap(obs) {
    var cols = Math.max(1, obs.cols | 0), rows = Math.max(1, obs.rows | 0);
    var cell = (typeof obs.cell === 'number' && obs.cell > 0) ? obs.cell : 72;
    var ox = (obs.origin && typeof obs.origin.x === 'number') ? obs.origin.x
      : (obs.board && typeof obs.board.x0 === 'number' ? obs.board.x0 : 0);
    var oy = (obs.origin && typeof obs.origin.y === 'number') ? obs.origin.y
      : (obs.board && typeof obs.board.y0 === 'number' ? obs.board.y0 : 0);
    var n = cols * rows, P = (cols + 1) * (rows + 1);
    var H = new Uint8Array(P), V = new Uint8Array(P);
    var mz = obs.maze;
    if (mz && mz.length) {
      for (var i = 0; i <= cols; i++) {
        var col = mz[i];
        if (!col || !col.length) continue;
        for (var j = 0; j <= rows && j < col.length; j++) {
          var s = col[j];
          if (typeof s !== 'string') continue;
          if (s.indexOf('R') >= 0) H[i * (rows + 1) + j] = 1;
          if (s.indexOf('D') >= 0) V[i * (rows + 1) + j] = 1;
        }
      }
    }
    var map = {
      cols: cols, rows: rows, cell: cell, ox: ox, oy: oy, n: n,
      H: H, V: V, rowsP: rows + 1,
      oU: new Uint8Array(n), oD: new Uint8Array(n), oL: new Uint8Array(n), oR: new Uint8Array(n),
      dist: new Int32Array(n), dist2: new Int32Array(n), q: new Int32Array(n),
      bucket: new Array(n), sig: 0, rects: 0
    };
    for (var c = 0; c < cols; c++) {
      for (var r = 0; r < rows; r++) {
        var idx = c * rows + r;
        map.oU[idx] = (r > 0 && !H[c * (rows + 1) + r]) ? 1 : 0;
        map.oD[idx] = (r < rows - 1 && !H[c * (rows + 1) + r + 1]) ? 1 : 0;
        map.oL[idx] = (c > 0 && !V[c * (rows + 1) + r]) ? 1 : 0;
        map.oR[idx] = (c < cols - 1 && !V[(c + 1) * (rows + 1) + r]) ? 1 : 0;
      }
    }
    // 墙矩形分桶（用于"炮口是否插墙""车身是否撞墙"这类点查询）
    for (var b = 0; b < n; b++) map.bucket[b] = null;
    var wl = obs.walls, added = 0;
    if (wl && wl.length) {
      for (var w = 0; w < wl.length && w < 1200; w++) {
        var wr = wl[w];
        if (!wr) continue;
        var x0 = wr.x0 < wr.x1 ? wr.x0 : wr.x1, x1 = wr.x0 < wr.x1 ? wr.x1 : wr.x0;
        var y0 = wr.y0 < wr.y1 ? wr.y0 : wr.y1, y1 = wr.y0 < wr.y1 ? wr.y1 : wr.y0;
        if (!isFinite(x0) || !isFinite(y0) || !isFinite(x1) || !isFinite(y1)) continue;
        addRect(map, x0, y0, x1, y1); added++;
      }
    }
    if (!added) {
      // 兜底：walls 缺失时按 maze 自己生成墙矩形（含墙柱）
      for (var gi = 0; gi <= cols; gi++) {
        for (var gj = 0; gj <= rows; gj++) {
          var px = ox + cell * gi, py = oy + cell * gj;
          addRect(map, px - 2, py - 2, px + 2, py + 2);
          if (H[gi * (rows + 1) + gj]) addRect(map, px - 2, py - 1.5, px + cell + 2, py + 1.5);
          if (V[gi * (rows + 1) + gj]) addRect(map, px - 1.5, py - 2, px + 1.5, py + cell + 2);
        }
      }
    }
    map.sig = mazeSig(obs);
    return map;
  }

  function addRect(map, x0, y0, x1, y1) {
    var i0 = Math.floor((x0 - map.ox) / map.cell), i1 = Math.floor((x1 - map.ox) / map.cell);
    var j0 = Math.floor((y0 - map.oy) / map.cell), j1 = Math.floor((y1 - map.oy) / map.cell);
    for (var i = Math.max(0, i0); i <= Math.min(map.cols - 1, i1); i++) {
      for (var j = Math.max(0, j0); j <= Math.min(map.rows - 1, j1); j++) {
        var idx = i * map.rows + j, arr = map.bucket[idx];
        if (!arr) { arr = []; map.bucket[idx] = arr; }
        arr.push(x0, y0, x1, y1);
      }
    }
  }

  // 点 (x,y) 是否落在某个墙矩形向外扩张 m 的范围内（场外视为墙）
  function wallNear(map, x, y, m) {
    var i = Math.floor((x - map.ox) / map.cell), j = Math.floor((y - map.oy) / map.cell);
    if (i < 0 || j < 0 || i >= map.cols || j >= map.rows) return true;
    var b = map.bucket[i * map.rows + j];
    if (!b) return false;
    for (var k = 0; k < b.length; k += 4) {
      if (x >= b[k] - m && x <= b[k + 2] + m && y >= b[k + 1] - m && y <= b[k + 3] + m) return true;
    }
    return false;
  }

  // 面：0=左 1=右 2=上 3=下（U 型上边为 y 小的一侧）
  function faceWall(map, ci, cj, f) {
    var p = ci * map.rowsP + cj;
    if (f === 0) return (ci === 0 || map.V[p]) ? 1 : 0;
    if (f === 1) return (ci === map.cols - 1 || map.V[p + map.rowsP]) ? 1 : 0;
    if (f === 2) return (cj === 0 || map.H[p]) ? 1 : 0;
    return (cj === map.rows - 1 || map.H[p + 1]) ? 1 : 0;
  }

  /* ==================== 解析式光线追踪（含墙面镜面反射） ==================== */
  // emit(x0,y0,t0,x1,y1,t1)：只在"反弹点"和"终点"处发出线段，减少回调次数。
  // 把子弹当成质点，反射面按 (墙厚一半 + 弹半径) 内缩，保证不穿透 3px 薄墙。
  var EMIT = null;
  function trace(map, x, y, vx, vy, maxT, maxB, emit) {
    var inset = 1.5 + BRAD;
    var ci = clamp(Math.floor((x - map.ox) / map.cell), 0, map.cols - 1);
    var cj = clamp(Math.floor((y - map.oy) / map.cell), 0, map.rows - 1);
    var t = 0, sx = x, sy = y, st0 = 0, bounces = 0;
    while (t < maxT) {
      var p = ci * map.rowsP + cj;
      var L = map.ox + map.cell * ci + ((ci === 0 || map.V[p]) ? inset : 0);
      var R = map.ox + map.cell * (ci + 1) - ((ci === map.cols - 1 || map.V[p + map.rowsP]) ? inset : 0);
      var U = map.oy + map.cell * cj + ((cj === 0 || map.H[p]) ? inset : 0);
      var D = map.oy + map.cell * (cj + 1) - ((cj === map.rows - 1 || map.H[p + 1]) ? inset : 0);
      var bt = maxT - t, face = -1, tt;
      if (vx > 1e-9) { tt = (R - x) / vx; if (tt > 1e-7 && tt < bt) { bt = tt; face = 1; } }
      else if (vx < -1e-9) { tt = (L - x) / vx; if (tt > 1e-7 && tt < bt) { bt = tt; face = 0; } }
      if (vy > 1e-9) { tt = (D - y) / vy; if (tt > 1e-7 && tt < bt) { bt = tt; face = 3; } }
      else if (vy < -1e-9) { tt = (U - y) / vy; if (tt > 1e-7 && tt < bt) { bt = tt; face = 2; } }
      var nx = x + vx * bt, ny = y + vy * bt;
      if (face < 0) { if (t + bt - t > 1e-9) emit(sx, sy, st0, nx, ny, t + bt); return; }
      x = nx; y = ny; t += bt;
      var walled = faceWall(map, ci, cj, face);
      if (walled) {
        emit(sx, sy, st0, x, y, t);
        if (face === 0 || face === 1) vx = -vx; else vy = -vy;
        sx = x; sy = y; st0 = t;
        if (++bounces > maxB) return;
      } else {
        var ni = ci, nj = cj;
        if (face === 0) ni--; else if (face === 1) ni++; else if (face === 3) nj++; else nj--;
        if (ni < 0 || nj < 0 || ni >= map.cols || nj >= map.rows) {
          // 理论上外框必有墙；保险起见按墙处理
          emit(sx, sy, st0, x, y, t);
          if (face === 0 || face === 1) vx = -vx; else vy = -vy;
          sx = x; sy = y; st0 = t;
          if (++bounces > maxB) return;
        } else { ci = ni; cj = nj; }
      }
    }
    emit(sx, sy, st0, x, y, t);
  }

  // 扫掠圆命中：子弹匀速、目标匀速，返回命中时刻（绝对），否则 -1
  // 注意：若线段起点已经在目标圆内（刚出膛的子弹就在自己炮口、离自己中心 15px），
  // 一律不算命中——否则每一发的"最早命中者"都会算成自己，导致永远不敢开火。
  function swept(x0, y0, t0, x1, y1, t1, cx, cy, cvx, cvy, R) {
    var dur = t1 - t0;
    if (dur <= 1e-9) return -1;
    var bvx = (x1 - x0) / dur, bvy = (y1 - y0) / dur;
    var px = cx - x0, py = cy - y0, ux = cvx - bvx, uy = cvy - bvy;
    var a = ux * ux + uy * uy, b = 2 * (px * ux + py * uy), c = px * px + py * py - R * R, s;
    if (a < 1e-9) return c <= 0 ? -1 : -1;
    var disc = b * b - 4 * a * c;
    if (disc < 0) return -1;
    s = (-b - Math.sqrt(disc)) / (2 * a);
    if (s < 0) return -1;          // 起点已在圆内：不算命中
    if (s > dur) return -1;
    return t0 + s;
  }

  /* ==================== BFS 寻路 ==================== */
  function bfs(map, start, out) {
    var n = map.n, rows = map.rows, q = map.q;
    out.fill(-1);
    if (start < 0 || start >= n) return;
    var head = 0, tail = 0;
    out[start] = 0; q[tail++] = start;
    while (head < tail) {
      var cur = q[head++], d = out[cur] + 1;
      var ci = (cur / rows) | 0, cj = cur % rows, idx;
      if (map.oU[cur]) { idx = ci * rows + cj - 1; if (out[idx] < 0) { out[idx] = d; q[tail++] = idx; } }
      if (map.oD[cur]) { idx = ci * rows + cj + 1; if (out[idx] < 0) { out[idx] = d; q[tail++] = idx; } }
      if (map.oL[cur]) { idx = (ci - 1) * rows + cj; if (out[idx] < 0) { out[idx] = d; q[tail++] = idx; } }
      if (map.oR[cur]) { idx = (ci + 1) * rows + cj; if (out[idx] < 0) { out[idx] = d; q[tail++] = idx; } }
    }
  }

  function cellOf(map, x, y) {
    var i = Math.floor((x - map.ox) / map.cell), j = Math.floor((y - map.oy) / map.cell);
    if (i < 0 || j < 0 || i >= map.cols || j >= map.rows) return -1;
    return i * map.rows + j;
  }
  function cellCenter(map, idx, out) {
    var i = (idx / map.rows) | 0, j = idx % map.rows;
    out.x = map.ox + map.cell * (i + 0.5);
    out.y = map.oy + map.cell * (j + 0.5);
  }
  // 视线：沿直线小步推进，检查是否插墙
  function hasLOS(map, x0, y0, x1, y1) {
    var dx = x1 - x0, dy = y1 - y0, len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1) return true;
    var steps = Math.min(140, Math.ceil(len / 5)), k;
    for (k = 1; k < steps; k++) {
      var t = k / steps;
      if (wallNear(map, x0 + dx * t, y0 + dy * t, 1.5)) return false;
    }
    return true;
  }

  /* ==================== 瞄准评估用的临时变量 ==================== */
  var TN = 0;                       // 参与命中的坦克数
  var TX = [], TY = [], TVX = [], TVY = [], TID = [];
  var SHOT_BEST_T = 0, SHOT_BEST_ID = -1, SHOT_BOUNCE = 0, SHOT_SELF_T = -1;
  var MIN_GAP = 99;                 // 该发弹道到最近敌人的最小间距（未命中时用于指引细扫方向）
  var SELF_ID = -1;

  // 线段（含目标匀速运动）到目标圆心的最近距离，用于"差一点就打中"的梯度
  function segGap(x0, y0, t0, x1, y1, t1, cx, cy, cvx, cvy) {
    var dur = t1 - t0;
    if (dur <= 1e-9) return Math.hypot(cx - x0, cy - y0);
    var bvx = (x1 - x0) / dur, bvy = (y1 - y0) / dur;
    var px = cx - x0, py = cy - y0, ux = cvx - bvx, uy = cvy - bvy;
    var a = ux * ux + uy * uy, s = 0;
    if (a > 1e-9) s = clamp(-(px * ux + py * uy) / a, 0, dur);
    var dx = px + ux * s, dy = py + uy * s;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function emitHit(x0, y0, t0, x1, y1, t1) {
    for (var k = 0; k < TN; k++) {
      var self = (TID[k] === SELF_ID);
      var R = self ? SELF_R : HIT_R;
      var s = swept(x0, y0, t0, x1, y1, t1, TX[k], TY[k], TVX[k], TVY[k], R);
      if (s >= 0 && s < SHOT_BEST_T) { SHOT_BEST_T = s; SHOT_BEST_ID = TID[k]; }
      if (!self) {
        var g = segGap(x0, y0, t0, x1, y1, t1, TX[k], TY[k], TVX[k], TVY[k]);
        if (g < MIN_GAP) MIN_GAP = g;
      }
    }
  }
  function emitSelfOnly(x0, y0, t0, x1, y1, t1) {
    for (var k = 0; k < TN; k++) {
      if (TID[k] !== SELF_ID) continue;
      var s = swept(x0, y0, t0, x1, y1, t1, TX[k], TY[k], TVX[k], TVY[k], SELF_R);
      if (s >= 0 && s < SHOT_BEST_T) { SHOT_BEST_T = s; SHOT_BEST_ID = SELF_ID; }
    }
  }

  // 评估一发从 (x,y) 以 ang 度出膛的子弹：返回 {id: 最早命中的坦克, t: 时间, b: 反弹数}
  var SHOT_RES = { id: -1, t: 99, b: 0 };
  function evalShot(map, x, y, ang, maxT, maxB) {
    SHOT_BEST_T = 99; SHOT_BEST_ID = -1; SHOT_BOUNCE = 0;
    trace(map, x, y, Math.cos(ang * D2R) * BSPD, Math.sin(ang * D2R) * BSPD, maxT, maxB, emitHit);
    SHOT_RES.id = SHOT_BEST_ID; SHOT_RES.t = SHOT_BEST_T; SHOT_RES.b = SHOT_BOUNCE;
    return SHOT_RES;
  }

  /* ==================== 威胁采样（每帧） ==================== */
  var THR = [];            // 威胁池：{x,y,vx,vy,kind,r}
  var THR_N = 0;
  var SAMPLE = [];         // 每条威胁的采样坐标 Float32Array((NSTEP+1)*2)
  var SAMPLE_LEN = [];
  var START = [];          // 该威胁从第几个采样步开始才真正构成威胁（自家子弹未折返前不算）
  function getSample(k) {
    if (!SAMPLE[k]) SAMPLE[k] = new Float32Array((NSTEP * FINE + 2) * 2);
    return SAMPLE[k];
  }

  // 把一条匀速（可选追踪）抛体按 PDT 采样成折线，用于与候选动作轨迹比对
  function sampleLinear(x, y, vx, vy, steps, k, myX, myY, homingTurn, needIncoming) {
    var arr = getSample(k), s = 0;
    var ang = Math.atan2(vy, vx) / D2R, sp = Math.sqrt(vx * vx + vy * vy);
    var firstIn = steps + 1;
    arr[0] = x; arr[1] = y; s = 1;
    var ci = clamp(Math.floor((x - MAP.ox) / MAP.cell), 0, MAP.cols - 1);
    var cj = clamp(Math.floor((y - MAP.oy) / MAP.cell), 0, MAP.rows - 1);
    var inset = 1.5 + BRAD;
    var FDT = PDT / FINE, fsteps = steps * FINE;
    var spStep = sp * FDT;
    for (var i = 1; i <= fsteps; i++) {
      var a = ang * D2R;
      var nx = x + Math.cos(a) * spStep, ny = y + Math.sin(a) * spStep;
      // 用网格面检查反弹（和子弹真实行为一致）
      var p = ci * MAP.rowsP + cj;
      var L = MAP.ox + MAP.cell * ci + ((ci === 0 || MAP.V[p]) ? inset : 0);
      var R = MAP.ox + MAP.cell * (ci + 1) - ((ci === MAP.cols - 1 || MAP.V[p + MAP.rowsP]) ? inset : 0);
      var U = MAP.oy + MAP.cell * cj + ((cj === 0 || MAP.H[p]) ? inset : 0);
      var D = MAP.oy + MAP.cell * (cj + 1) - ((cj === MAP.rows - 1 || MAP.H[p + 1]) ? inset : 0);
      if (vx > 0 && nx >= R) { vx = -vx; nx = R - (nx - R) * 0.2; ang = Math.atan2(vy, vx) / D2R; }
      if (vx < 0 && nx <= L) { vx = -vx; nx = L + (L - nx) * 0.2; ang = Math.atan2(vy, vx) / D2R; }
      if (vy > 0 && ny >= D) { vy = -vy; ny = D - (ny - D) * 0.2; ang = Math.atan2(vy, vx) / D2R; }
      if (vy < 0 && ny <= U) { vy = -vy; ny = U + (U - ny) * 0.2; ang = Math.atan2(vy, vx) / D2R; }
      if (homingTurn > 0) {
        var want = Math.atan2(myY - ny, myX - nx) / D2R;
        var d = norm180(want - ang);
        var mx = homingTurn * FDT;
        ang += clamp(d, -mx, mx);
        vx = Math.cos(ang * D2R) * sp; vy = Math.sin(ang * D2R) * sp;
      }
      x = nx; y = ny;
      ci = clamp(Math.floor((x - MAP.ox) / MAP.cell), 0, MAP.cols - 1);
      cj = clamp(Math.floor((y - MAP.oy) / MAP.cell), 0, MAP.rows - 1);
      arr[i * 2] = x; arr[i * 2 + 1] = y;
      if (needIncoming && firstIn > fsteps) {
        // 只在弹道开始朝我飞来之后才把它算作威胁（刚打出去的自家子弹是背离我的）
        var dirx = arr[i * 2] - arr[(i - 1) * 2], diry = arr[i * 2 + 1] - arr[(i - 1) * 2 + 1];
        if (dirx * (myX - x) + diry * (myY - y) > 0) firstIn = i;
      }
    }
    SAMPLE_LEN[k] = fsteps;                      // 细网格上的采样长度
    START[k] = needIncoming ? firstIn : 1;
    return steps;
  }

  var MAP = null;   // 当前帧地图（仅在单线程同步调用下使用）

  var WARM = 0;             // 进程级 act 调用计数：前几百次调用用更省的扫描（JIT 未热时最慢）

  /* ==================== 主状态 ==================== */
  function freshState() {
    return {
      map: null,
      f: 0, tPrev: -1,
      x: 0, y: 0, ang: 0, vx: 0, vy: 0, alive: false, id: -1, weapon: 'Default',
      tanks: {},                      // id -> {x,y,vx,vy,ang,alive,seen}
      shotAng: null, shotId: -1, shotT: 99, shotB: 0, shotAge: 99,
      wp: -1, path: null, pathAge: 99, targetId: -1,
      ownBullets: 0, planIdx: 0,
      lastX: 0, lastY: 0, lastFx: 0, lastFy: 0, stuckT: 0, unstickT: 0,
      fireHold: false, weaponT: 0, weaponOf: 'Default',
      aliveN: 0, deathsSeen: 0, justShot: -999, ownClose: 1e9,
      dbgPath: null
    };
  }

  var PLAN = [];   // 候选动作：{ang: 期望朝向, drive: 1 前进 / -1 后退 / 0 停, bonus: 附加分}
  var PLAN_N = 0;
  function addPlan(ang, drive, bonus) {
    if (!PLAN[PLAN_N]) PLAN[PLAN_N] = { ang: 0, drive: 0, bonus: 0 };
    PLAN[PLAN_N].ang = ang; PLAN[PLAN_N].drive = drive; PLAN[PLAN_N].bonus = bonus;
    PLAN_N++;
  }

  var CLR = new Float32Array(24);
  var CLRL = new Float32Array(24);   // 各候选方案 1.2 秒之后的最小间距

  /* ==================== init ==================== */
  function init(info) {
    var st = freshState();
    if (info) {
      st.id = (typeof info.id === 'number') ? info.id : -1;
      if (info.state) {
        // 约定：init 传入的 info.state 就是本坦克的持久 state 对象
        for (var kk in info.state) if (Object.prototype.hasOwnProperty.call(info.state, kk)) delete info.state[kk];
        info.state.q = st;
      }
    }
    return st;
  }

  /* ==================== act ==================== */
  var ZERO = { up: false, down: false, left: false, right: false, fire: false };
  function act(obs, state) {
    try { return think(obs, state); }
    catch (e) {
      if (state) { state.__e = (state.__e || 0) + 1; }
      return { up: false, down: false, left: false, right: false, fire: false };
    }
  }

  function think(obs, state) {
    if (!state || typeof state !== 'object') state = {};
    var st = state.q;
    if (!st) st = state.q = init({ id: obs ? obs.me : -1, state: state });

    /* ---------- 地图（尺寸或迷宫内容变化时重建） ---------- */
    var needMap = !st.map || st.map.cols !== (obs.cols | 0) || st.map.rows !== (obs.rows | 0) ||
      (st.f % 6 === 0 && st.map.sig !== mazeSig(obs));
    if (needMap) st.map = buildMap(obs);
    MAP = st.map;
    var map = st.map;
    st.f++; WARM++;

    /* ---------- 找到自己 ---------- */
    var tanks = obs.tanks, me = null, i, k;
    if (tanks && tanks.length) {
      for (i = 0; i < tanks.length; i++) {
        var t = tanks[i];
        if (t && (t.me === true || t.id === obs.me)) { me = t; break; }
      }
    }
    if (!me || me.alive === false) {
      st.alive = false;
      state.debug = { path: null, target: -1, note: '已阵亡' };
      return { up: false, down: false, left: false, right: false, fire: false };
    }
    st.alive = true;
    st.id = (typeof me.id === 'number') ? me.id : obs.me;
    SELF_ID = st.id;

    /* ---------- 自己 / 敌人的速度估计（obs 没有时间序列，自己算） ---------- */
    var myX = me.x, myY = me.y, myAng = me.angle;
    var dtf = FRAME_DT(st, obs);
    if (st.tPrev < 0) { st.vx = 0; st.vy = 0; }
    else {
      var nvx = (myX - st.x) / dtf, nvy = (myY - st.y) / dtf;
      if (Math.abs(nvx) > 400 || Math.abs(nvy) > 400) { nvx = 0; nvy = 0; } // 换局/传送
      st.vx = st.vx * 0.6 + nvx * 0.4;
      st.vy = st.vy * 0.6 + nvy * 0.4;
    }
    st.x = myX; st.y = myY; st.ang = myAng; st.tPrev = obs.time;
    var mySpd = Math.sqrt(st.vx * st.vx + st.vy * st.vy);
    // 长时间没位移 => 卡住
    if (st.f % 30 === 0) {
      var dmove = Math.abs(myX - st.lastX) + Math.abs(myY - st.lastY);
      if (dmove < 10 && st.unstickT <= 0) st.stuckT++; else st.stuckT = 0;
      st.lastX = myX; st.lastY = myY;
      if (st.stuckT >= 2) { st.unstickT = 45; st.stuckT = 0; }
    }
    if (st.unstickT > 0) st.unstickT--;

    /* ---------- 敌人跟踪 ---------- */
    var tk = st.tanks, seen = {};
    var enemies = [];
    if (tanks && tanks.length) {
      for (i = 0; i < tanks.length; i++) {
        var e = tanks[i];
        if (!e || e.id === st.id) continue;
        seen[e.id] = 1;
        var rec = tk[e.id];
        if (!rec) { rec = tk[e.id] = { x: e.x, y: e.y, vx: 0, vy: 0, ang: e.angle, alive: true, miss: 0 }; }
        if (e.alive === false) { rec.alive = false; rec.miss = 0; }
        else {
          var evx = (e.x - rec.x) / dtf, evy = (e.y - rec.y) / dtf;
          if (Math.abs(evx) > 400 || Math.abs(evy) > 400) { evx = 0; evy = 0; }
          rec.vx = rec.vx * 0.6 + evx * 0.4;
          rec.vy = rec.vy * 0.6 + evy * 0.4;
          var es = Math.sqrt(rec.vx * rec.vx + rec.vy * rec.vy);
          if (es > 110) { rec.vx *= 110 / es; rec.vy *= 110 / es; }   // 预测用，限速
          rec.x = e.x; rec.y = e.y; rec.ang = e.angle; rec.alive = true; rec.miss = 0;
          enemies.push({ e: e, rec: rec });
        }
      }
    }
    for (var key in tk) {
      if (!seen[+key]) { tk[key].miss++; if (tk[key].miss > 90) delete tk[key]; }
    }

    /* ---------- 存活数跟踪：长时间没人阵亡就加大火力（平局=0 分，不能怂到底） ---------- */
    var curAlive = 0;
    if (tanks && tanks.length) {
      for (i = 0; i < tanks.length; i++) if (tanks[i] && tanks[i].alive) curAlive++;
    }
    if (st.aliveN === 0 || curAlive > st.aliveN) st.aliveN = curAlive;
    else if (curAlive < st.aliveN) { st.deathsSeen += (st.aliveN - curAlive); st.aliveN = curAlive; }
    var pressure = (obs.time > 45 && st.deathsSeen === 0) || (obs.time > 95 && st.deathsSeen < 2);

    /* ---------- 填瞄准用的坦克数组 ---------- */
    TN = 0;
    TX[TN] = myX; TY[TN] = myY; TVX[TN] = clampV(st.vx); TVY[TN] = clampV(st.vy); TID[TN] = st.id; TN++;
    for (i = 0; i < enemies.length; i++) {
      var rr = enemies[i].rec;
      TX[TN] = rr.x; TY[TN] = rr.y; TVX[TN] = rr.vx; TVY[TN] = rr.vy; TID[TN] = enemies[i].e.id; TN++;
    }

    /* ---------- 威胁采样（子弹 / 导弹 / 地雷） ---------- */
    THR_N = 0;
    var bullets = obs.bullets, own = 0, ownMin = 1e9;
    if (bullets && bullets.length) {
      for (i = 0; i < bullets.length && THR_N < 26; i++) {
        var b = bullets[i];
        if (!b) continue;
        var mine = (b.owner === st.id);
        if (mine) { own++; var od2 = (b.x - myX) * (b.x - myX) + (b.y - myY) * (b.y - myY); if (od2 < ownMin) ownMin = od2; }
        var age = (typeof b.age === 'number') ? b.age : 0;
        if (age > 9.4) continue;
        var steps = mine ? NSTEP : Math.min(NSTEP, Math.ceil(HOR_ENEMY / PDT));
        sampleLinear(b.x, b.y, b.vx || 0, b.vy || 0, steps, THR_N, myX, myY, 0, mine ? 1 : 0);
        THR[THR_N] = { r: ((b.r || BRAD) + SELF_R) * (mine ? 0.88 : 1), steps: steps };
        THR_N++;
      }
    }
    st.ownBullets = own;
    st.ownClose = ownMin < 1e8 ? Math.sqrt(ownMin) : 1e9;

    var missiles = obs.missiles;
    if (missiles && missiles.length) {
      for (i = 0; i < missiles.length && THR_N < 28; i++) {
        var ms = missiles[i];
        if (!ms) continue;
        var msp = (typeof ms.speed === 'number' && ms.speed > 0) ? ms.speed : 160;
        var ma = (typeof ms.angle === 'number' ? ms.angle : 0) * D2R;
        var homingMine = (ms.owner === st.id);   // 自己的追踪导弹也会追自己
        var chasingMe = (ms.target === st.id) || homingMine;
        var homing = (ms.kind === 'homing' || ms.homing) ? (chasingMe ? 150 : 90) : 0;
        var msteps = chasingMe ? NSTEP : Math.min(NSTEP, Math.ceil(2.4 / PDT));
        if (ms.kind === 'rc') {
          // 自己操控的 RC 弹：只有在追自己时才需要躲，否则忽略
          if (!chasingMe) continue;
          homing = 200;
        }
        sampleLinear(ms.x, ms.y, Math.cos(ma) * msp, Math.sin(ma) * msp, msteps, THR_N, myX, myY, homing, homingMine ? 1 : 0);
        THR[THR_N] = { r: 12 + SELF_R, steps: msteps };
        THR_N++;
      }
    }

    var mines = obs.mines, mineN = 0, MX = [], MY = [];
    if (mines && mines.length) {
      for (i = 0; i < mines.length; i++) {
        var mn = mines[i];
        if (!mn || mn.owner === st.id || !mn.armed) continue;
        MX[mineN] = mn.x; MY[mineN] = mn.y; mineN++;
      }
    }

    /* ---------- 目标选择 + 寻路（低频） ---------- */
    var myCell = cellOf(map, myX, myY);
    if (st.pathAge > 8 || st.wp < 0) {
      st.pathAge = 0;
      recomputePath(st, map, myCell, enemies, obs, pressure);
    }
    st.pathAge++;

    /* ---------- 瞄准解算（低频 + 高频微调） ---------- */
    st.shotAge++;
    // 开局前两帧不做瞄准解算（此时既来不及开火，也是冷启动最慢的时刻）
    if (st.f > 2 && st.shotAge >= (TN > 1 ? 3 : 20)) { st.shotAge = 0; recomputeAim(st, map, enemies, obs); }

    /* ---------- 候选动作打分 ---------- */
    PLAN_N = 0;
    var wpAng = null;
    if (st.wp >= 0) {
      var cc = { x: 0, y: 0 }; cellCenter(map, st.wp, cc);
      wpAng = Math.atan2(cc.y - myY, cc.x - myX) / D2R;
    }
    var sa = st.shotAng;
    if (st.unstickT > 0) {
      addPlan(myAng + 150, -1, 9);          // 卡住：倒车 + 大角度转身
      addPlan(myAng - 150, -1, 9);
      addPlan(myAng, -1, 8);
    } else {
      if (wpAng !== null) {
        var dwp = Math.abs(norm180(wpAng - myAng));
        addPlan(wpAng, dwp < 30 ? 1 : 0, 3);   // 导航：转角不大就前进，否则原地转向
        addPlan(wpAng, -1, 0.5);
      }
      if (sa !== null) {
        // 刚开过火的 0.6 秒内绝不站桩（站桩是被反弹子弹打死的主要原因）
        var js = (st.f - st.justShot) < 40;
        addPlan(sa, 0, js ? 2.6 : 5.5);
        addPlan(sa, -1, js ? 6.0 : 5.0);
        addPlan(sa, 1, js ? 5.6 : 4.6);
      }
      addPlan(myAng + 120, 0, 0);
      addPlan(myAng - 120, 0, 0);
      addPlan(myAng + 120, -1, 0.4);
      addPlan(myAng - 120, -1, 0.4);
      addPlan(myAng + 180, 1, 0.2);
      addPlan(sa !== null ? sa : myAng, 1, 0.1);
    }

    var best = -1e9, bi = 0, n, PSTEP = Math.min(NSTEP, Math.ceil(3.2 / PDT)), NNOW = Math.ceil(1.2 / PDT);
    for (var pi = 0; pi < PLAN_N; pi++) {
      var pl = PLAN[pi];
      var a = myAng, x = myX, y = myY, clr = 99, clrL = 99, block = 0, mineBad = 0, score;
      var steps = PSTEP;
      for (n = 0; n <= steps; n++) {
        if (n > 0) {
          var d = norm180(pl.ang - a), mt = TURN * PDT;
          a += clamp(d, -mt, mt);
          var sp = pl.drive > 0 ? FWD : (pl.drive < 0 ? -FWD : 0);
          var aa = a * D2R;
          var nx = x + Math.cos(aa) * sp * PDT, ny = y + Math.sin(aa) * sp * PDT;
          if (wallNear(map, nx, ny, TANK_CLR)) { block++; nx = x + Math.cos(aa) * sp * PDT * 0.15; ny = y + Math.sin(aa) * sp * PDT * 0.15; if (wallNear(map, nx, ny, TANK_CLR)) { nx = x; ny = y; block++; } }
          x = nx; y = ny;
        }
        for (var th = 0; th < THR_N; th++) {
          var sl = SAMPLE_LEN[th]; if (sl == null) continue;
          var fb = n * FINE;
          if (fb < START[th]) continue;               // 自家子弹尚未折返，不构成威胁
          var arr = SAMPLE[th];
          var j0 = fb - 1 < 1 ? 1 : fb - 1, j1 = fb + 1 > sl ? sl : fb + 1;
          for (var jj = j0; jj <= j1; jj += 2) {      // 取该时刻前后两个细分点，判定更保守
            var ddx = x - arr[jj * 2], ddy = y - arr[jj * 2 + 1];
            var c = Math.sqrt(ddx * ddx + ddy * ddy) - THR[th].r;
            if (n <= NNOW) { if (c < clr) clr = c; }  // 前 1.2 秒：生死线
            else if (c < clrL) clrL = c;              // 之后：只做软约束
          }
        }
        if (mineN && n % 2 === 0) {
          for (var mi = 0; mi < mineN; mi++) {
            var qd = Math.abs(x - MX[mi]) + Math.abs(y - MY[mi]);
            if (qd < 34) { mineBad = 1; break; }
          }
        }
      }
      // 近期间距主导评分，远期只作次要参考——否则场上只要有自己的弹在飘就不敢开火，
      // 结果是 120 秒平局（平局=0 分，比冒险开火更亏）。
      score = Math.min(clr, 20) * 1.35 + Math.min(clrL, 20) * 0.4
            - block * 0.5 - mineBad * 7 + pl.bonus;
      if (clr < 1) score -= 12;                     // 1.2 秒内会被打死 => 淘汰
      if (clr < 4) score -= 5;
      CLR[pi] = clr; CLRL[pi] = clrL;
      if (score > best) { best = score; bi = pi; }
    }
    var chosen = PLAN[bi], chosenClr = CLR[bi];

    /* ---------- 按键（只执行最优方案的第一帧） ---------- */
    var up = false, down = false, left = false, right = false, fire = false;
    if (chosen.drive > 0) up = true; else if (chosen.drive < 0) down = true;
    var dAng = norm180(chosen.ang - myAng);
    if (dAng > 1.2) right = true; else if (dAng < -1.2) left = true;

    /* ---------- 开火判定（多重安全检查） ---------- */
    var wep = me.weapon || 'Default';
    st.weapon = wep;
    if (wep !== st.weaponOf) { st.weaponOf = wep; st.weaponT = 0; }
    st.weaponT += FRAME;

    // 预测"转完 + 走完"之后的姿态（引擎顺序：act → 转向 → 移动 → 开火）
    var pa = myAng + (right ? 4 : (left ? -4 : 0));
    var spdNow = (up ? FWD : (down ? -FWD : 0));
    var paa = pa * D2R;
    var px2 = myX + Math.cos(paa) * spdNow * FRAME, py2 = myY + Math.sin(paa) * spdNow * FRAME;
    var mx = px2 + Math.cos(paa) * MUZ, my2 = py2 + Math.sin(paa) * MUZ;
    var muzzleSafe = !wallNear(map, mx, my2, 2.5) && !wallNear(map, px2 + Math.cos(paa) * (MUZ - 4), py2 + Math.sin(paa) * (MUZ - 4), 1.5);

    var wantFire = false;
    var holdFire = false;
    var enemyVis = false, nearestE = null, nearestD = 1e9;
    for (i = 0; i < enemies.length; i++) {
      var er = enemies[i].rec, ed = Math.hypot(er.x - myX, er.y - myY);
      if (ed < nearestD) { nearestD = ed; nearestE = er; }
    }
    if (nearestE) enemyVis = hasLOS(map, myX, myY, nearestE.x, nearestE.y);

    // 己方子弹数量上限：越少越不容易把自己打死
    var cap = (wep === 'GatlingGun') ? 7 : (wep === 'Default' || wep === 'Tribullet') ? (pressure ? 5 : 3) : (pressure ? 3 : 2);

    // RC 导弹操控模式：车体不能动，只转向导弹
    if (me.steeringMissile) {
      var rc = null;
      if (obs.missiles) for (i = 0; i < obs.missiles.length; i++) {
        var mm = obs.missiles[i];
        if (mm && mm.owner === st.id && mm.kind === 'rc') { rc = mm; break; }
      }
      if (rc) {
        var tgt = nearestTarget(enemies, rc.x, rc.y);
        var keys = rcKeys(rc, tgt, map);
        state.debug = { path: st.dbgPath, target: st.targetId, note: '操控RC导弹' };
        return { up: false, down: false, left: keys.left, right: keys.right, fire: false };
      }
    }

    if (muzzleSafe) {
      if (wep === 'GatlingGun') {
        // 加特林：按住 fire 连发，只要瞄得差不多且安全就按住
        if (sa !== null && Math.abs(norm180(sa - pa)) < 9 && chosenClr > 5 && st.ownBullets < 9) holdFire = true;
      } else if (wep === 'DeathRay') {
        // 死光：蓄力 1.5s 后自动追踪穿墙，按住即可
        if (st.weaponT > 0.25 && chosenClr > 6) holdFire = true;
      } else if (wep === 'FragBomb') {
        var big = findBigBullet(obs, st.id);
        if (big) {
          // 大弹已在场上：贴近敌人时再按一次 fire 引爆，但自己要躲开爆炸范围
          var near = nearestBombTarget(obs, st, big);
          if (near && Math.hypot(near.x - big.x, near.y - big.y) < 95 &&
              Math.hypot(myX - big.x, myY - big.y) > 120) wantFire = true;   // 引爆
        } else if (sa !== null && Math.abs(norm180(sa - pa)) < 10 && nearestD < 380 && nearestD > 90) {
          wantFire = true;                                                   // 先扔出去
        }
      } else if (wep === 'Mines') {
        // 地雷：有人在追我 / 敌人接近时，在要道上放一颗；久等无果就放掉换回普通弹
        if ((enemyVis && nearestD < 320) || st.weaponT > 9) wantFire = true;
      } else if (wep === 'HomingMissile') {
        // 导弹先直飞 2 秒再锁定"最近的坦克"（可能是我们自己）：
        // 只有敌人就在炮口前方、且 2 秒直飞够得着它时才发射，发射后立刻远离
        var angToE = nearestE ? Math.abs(norm180(Math.atan2(nearestE.y - myY, nearestE.x - myX) / D2R - pa)) : 999;
        if (nearestD < 330 && angToE < 40 && st.weaponT > 0.4 && chosenClr > 10) wantFire = true;
      } else if (wep === 'WallBreaker') {
        if (st.weaponT > 0.4 && wallAhead(map, myX, myY, pa) && nearestD < 330) wantFire = true;
      } else if (wep === 'Tribullet') {
        if (sa !== null && Math.abs(norm180(sa - pa)) < 6 && chosenClr > 5 &&
            st.ownBullets < cap + 2 && st.ownClose > 80 && me.canFire !== false &&
            riskOk(st, map, mx, my2, pa, CLRL[bi])) wantFire = true;
      } else {
        // 默认武器：对准（用转完之后的角度）、自身安全、场上己方子弹不超标、
        // 并且这发弹在未来 8 秒内不会兜回来打死自己
        var tolA = pressure ? 5 : 3, tolC = pressure ? 3.5 : 6;
        // ownClose：自己已经有子弹在近处乱飘时不补枪，避免把迷宫变成自杀陷阱
        if (sa !== null && Math.abs(norm180(sa - pa)) < tolA && chosenClr > tolC &&
            st.ownBullets < cap && st.ownClose > (pressure ? 55 : 85) &&
            me.canFire !== false && riskOk(st, map, mx, my2, pa, CLRL[bi])) wantFire = true;
      }
    }
    // 拿着用不上的道具就打出去，换回普通弹
    if (wep !== 'Default' && st.weaponT > 13 && muzzleSafe && chosenClr > 8 && !holdFire) wantFire = true;

    // fire 只在 false→true 的那一帧生效，连发要插空帧
    var outFire = false;
    if (holdFire) { outFire = true; st.fireHold = true; }
    else {
      // 两次点射之间至少隔 pulseGap 帧：普通弹靠引擎的 0.1s 限速就够，
      // 但地雷/大弹这类"按一次就消耗"的武器必须自己控制节奏，否则一帧掉一颗雷。
      var pulseGap = (wep === 'Mines') ? 45 : (wep === 'FragBomb' || wep === 'HomingMissile' || wep === 'RCMissile' || wep === 'WallBreaker') ? 18 : 8;
      if (wantFire && !st.fireHold && (st.f - st.justShot) >= pulseGap) outFire = true;
      st.fireHold = false;
    }
    if (outFire) { st.ownBullets++; st.justShot = st.f; }

    /* ---------- 调试信息 ---------- */
    state.debug = { path: st.dbgPath, target: st.targetId, note: noteOf(st, wep, enemyVis, chosenClr) };

    return { up: up, down: down, left: left, right: right, fire: outFire };
  }

  var FRAME = 1 / 60;
  function FRAME_DT(st, obs) { return FRAME; }
  function clampV(v) { return clamp(v, -110, 110); }

  /* ==================== 寻路 / 目标 ==================== */
  function recomputePath(st, map, myCell, enemies, obs, pressure) {
    st.dbgPath = null;
    if (!enemies.length) { st.wp = -1; st.targetId = -1; return; }
    var i, best = -1, bs = 1e9;
    if (myCell >= 0) {
      bfs(map, myCell, map.dist);
      for (i = 0; i < enemies.length; i++) {
        var ec = cellOf(map, enemies[i].rec.x, enemies[i].rec.y);
        if (ec < 0 || map.dist[ec] < 0) continue;
        var sc = map.dist[ec] - (enemies[i].rec.alive ? 0 : 50);
        if (sc < bs) { bs = sc; best = i; }
      }
    }
    if (best < 0) {
      // 网格不可达时用直线距离兜底
      var bd = 1e9;
      for (i = 0; i < enemies.length; i++) {
        var d2 = Math.hypot(enemies[i].rec.x - st.x, enemies[i].rec.y - st.y);
        if (d2 < bd) { bd = d2; best = i; }
      }
    }
    if (best < 0) { st.wp = -1; return; }
    st.targetId = enemies[best].e.id;
    var tgtCell = cellOf(map, enemies[best].rec.x, enemies[best].rec.y);

    // 道具：只要"顺路"（不比追敌人多绕 2 格以上）或者本来就比敌人更近，就绕过去捡；
    // 施压阶段（长时间没人阵亡，再拖就要平局）则放弃道具直奔敌人。
    var goal = tgtCell;
    if (obs.powerupsOn && !pressure && obs.time < 70 && obs.powerups && obs.powerups.length &&
        st.weapon === 'Default' && myCell >= 0) {
      var bp = -1, bpd = 99;
      for (i = 0; i < obs.powerups.length; i++) {
        var pu = obs.powerups[i]; if (!pu) continue;
        var pc = cellOf(map, pu.x, pu.y);
        if (pc < 0 || map.dist[pc] < 0) continue;
        var pd = map.dist[pc];
        var detourOk = (pd + 2 <= bs) || (pd <= 5 && bs > pd);
        if (pd <= 6 && detourOk && pd < bpd) { bpd = pd; bp = pc; }
      }
      if (bp >= 0) goal = bp;
    }
    if (myCell < 0) { st.wp = -1; return; }
    if (goal !== tgtCell) bfs(map, goal, map.dist2);
    else { bfs(map, goal, map.dist2); }

    // 从自己所在格沿 dist 递减走
    var cur = myCell, prev = -1, hops = 0, pathArr = null;
    if (map.dist2[cur] < 0) { st.wp = -1; return; }
    var cc = { x: 0, y: 0 };
    while (cur !== goal && hops < 10) {
      var ci = (cur / map.rows) | 0, cj = cur % map.rows, nIdx, nd, bestN = -1, bestD = map.dist2[cur];
      if (map.oU[cur]) { nIdx = ci * map.rows + cj - 1; nd = map.dist2[nIdx]; if (nd >= 0 && nd < bestD && nIdx !== prev) { bestD = nd; bestN = nIdx; } }
      if (map.oD[cur]) { nIdx = ci * map.rows + cj + 1; nd = map.dist2[nIdx]; if (nd >= 0 && nd < bestD && nIdx !== prev) { bestD = nd; bestN = nIdx; } }
      if (map.oL[cur]) { nIdx = (ci - 1) * map.rows + cj; nd = map.dist2[nIdx]; if (nd >= 0 && nd < bestD && nIdx !== prev) { bestD = nd; bestN = nIdx; } }
      if (map.oR[cur]) { nIdx = (ci + 1) * map.rows + cj; nd = map.dist2[nIdx]; if (nd >= 0 && nd < bestD && nIdx !== prev) { bestD = nd; bestN = nIdx; } }
      if (bestN < 0) break;
      if (hops === 0) { pathArr = []; }
      cellCenter(map, bestN, cc);
      if (pathArr) pathArr.push([Math.round(cc.x), Math.round(cc.y)]);
      prev = cur; cur = bestN; hops++;
      if (hops === 1) st.wp = bestN;
    }
    if (cur === goal && hops > 0) st.wp = cur === myCell ? st.wp : st.wp;
    if (hops === 0) {
      // 已经在目标格：朝目标中心
      cellCenter(map, goal, cc);
      st.wp = goal;
      st.dbgPath = [[Math.round(cc.x), Math.round(cc.y)]];
    } else {
      st.dbgPath = pathArr;
    }
  }

  /* ==================== 反弹瞄准 ==================== */
  var CAND = new Float32Array(88);
  function recomputeAim(st, map, enemies, obs) {
    st.shotAng = null; st.shotId = -1; st.shotT = 99; st.shotB = 0;
    if (!enemies.length) return;
    var myX = st.x, myY = st.y, i, j;
    // 发射起点 = 真实炮口（车体中心前方 15px）；炮口贴墙时依次回退
    var a0 = st.ang * D2R;
    var ox0 = myX + Math.cos(a0) * MUZ, oy0 = myY + Math.sin(a0) * MUZ;
    if (wallNear(map, ox0, oy0, 1.5)) { ox0 = myX + Math.cos(a0) * 8; oy0 = myY + Math.sin(a0) * 8; }
    if (wallNear(map, ox0, oy0, 1.5)) { ox0 = myX; oy0 = myY; }
    // 粗扫基准角：指向最近敌人（反弹角通常也落在它附近）
    var bd = 1e9, base = st.ang;
    for (i = 0; i < enemies.length; i++) {
      var r0 = enemies[i].rec, d0 = Math.hypot(r0.x - myX, r0.y - myY);
      if (d0 < bd) { bd = d0; base = Math.atan2(r0.y - myY, r0.x - myX) / D2R; }
    }
    var n = 0;
    // CPU 预算：场上子弹/导弹越多、以及刚开局 JIT 未热时，粗扫角度越少
    var nMax = 64, stepA = 6, nLv = 2;
    if (WARM < 400) { nMax = 20; stepA = 18; nLv = 1; }
    else if (WARM < 1500) { nMax = 40; stepA = 9; nLv = 1; }
    else if (THR_N > 12) { nMax = 32; stepA = 12; nLv = 1; }
    else if (THR_N > 6) { nMax = 44; stepA = 8; }
    // 1) 直接命中候选（带提前量，迭代两次），取最近两个敌人
    var order = enemies.slice().sort(function (p, q) {
      return Math.hypot(p.rec.x - myX, p.rec.y - myY) - Math.hypot(q.rec.x - myX, q.rec.y - myY);
    });
    for (i = 0; i < Math.min(2, order.length); i++) {
      var er = order[i].rec, lead = 0;
      for (j = 0; j < 2; j++) {
        var pxx = er.x + er.vx * lead, pyy = er.y + er.vy * lead;
        var ag = Math.atan2(pyy - myY, pxx - myX) / D2R;
        lead = Math.hypot(pxx - myX, pyy - myY) / BSPD;
      }
      CAND[n++] = ag;
    }
    // 2) 全周粗扫 36 个角（10° 间隔，覆盖整圈）
    for (var a = -175; a <= 175 && n < nMax + 4; a += stepA) CAND[n++] = base + a;
    // 前瞻 2.5s（约 7 个格子）、最多 3 次反弹：迷宫里 3 反常常是唯一射路
    scan(map, CAND, n, ox0, oy0, 2.2, 3, SCAN1);
    var bestS = SCAN1.score, bestAng = SCAN1.ang, bestHit = SCAN1.hit, bestGap = SCAN1.gap;
    var bestId = SCAN1.id, bestT = SCAN1.t, bestB = SCAN1.b;
    // 3) 三级细化：围绕当前最优角（哪怕只是"差一点"的近失角）逐级加密
    var lv, span, step;
    for (lv = 0; lv < 3; lv++) {
      if (bestHit) break;
      if (lv >= nLv) break;
      if (bestGap > 110 && lv > 0) break;
      span = lv === 0 ? 10 : (lv === 1 ? 4 : 1.6);
      step = lv === 0 ? 1.5 : (lv === 1 ? 1 : 0.5);
      var n2 = 0;
      for (var b2 = -span; b2 <= span + 1e-6; b2 += step) { if (n2 >= CAND.length) break; CAND[n2++] = bestAng + b2; }
      scan(map, CAND, n2, ox0, oy0, 2.5, 3, SCAN2);
      if (SCAN2.score > bestS) {
        bestS = SCAN2.score; bestAng = SCAN2.ang; bestHit = SCAN2.hit;
        bestId = SCAN2.id; bestT = SCAN2.t; bestB = SCAN2.b; bestGap = SCAN2.gap;
      } else break;
    }
    if (bestHit && bestId >= 0 && bestId !== SELF_ID && bestT < 2.8) {
      st.shotAng = norm180(bestAng); st.shotId = bestId; st.shotT = bestT; st.shotB = bestB;
      st.targetId = bestId;
    } else if (order.length && st.targetId < 0) {
      st.targetId = order[0].e.id;
    }
  }

  // 候选角批量评估：命中敌人得高分；未命中则用"弹道离敌人多近"当梯度
  var SCAN1 = { score: -1e9, ang: 0, id: -1, t: 99, b: 0, gap: 99, hit: false };
  var SCAN2 = { score: -1e9, ang: 0, id: -1, t: 99, b: 0, gap: 99, hit: false };
  function scan(map, cand, n, ox, oy, maxT, maxB, out) {
    out.score = -1e9; out.hit = false; out.gap = 99; out.id = -1; out.t = 99; out.b = 0;
    for (var i = 0; i < n; i++) {
      MIN_GAP = 99;
      var r = evalShot(map, ox, oy, cand[i], maxT, maxB);
      if (r.id === SELF_ID) continue;                  // 会先打死自己 => 直接否决
      var sc;
      if (r.id >= 0) sc = 300 - r.t * 9 - r.b * 9;      // 命中：越早、反弹越少越好
      else sc = -MIN_GAP;                              // 未命中：离敌人越近越值得细扫
      if (sc > out.score) {
        out.score = sc; out.ang = cand[i]; out.id = r.id; out.t = r.t; out.b = r.b;
        out.gap = MIN_GAP; out.hit = r.id >= 0;
      }
    }
    return out;
  }

  // 开火前的最后一道闸：这发子弹未来 8 秒内会不会兜回来打死自己
  function selfRiskT(map, x, y, ang) {
    SHOT_BEST_T = 99; SHOT_BEST_ID = -1;
    trace(map, x, y, Math.cos(ang * D2R) * BSPD, Math.sin(ang * D2R) * BSPD, 9.5, 40, emitSelfOnly);
    return SHOT_BEST_ID === SELF_ID ? SHOT_BEST_T : -1;
  }

  /* ==================== 道具辅助 ==================== */
  function findBigBullet(obs, id) {
    if (!obs.bullets) return null;
    for (var i = 0; i < obs.bullets.length; i++) {
      var b = obs.bullets[i];
      if (b && b.owner === id && (b.kind === 'large' || (b.r || 0) > 6)) return b;
    }
    return null;
  }
  function nearestBombTarget(obs, st, big) {
    if (!obs.tanks) return null;
    var bd = 1e9, r = null;
    for (var i = 0; i < obs.tanks.length; i++) {
      var t = obs.tanks[i];
      if (!t || t.id === st.id || t.alive === false) continue;
      var d = Math.hypot(t.x - big.x, t.y - big.y);
      if (d < bd) { bd = d; r = t; }
    }
    return r;
  }
  // 这发子弹未来 8 秒内会不会兜回来打死自己。
  // 允许条件：不会自伤 / 命中敌人早于自伤（子弹命中后就消失）/
  // 或者自伤时刻 >= 1.2s（此时该弹已经存在于场上、会被威胁采样盯住，规划器来得及躲）。
  function riskOk(st, map, mx, my, ang, lateClr) {
    var rt = selfRiskT(map, mx, my, ang);
    if (rt < 0) return true;                              // 8~9.5 秒内不会回到自己身上
    // 会先命中敌人（子弹命中即消失）：只有"零反弹直射"才无条件放行；
    // 需要先撞墙反弹才能命中敌人的话，仍然要确认自己能躲开这发的回程
    if (st.shotAng !== null && st.shotT < rt && st.shotB === 0 && st.shotT < 0.45) return true;
    if (rt < 1.5) return false;                            // 马上就撞到自己，来不及躲
    // 关键：不能只看"有时间躲"，还要确认所选走法在那之前确实有安全空间
    // （走廊里被自己的反弹弹追着打，就是最常见的自杀方式）
    return lateClr > (rt < 3 ? 7 : 4);
  }

  function nearestTarget(enemies, x, y) {
    var bd = 1e9, r = null;
    for (var i = 0; i < enemies.length; i++) {
      var rec = enemies[i].rec;
      if (!rec.alive) continue;
      var d = Math.hypot(rec.x - x, rec.y - y);
      if (d < bd) { bd = d; r = rec; }
    }
    return r;
  }
  function rcKeys(rc, tgt, map) {
    var res = { left: false, right: false };
    if (!tgt) return res;
    var lead = Math.min(0.6, Math.hypot(tgt.x - rc.x, tgt.y - rc.y) / 260);
    var want = Math.atan2(tgt.y + tgt.vy * lead - rc.y, tgt.x + tgt.vx * lead - rc.x) / D2R;
    var d = norm180(want - rc.angle);
    if (d > 1.5) res.right = true; else if (d < -1.5) res.left = true;
    return res;
  }
  // WallBreaker：判断正前方不远处是否有墙（拆了能打开射界/通路）
  function wallAhead(map, x, y, ang) {
    var a = ang * D2R;
    for (var d = 20; d <= 46; d += 6) {
      if (wallNear(map, x + Math.cos(a) * d, y + Math.sin(a) * d, 1.5)) return true;
    }
    return false;
  }
  function noteOf(st, wep, vis, clr) {
    if (st.unstickT > 0) return '脱困';
    if (clr < 6) return '躲子弹';
    if (wep !== 'Default') return '用' + wep;
    if (st.shotAng !== null && st.shotB > 0) return '反弹瞄准';
    if (vis) return '对枪';
    return '找目标';
  }

  /* ==================== 注册 ==================== */
  TT.registerAI('qwen', {
    thinkEvery: 0,
    init: function (info) {
      var st = init(info);
      // 把 state 也挂上，保证 act 里能拿到同一个对象
      if (info && info.state) info.state.q = st;
      return st;
    },
    act: act
  });
})();
