/*
 * claude.js — 迷宫坦克 AI（注册名 'claude'）
 *
 * 整体策略：
 *  1. 地图预处理：把墙矩形按迷宫格子（cols×rows，经典 9×9 / 宽屏 9×5）分桶，射线检测只查射线经过的格子（DDA 网格行走），
 *     这样一条带 3 次反弹的射线只需检测几十个矩形，每帧可以枚举近百个发射角。
 *  2. 躲避（最高优先级）：把场上每颗子弹 / 导弹按墙面反弹模拟 1.2 秒，
 *     对 17 种候选操作（前进/后退/停 × 左/右/不转，以及"先转一会儿再直行"）模拟自己车身轨迹，
 *     找出最先被击中的时间和最小间距。期望操作安全就执行，否则换成最安全的操作。
 *     自己的子弹同样计入；地雷、炸弹视线、敌人炮口指向线作为软代价。
 *  3. 瞄准：转向一帧固定 4°，所以只枚举"当前角度 + 4°·k"这些真正能到达的角度，
 *     对每个角度做 0–3 次反弹的射线追踪，命中（按敌人当前速度预测位置）且不会先打中自己的角度里
 *     选"转向时间 + 飞行时间"最短的。转到 k=0 时才开火。
 *  4. 安全开火：炮塔 / 炮口不能在墙里；子弹回到自己身边的时间必须明显晚于命中敌人的时间；
 *     限制同时在场的自己子弹数量和开火间隔。
 *  5. 寻路：格子图 BFS 求距离场，沿路径挑选"粗射线可直达"的最远路点；转角大时原地转向。
 *  6. 道具：只捡有把握用好的道具；不想要的道具也有对应打法（尽快打出去换回普通子弹）。
 *     RC 导弹按 BFS 路径操控（避开自己所在格）；破片弹在敌人可见且自己不可见时引爆。
 *  7. 卡住检测：想走却长时间不动，就后退并转向。
 *  8. 对手全灭后不再开火，只躲子弹。
 *
 * 死光（穿墙）：
 *  - 敌人拿着死光时，按引擎规则模拟它当前朝向的光束（锁定最近敌人、每 50px 最多转 6°、穿墙），
 *    把会被扫到的位置、以及当"最近的敌人"记为软代价；墙后不再算安全。目标选择也优先打死光持有者。
 *  - 自己的死光本来就不查视线，直接朝最近的敌人（直线距离）转过去发射。
 *
 * 第二轮正式赛之后的改动：
 *  - 预算改为纯计数（每帧射线 ≤ CAST_BUDGET），去掉 Date.now()：同一种子结果可复现。
 *    5 人混战实测每帧射线从未超过 4000 次，正常情况下不会触发截断，决策与原来一致。
 *  - 残局两项尝试（≥3 颗自己子弹就只打高把握弹；加重并延长敌人炮线代价）在 5 人混战各 100 局里
 *    都降低了胜场（63 → 59 / 55），所以不采用，保持原策略；三处后加改动评估后全部保留（见对应注释）。
 *
 * 第一轮诊断之后的改动：
 *  - 注册名改回 'claude'。
 *  - 耗时：最坏一帧的实际计算量只有约 0.2ms，11ms 尖峰来自 GC / JIT 停顿。因此减少每帧分配
 *    （距离场缓存、子弹轨迹数组复用、威胁最多 40 个），并加射线次数 + 墙钟预算（2.5ms），
 *    超出就停止枚举瞄准角度 / 候选操作，用已有的最好结果；瞄准按 |k| 从小到大枚举。
 *    （第二轮起墙钟预算已去掉，只保留射线计数。）
 *    init 里用合成小地图预热（JIT 编译挪出 act），首帧耗时约减半。
 *  - 自杀：自杀多是 3–7 秒前打出的老子弹。自己子弹 ≥5 颗时只打 0.8 秒内、最多 1 次反弹的弹
 *    （1000 局对比：胜率不变，自杀 9 → 5 次）；
 *    开火前按"转向、移动之后"的位姿再查一次炮口是否进墙（引擎先转、再走、最后开火）。
 *  - 点射例外：敌人就在炮口前（直射、0.6 秒内命中）时不受自己子弹数量 / 间隔限制，
 *    0.35 秒内的直射放宽自伤检查。原来场上已有 5–8 颗自己子弹时会对着眼前的敌人不开火。
 */
(function () {
  'use strict';

  const DEG = Math.PI / 180;
  const C_HW = 11.95, C_HH = 9.68, C_CX = -0.45, C_CY = -0.16;   // 车身碰撞盒（相对车体中心）
  const MUZZLE = { Default: 18.3, Tribullet: 18.3, GatlingGun: 16.8, FragBomb: 18.9, HomingMissile: 19.2, RCMissile: 22.7, DeathRay: 18.6, WallBreaker: 18.3, Mines: 0 };
  const SIM_DT = 1 / 30, SIM_STEPS = 36;                        // 躲避模拟：1.2 秒，步长 2 帧
  const E = 12;                                                 // 墙矩形分桶时的外扩量（≥ 最大射线半径）
  const LINE_W = 1.5;                                            // 敌人炮线软代价权重
  const MAX_OWN = 8, FIRE_GAP = 0.2;                             // 场上自己子弹上限、开火间隔
  const CROWD = 5;                                               // 自己子弹达到此数后只打高把握弹
  const HARD = 2.5;                                              // 预测间距小于此值视为必中

  const norm = a => ((a % 360) + 360) % 360;
  const adiff = (a, b) => { let d = norm(b - a); return d > 180 ? d - 360 : d; };   // >0：需要顺时针（right）
  // 格子坐标钳制到 0..n-1（n = cols 或 rows）
  const clampN = (v, n) => (v < 0 ? 0 : v > n - 1 ? n - 1 : v);

  // 道具价值：只主动去捡这些
  // 实测（强制持有该武器对普通子弹对手）：死光、RC 导弹大幅提升胜率；破片弹、追踪导弹小幅提升；
  // 加特林、三连发、地雷反而降低胜率（自己的子弹太多），所以不去捡
  const WANT = { GatlingGun: 0, Tribullet: 0, DeathRay: 1, RCMissile: 1, FragBomb: 1, WallBreaker: 0, HomingMissile: 1, Mines: 0 };

  // ───────────────────────── 地图 ─────────────────────────
  function getMap(obs, st) {
    const walls = obs.walls || [];
    // 地图尺寸：经典 9×9，宽屏 9×5；缓存键包含尺寸，换尺寸或换迷宫时重建
    const cols = obs.cols || 9, rows = obs.rows || 9, N = cols * rows;
    const key = cols + 'x' + rows + ':' + walls.length;
    if (st.map && st.map.key === key) return st.map;
    const C = obs.cell || 72, ox = obs.origin.x, oy = obs.origin.y;
    const cells = [];
    for (let k = 0; k < N; k++) cells.push([]);
    for (const w of walls) {
      const i0 = clampN(Math.floor((w.x0 - E - ox) / C), cols), i1 = clampN(Math.floor((w.x1 + E - ox) / C), cols);
      const j0 = clampN(Math.floor((w.y0 - E - oy) / C), rows), j1 = clampN(Math.floor((w.y1 + E - oy) / C), rows);
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) cells[i * rows + j].push(w);
    }
    // 连通性：open[c*4+d]，d: 0 右 1 左 2 下 3 上
    const g = obs.maze || [];
    const has = (x, y, ch) => !!(g[x] && typeof g[x][y] === 'string' && g[x][y].indexOf(ch) >= 0);
    const open = new Uint8Array(N * 4);
    for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
      const c = i * rows + j;
      open[c * 4 + 0] = i < cols - 1 && !has(i + 1, j, 'D') ? 1 : 0;
      open[c * 4 + 1] = i > 0 && !has(i, j, 'D') ? 1 : 0;
      open[c * 4 + 2] = j < rows - 1 && !has(i, j + 1, 'R') ? 1 : 0;
      open[c * 4 + 3] = j > 0 && !has(i, j, 'R') ? 1 : 0;
    }
    // 格子编号 c = i*rows + j；DI：右、左、下、上 四个邻居的编号差
    st.map = { key, C, ox, oy, cols, rows, N, cells, open, walls, dcache: [], DI: [rows, -rows, 1, -1] };
    return st.map;
  }
  const cellOf = (M, x, y) => clampN(Math.floor((x - M.ox) / M.C), M.cols) * M.rows + clampN(Math.floor((y - M.oy) / M.C), M.rows);
  const cx = (M, c) => M.ox + M.C * (((c / M.rows) | 0) + 0.5);
  const cy = (M, c) => M.oy + M.C * ((c % M.rows) + 0.5);

  // BFS 距离场（从 src 出发），blocked 中的格子不可通过
  function bfs(M, src, blocked) {
    const d = new Int16Array(M.N).fill(-1), q = new Int16Array(M.N);
    let h = 0, t = 0;
    d[src] = 0; q[t++] = src;
    while (h < t) {
      const u = q[h++];
      for (let k = 0; k < 4; k++) {
        if (!M.open[u * 4 + k]) continue;
        const v = u + M.DI[k];
        if (d[v] >= 0 || (blocked && blocked[v])) continue;
        d[v] = d[u] + 1; q[t++] = v;
      }
    }
    return d;
  }
  // 无阻挡的距离场只与地图有关：按起点缓存，避免每帧分配
  function bfsC(M, src) { return M.dcache[src] || (M.dcache[src] = bfs(M, src, null)); }

  // ───────────────────────── 射线 ─────────────────────────
  // 射线 (x,y)+(dx,dy)·t 与外扩 r 的墙矩形求第一个交点（t ≤ maxT），起点在矩形内的忽略。
  const HIT = { t: 0, nx: 0, ny: 0, corner: false };
  // 预算：只按每帧射线次数计数（确定性：同一种子结果可复现，不读墙钟）。
  // 正常最坏约 1000–2000 次（约 0.2–0.4ms）；超出就停止枚举瞄准角度 / 候选操作
  let NCAST = 0;
  const CAST_BUDGET = 6000;
  const overBudget = () => NCAST > CAST_BUDGET;
  function cast(M, x, y, dx, dy, r, maxT) {
    NCAST++;
    const C = M.C;
    const cols = M.cols, rows = M.rows;
    let i = clampN(Math.floor((x - M.ox) / C), cols), j = clampN(Math.floor((y - M.oy) / C), rows);
    const adx = Math.abs(dx) > 1e-9, ady = Math.abs(dy) > 1e-9;
    let tx = adx ? (M.ox + (i + (dx > 0 ? 1 : 0)) * C - x) / dx : Infinity;
    let ty = ady ? (M.oy + (j + (dy > 0 ? 1 : 0)) * C - y) / dy : Infinity;
    if (tx < 0) tx = 0; if (ty < 0) ty = 0;
    const ddx = adx ? C / Math.abs(dx) : Infinity, ddy = ady ? C / Math.abs(dy) : Infinity;
    for (let it = 0; it < 40; it++) {
      const tOut = Math.min(tx, ty, maxT);
      const list = M.cells[i * rows + j];
      let bt = Infinity, bnx = 0, bny = 0, bw = null;
      for (let k = 0; k < list.length; k++) {
        const w = list[k];
        let t0 = -Infinity, t1 = Infinity, nx = 0, ny = 0;
        const x0 = w.x0 - r, x1 = w.x1 + r, y0 = w.y0 - r, y1 = w.y1 + r;
        if (!adx) { if (x < x0 || x > x1) continue; }
        else {
          let a = (x0 - x) / dx, b = (x1 - x) / dx, n = -1;
          if (a > b) { const s = a; a = b; b = s; n = 1; }
          t0 = a; nx = n; t1 = b;
        }
        if (!ady) { if (y < y0 || y > y1) continue; }
        else {
          let a = (y0 - y) / dy, b = (y1 - y) / dy, n = -1;
          if (a > b) { const s = a; a = b; b = s; n = 1; }
          if (a > t0) { t0 = a; nx = 0; ny = n; }
          if (b < t1) t1 = b;
        }
        if (t0 > t1 || t0 <= 1e-6 || t0 > tOut + 1e-6 || t0 >= bt) continue;
        // 圆角：命中点落在角区时，改为与角上半径 r 的圆求交（游戏按最近点推出，法线是斜的）
        const hx = x + dx * t0, hy = y + dy * t0;
        const qx = hx < w.x0 ? w.x0 : hx > w.x1 ? w.x1 : hx, qy = hy < w.y0 ? w.y0 : hy > w.y1 ? w.y1 : hy;
        let corner = false;
        if (qx !== hx && qy !== hy && r > 0) {
          const ox = x - qx, oy = y - qy, bq = ox * dx + oy * dy, cq = ox * ox + oy * oy - r * r, disc = bq * bq - cq;
          if (disc < 0 || cq < 0) continue;
          const tc = -bq - Math.sqrt(disc);
          if (tc <= 1e-6 || tc > tOut + 1e-6 || tc >= bt) continue;
          t0 = tc; nx = (x + dx * tc - qx) / r; ny = (y + dy * tc - qy) / r; corner = true;
        }
        bt = t0; bnx = nx; bny = ny; bw = w; HIT.corner = corner;
      }
      if (bw) {
        HIT.t = bt; HIT.nx = bnx; HIT.ny = bny;
        return true;
      }
      if (tOut >= maxT) return false;
      if (tx < ty) { i += dx > 0 ? 1 : -1; tx += ddx; } else { j += dy > 0 ? 1 : -1; ty += ddy; }
      if (i < 0 || i >= cols || j < 0 || j >= rows) return false;
    }
    return false;
  }
  // 两点之间是否通畅（粗细 r）
  function clearLine(M, x0, y0, x1, y1, r) {
    const L = Math.hypot(x1 - x0, y1 - y0);
    if (L < 1e-6) return true;
    return !cast(M, x0, y0, (x1 - x0) / L, (y1 - y0) / L, r, L);
  }
  // 圆是否与任意墙重叠
  function circleInWall(M, x, y, r) {
    const list = M.cells[cellOf(M, x, y)];
    for (let k = 0; k < list.length; k++) {
      const w = list[k];
      const qx = x < w.x0 ? w.x0 : x > w.x1 ? w.x1 : x, qy = y < w.y0 ? w.y0 : y > w.y1 ? w.y1 : y;
      if ((x - qx) * (x - qx) + (y - qy) * (y - qy) < r * r) return true;
    }
    return false;
  }
  // 射线与有向盒（车身）求交，盒外扩 pad；返回 t 或 -1
  function rayTank(px, py, dx, dy, tx, ty, ang, pad, maxT) {
    const c = Math.cos(ang * DEG), s = Math.sin(ang * DEG);
    const bx = tx + C_CX * c - C_CY * s, by = ty + C_CX * s + C_CY * c;
    const rx = px - bx, ry = py - by;
    const lx = rx * c + ry * s, ly = -rx * s + ry * c, ldx = dx * c + dy * s, ldy = -dx * s + dy * c;
    const hw = C_HW + pad, hh = C_HH + pad;
    let t0 = 0, t1 = maxT;
    if (Math.abs(ldx) < 1e-9) { if (lx < -hw || lx > hw) return -1; }
    else { let a = (-hw - lx) / ldx, b = (hw - lx) / ldx; if (a > b) { const q = a; a = b; b = q; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
    if (Math.abs(ldy) < 1e-9) { if (ly < -hh || ly > hh) return -1; }
    else { let a = (-hh - ly) / ldy, b = (hh - ly) / ldy; if (a > b) { const q = a; a = b; b = q; } if (a > t0) t0 = a; if (b < t1) t1 = b; }
    return t0 <= t1 ? t0 : -1;
  }
  // 点到车身盒的距离（盒外为正）
  function distToTank(px, py, tx, ty, c, s) {
    const bx = tx + C_CX * c - C_CY * s, by = ty + C_CX * s + C_CY * c;
    const rx = px - bx, ry = py - by;
    const lx = Math.abs(rx * c + ry * s) - C_HW, ly = Math.abs(-rx * s + ry * c) - C_HH;
    if (lx <= 0 && ly <= 0) return Math.max(lx, ly);
    const qx = lx > 0 ? lx : 0, qy = ly > 0 ? ly : 0;
    return Math.sqrt(qx * qx + qy * qy);
  }

  // ───────────────────────── 射击追踪 ─────────────────────────
  // 从 (x,y) 以角度 ang 发射半径 r、速度 sp 的弹，追踪 maxTime 秒、最多 maxB 次反弹。
  // 返回 { hitId, tHit, selfT, bounces, corner, minD(到目标最近距离) }
  const SHOT = { hitId: 0, tHit: Infinity, selfT: Infinity, bounces: 0, corner: false, minD: Infinity, mx: 0, my: 0 };
  function traceShot(M, x, y, ang, r, sp, maxTime, maxB, me, foes, selfPad) {
    let dx = Math.cos(ang * DEG), dy = Math.sin(ang * DEG), t = 0, b = 0;
    SHOT.hitId = 0; SHOT.tHit = Infinity; SHOT.selfT = Infinity; SHOT.bounces = 0; SHOT.corner = false; SHOT.minD = Infinity;
    let px = x, py = y;
    for (let seg = 0; seg <= maxB + 2; seg++) {
      const L = (maxTime - t) * sp;
      if (L <= 0) break;
      const hit = cast(M, px, py, dx, dy, r, L);
      const segL = hit ? HIT.t : L;
      // 敌人（按速度预测）：相对运动下的最近点
      if (!SHOT.hitId && seg <= maxB) {
        for (let f = 0; f < foes.length; f++) {
          const e = foes[f];
          const tc = Math.min(t, 0.7);
          const qx = e.x + e.vx * tc, qy = e.y + e.vy * tc;
          const ux = t < 0.7 ? e.vx / sp : 0, uy = t < 0.7 ? e.vy / sp : 0;
          const rx = px - qx, ry = py - qy, wx = dx - ux, wy = dy - uy;
          const ww = wx * wx + wy * wy;
          let s = ww > 1e-9 ? -(rx * wx + ry * wy) / ww : 0;
          if (s < 0) s = 0; else if (s > segL) s = segL;
          const ex = rx + wx * s, ey = ry + wy * s, d = Math.sqrt(ex * ex + ey * ey);
          if (d < SHOT.minD) { SHOT.minD = d; SHOT.mx = px + dx * s; SHOT.my = py + dy * s; }
          if (d <= e.hitR) {
            const th = t + s / sp;
            if (th < SHOT.tHit) { SHOT.tHit = th; SHOT.hitId = e.id; SHOT.bounces = seg; }
          }
        }
      }
      // 自己（静止）
      if (SHOT.selfT === Infinity && me) {
        const ts = rayTank(px, py, dx, dy, me.x, me.y, me.angle, r + selfPad, segL);
        if (ts >= 0) SHOT.selfT = t + ts / sp;
      }
      if (!hit) break;
      if (HIT.corner && !SHOT.hitId) SHOT.corner = true;
      px += dx * segL; py += dy * segL; t += segL / sp;
      const d = dx * HIT.nx + dy * HIT.ny;
      dx -= 2 * d * HIT.nx; dy -= 2 * d * HIT.ny;
      if (SHOT.hitId && SHOT.selfT !== Infinity) break;
    }
    return SHOT;
  }

  // ───────────────────────── 威胁预测 ─────────────────────────
  // 把子弹 / 导弹沿反弹轨迹采样成 SIM_STEPS 个位置
  function samplePath(M, x, y, vx, vy, r, out) {
    let sp = Math.hypot(vx, vy);
    if (sp < 1) sp = 1;
    let dx = vx / sp, dy = vy / sp;
    const step = sp * SIM_DT;
    for (let k = 0; k < SIM_STEPS; k++) {
      let rem = step;
      for (let b = 0; b < 4 && rem > 1e-6; b++) {
        if (cast(M, x, y, dx, dy, r, rem)) {
          x += dx * HIT.t; y += dy * HIT.t; rem -= HIT.t;
          const d = dx * HIT.nx + dy * HIT.ny;
          dx -= 2 * d * HIT.nx; dy -= 2 * d * HIT.ny;
        } else { x += dx * rem; y += dy * rem; rem = 0; }
      }
      out[k * 2] = x; out[k * 2 + 1] = y;
    }
    return out;
  }

  const PATHS = [];
  const MAX_THREATS = 40;
  function pathBuf(i) { return PATHS[i] || (PATHS[i] = new Float64Array(SIM_STEPS * 2)); }
  function buildThreats(M, obs, me, st) {
    let th = [];
    const reach = 210 * SIM_STEPS * SIM_DT + 40;
    for (const b of obs.bullets || []) {
      const sp = Math.hypot(b.vx, b.vy);
      if (Math.hypot(b.x - me.x, b.y - me.y) > sp * SIM_STEPS * SIM_DT + 40) continue;
      th.push({ r: b.r || 3.5, b, d: Math.hypot(b.x - me.x, b.y - me.y), pts: null, x: b.x, y: b.y });
    }
    for (const m of obs.missiles || []) {
      if (Math.hypot(m.x - me.x, m.y - me.y) > reach) continue;
      if (m.kind === 'rc' && m.owner === me.id) continue;   // 自己的 RC 导弹由操控逻辑负责
      const vx = Math.cos(m.angle * DEG) * m.speed, vy = Math.sin(m.angle * DEG) * m.speed;
      th.push({ r: 5.5, b: { x: m.x, y: m.y, vx, vy, r: 4 }, d: Math.hypot(m.x - me.x, m.y - me.y) - 30, pts: null, x: m.x, y: m.y, missile: true });
    }
    // 极端情况（满屏子弹）只模拟最近的 MAX_THREATS 个
    if (th.length > MAX_THREATS) { th.sort((p, q) => p.d - q.d); th.length = MAX_THREATS; }
    for (let i = 0; i < th.length; i++) {
      const T = th[i], b = T.b;
      T.pts = samplePath(M, b.x, b.y, b.vx, b.vy, T.missile ? 4 : T.r, pathBuf(i));
    }
    return th;
  }

  // ───────────────────────── 操作模拟 ─────────────────────────
  // 动作：move ∈ {1,0,-1}，turn ∈ {-1,0,1}，turnSteps：转向持续步数（之后直行）
  const ACTIONS = [];
  for (const mv of [1, 0, -1]) for (const tr of [0, -1, 1]) ACTIONS.push({ mv, tr, ts: 99 });
  for (const mv of [1, -1]) for (const tr of [-1, 1]) for (const ts of [3, 7]) ACTIONS.push({ mv, tr, ts });

  // 模拟一个动作；返回 { hit: 第一次被击中的步数（99 = 安全）, clear: 最小间距, cost: 软代价 }
  function simAction(M, me, st, act, threats, hazards) {
    let x = me.x, y = me.y, a = me.angle, s;
    const prevMv = st.prevMv || 0;
    // 速度模型：按下瞬间 125；从反方向切换或撞墙减速后需要先松开一帧
    let firstZero = false;
    if (act.mv === 0) s = 0;
    else if (prevMv === act.mv && Math.abs(me.speed) > 100) s = me.speed;
    else if (prevMv === 0) s = 125 * act.mv;
    else { firstZero = true; s = 0; }
    let hit = 99, clear = 99, cost = 0, bump = 0;
    for (let k = 0; k < SIM_STEPS; k++) {
      if (k < act.ts) a += act.tr * 240 * SIM_DT;
      let v = s;
      if (firstZero && k === 0) v = 125 * act.mv * 0.5;     // 一帧停顿 + 一帧全速
      else if (act.mv !== 0) { s = 125 * act.mv; v = s; }
      if (v !== 0) {
        const nx = x + Math.cos(a * DEG) * v * SIM_DT, ny = y + Math.sin(a * DEG) * v * SIM_DT;
        if (!circleInWall(M, nx, ny, 9.5)) { x = nx; y = ny; }
        else {
          // 撞墙：沿墙滑动的近似（分别尝试 x、y 方向）
          if (!circleInWall(M, nx, y, 9.5)) x += (nx - x) * 0.3;
          else if (!circleInWall(M, x, ny, 9.5)) y += (ny - y) * 0.3;
          bump += 1;
        }
      }
      const c = Math.cos(a * DEG), sn = Math.sin(a * DEG);
      for (let q = 0; q < threats.length; q++) {
        const T = threats[q];
        const bx = T.pts[k * 2], by = T.pts[k * 2 + 1];
        const ddx = bx - x, ddy = by - y;
        if (ddx * ddx + ddy * ddy > 1600) continue;
        const d = distToTank(bx, by, x, y, c, sn) - T.r;
        if (d < HARD) { if (hit === 99) hit = k; }
        if (k < 24 && d < clear) clear = d;
      }
      if (hit !== 99) break;
      // 软代价：地雷、炸弹视线、敌人炮线
      if (k === 5 || k === 11 || k === 20) cost += hazardCost(M, x, y, k, hazards);
    }
    return { hit, clear, cost, bump, x, y, a };
  }

  function hazardCost(M, x, y, k, H) {
    let c = 0;
    for (const m of H.mines) {
      const d = Math.hypot(m.x - x, m.y - y);
      if (m.mine && d < (m.armed ? 30 : 24) && !m.sittingOnMine) c += m.armed ? 60 : 8;
      else if (m.blast && d < m.rad && clearLine(M, m.x, m.y, x, y, 2)) c += m.w;
    }
    for (const L of H.lines) {
      // 点到线段距离
      const ux = L.x1 - L.x0, uy = L.y1 - L.y0, ll = ux * ux + uy * uy;
      let s = ll > 0 ? ((x - L.x0) * ux + (y - L.y0) * uy) / ll : 0;
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      const d = Math.hypot(L.x0 + ux * s - x, L.y0 + uy * s - y);
      if (d < 16) c += L.w * (k < 8 ? 1 : 0.6);
    }
    for (const p of H.pups) if (Math.hypot(p.x - x, p.y - y) < 24) c += 3;
    for (const R of H.rays) {
      // 发射者会瞄准谁：自己（假设在 x,y）还是别的更近的坦克
      let tx = x, ty = y, bd = Math.round(Math.hypot(x - R.fx, y - R.fy));
      for (const o of R.others) { const d = Math.round(Math.hypot(o.x - R.fx, o.y - R.fy)); if (d < bd) { bd = d; tx = o.x; ty = o.y; } }
      const mine = tx === x && ty === y;
      if (mine) c += 8;                                   // 当"最近的敌人"本身就有风险（它会转过来对准）
      if (rayHits(M, R, tx, ty, x, y)) c += mine ? 26 : 30; // 按它当前朝向发射会扫到这里
    }
    return c;
  }

  // 死光模拟（与引擎一致）：每段先朝目标转最多 6°，再前进 50px；出了场地边界就结束。
  // 返回光束是否经过点 (px, py)（车身半径 + 光束半宽 ≈ 17px）
  function rayHits(M, R, tx, ty, px, py) {
    let x = R.x, y = R.y, a = R.a;
    const x0 = M.ox - 1, y0 = M.oy - 1, x1 = M.ox + M.cols * M.C + 1, y1 = M.oy + M.rows * M.C + 1;
    for (let n = 0; n < 24; n++) {
      const d = adiff(a, Math.atan2(ty - y, tx - x) / DEG);
      a += d > 6 ? 6 : d < -6 ? -6 : d;
      const nx = x + Math.cos(a * DEG) * 50, ny = y + Math.sin(a * DEG) * 50;
      const ux = nx - x, uy = ny - y;
      let s = ((px - x) * ux + (py - y) * uy) / 2500;
      s = s < 0 ? 0 : s > 1 ? 1 : s;
      const ex = x + ux * s - px, ey = y + uy * s - py;
      if (ex * ex + ey * ey < 17 * 17) return true;
      x = nx; y = ny;
      if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    }
    return false;
  }

  // ───────────────────────── 主逻辑 ─────────────────────────
  function act(obs, st) {
    const out = { up: false, down: false, left: false, right: false, fire: false };
    const tanks = obs.tanks || [];
    const me = tanks.find(t => t.me) || tanks.find(t => t.id === obs.me);
    if (!me || !me.alive || !obs.walls || !obs.origin) { st.prevFire = false; return out; }
    NCAST = 0;
    const M = getMap(obs, st);
    const now = obs.time || 0;
    st.frame = (st.frame || 0) + 1;

    const foes = [];
    for (const t of tanks) {
      if (!t.alive || t.me || t.id === me.id) continue;
      const sp = t.speed || 0;
      foes.push({ id: t.id, x: t.x, y: t.y, angle: t.angle, weapon: t.weapon,
        vx: Math.cos(t.angle * DEG) * sp, vy: Math.sin(t.angle * DEG) * sp, hitR: 10.5, raw: t });
    }

    st.dbgPath = null; st.dbgTarget = null;   // 观战接口：本帧由 plan / navigate 填写
    // ── RC 导弹操控 ──
    if (me.steeringMissile) {
      st.debug = { path: [], target: null, note: '操控遥控导弹' };
      steerRC(M, obs, me, foes, out);
      st.prevMv = 0;
      st.prevFire = false;
      return out;
    }

    const myBullets = (obs.bullets || []).filter(b => b.owner === me.id);
    const threats = buildThreats(M, obs, me, st);
    const hazards = buildHazards(M, obs, me, foes, st);

    // ── 期望操作（导航 + 瞄准） ──
    const want = { mv: 0, tr: 0, fire: false, hold: false };
    if (foes.length) plan(M, obs, me, foes, st, want, myBullets, now);

    // ── 卡住检测 ──
    if (st.escapeUntil && now < st.escapeUntil) { want.mv = -1; want.tr = st.escapeTr || 1; want.fire = false; }
    else {
      if (!st.stuckRef || now - st.stuckRef.t > 0.6) {
        const moved = st.stuckRef ? Math.hypot(me.x - st.stuckRef.x, me.y - st.stuckRef.y) : 99;
        if (st.stuckRef && st.stuckRef.wantMove && moved < 4) { st.escapeUntil = now + 0.35; st.escapeTr = Math.random() < 0.5 ? -1 : 1; }
        st.stuckRef = { t: now, x: me.x, y: me.y, wantMove: false };
      }
      if (want.mv !== 0) st.stuckRef.wantMove = true;
    }

    // ── 躲避：评估期望操作，不安全则换 ──
    let chosen = null;
    const wantAct = { mv: want.mv, tr: want.tr, ts: 99 };
    const wantRes = simAction(M, me, st, wantAct, threats, hazards);
    if (wantRes.hit === 99 && wantRes.clear > 5 && wantRes.cost < 5) chosen = wantAct;
    else {
      let best = -Infinity;
      const base = wantRes.hit === 99 ? 1000 : wantRes.hit * 20;
      for (let ai = 0; ai < ACTIONS.length; ai++) {
        const A = ACTIONS[ai];
        if (ai >= 3 && overBudget()) break;            // 预算用完：已评估的里面选
        const r = (A.mv === wantAct.mv && A.tr === wantAct.tr && A.ts === 99) ? wantRes : simAction(M, me, st, A, threats, hazards);
        let sc = (r.hit === 99 ? 1000 : r.hit * 20) + Math.min(r.clear, 20) * 1.5 - r.cost * 2 - r.bump * 0.1;
        if (A.mv === wantAct.mv && A.tr === wantAct.tr) sc += 6;
        else if (A.mv === wantAct.mv) sc += 2;
        if (sc > best) { best = sc; chosen = A; }
      }
      const wsc = base + Math.min(wantRes.clear, 20) * 1.5 - wantRes.cost * 2 - wantRes.bump * 0.1 + 6;
      if (wsc >= best - 1) chosen = wantAct;
      if (chosen !== wantAct) want.fire = want.fire && wantRes.hit === 99;   // 躲避时只在原计划安全的情况下开火
    }

    // ── 输出 ──
    let mv = chosen.mv;
    const prevMv = st.prevMv || 0;
    // 反向或撞墙降速后，先松开一帧再按（按下瞬间满速）
    if (mv !== 0 && ((prevMv === -mv) || (prevMv === mv && Math.abs(me.speed) < 60))) mv = 0;
    if (mv > 0) out.up = true; else if (mv < 0) out.down = true;
    if (chosen.tr > 0) out.right = true; else if (chosen.tr < 0) out.left = true;
    // 开火：只有当最终操作不转向时，瞄准结果才有效
    if (want.fire && (chosen === wantAct || (chosen.tr === 0 && want.tr === 0))) {
      if (want.hold) out.fire = true;
      else if (!st.prevFire) out.fire = true;
    }
    // 死光发射前后：不要开进自己的光束（只允许后退）
    if (me.weapon === 'DeathRay' && st.rayPressed && now - st.rayT > 1.3 && now - st.rayT < 2.3) {
      out.up = false; out.left = false; out.right = false;
      out.down = (st.prevMv === -1 || st.prevMv === 0); mv = out.down ? -1 : 0;
    }
    // 引擎顺序：act → 转向 → 移动 → 开火。按本帧转向、移动之后的位姿再检查一次炮口
    // （死光、地雷、破墙弹不检查炮塔；破片弹第二次按是引爆）
    const wpn = me.weapon || 'Default';
    const turretChecked = wpn !== 'DeathRay' && wpn !== 'Mines' && wpn !== 'WallBreaker' &&
      !(wpn === 'FragBomb' && (obs.bullets || []).some(b => b.kind === 'large' && b.owner === me.id));
    if (out.fire && turretChecked) {
      const a1 = me.angle + (out.right ? 4 : out.left ? -4 : 0);
      const v = out.up ? 125 : out.down ? -125 : 0;
      const p1 = { x: me.x + Math.cos(a1 * DEG) * v / 60, y: me.y + Math.sin(a1 * DEG) * v / 60 };
      const w = me.weapon || 'Default';
      if (!muzzleSafe(M, p1, a1, MUZZLE[w] || 18.3, 3.5)) out.fire = false;
    }
    if (out.fire && !want.hold) { st.lastFireT = now; }
    st.prevFire = out.fire;
    st.prevMv = mv;
    // 可选的观战接口：计划路线、目标和当前意图（不影响决策）
    st.debug = {
      path: st.dbgPath || [], target: st.dbgTarget,
      note: st.escapeUntil && now < st.escapeUntil ? '卡住了，倒车脱困' : chosen !== wantAct ? '躲子弹'
        : out.fire ? '开火！' : wpn !== 'Default' ? `用 ${wpn}` : want.fire || st.dbgPath === null ? '瞄准中' : '追击',
    };
    return out;
  }

  // 软危险：地雷、炸弹视线、破片区、敌人炮线
  function buildHazards(M, obs, me, foes, st) {
    const H = { mines: [], lines: [], pups: [], rays: [] };
    for (const m of obs.mines || []) {
      const sitting = m.owner === me.id && Math.hypot(m.x - me.x, m.y - me.y) < 22 && !m.armed;
      H.mines.push({ mine: true, x: m.x, y: m.y, armed: m.armed, sittingOnMine: sitting });
    }
    // 破片弹：可能随时爆炸，躲开其视线
    for (const b of obs.bullets || []) {
      if (b.kind !== 'large') continue;
      const age = b.age || 0;
      const mine = b.owner === me.id;
      H.mines.push({ blast: true, x: b.x, y: b.y, rad: 300, w: mine ? (age > 4 ? 25 : 10) : 25 });
    }
    // 记录爆炸点（破片看不见）：炸弹 / 地雷消失后 3 秒内躲开视线
    const nowBombs = (obs.bullets || []).filter(b => b.kind === 'large').map(b => ({ x: b.x, y: b.y }));
    const nowMines = (obs.mines || []).map(m => ({ x: m.x, y: m.y }));
    st.blasts = (st.blasts || []).filter(b => obs.time - b.t < 3);
    for (const p of st.prevBombs || []) if (!nowBombs.some(q => Math.hypot(q.x - p.x, q.y - p.y) < 12)) st.blasts.push({ x: p.x, y: p.y, t: obs.time });
    for (const p of st.prevMines || []) if (!nowMines.some(q => Math.hypot(q.x - p.x, q.y - p.y) < 3)) st.blasts.push({ x: p.x, y: p.y, t: obs.time });
    st.prevBombs = nowBombs; st.prevMines = nowMines;
    for (const b of st.blasts) H.mines.push({ blast: true, x: b.x, y: b.y, rad: 340 - 90 * (obs.time - b.t), w: 30 });
    // 敌人炮线：敌人当前朝向的弹道（0–1 次反弹，约 0.9 秒）
    for (const f of foes) {
      if (f.weapon !== 'Default' && f.weapon !== 'Tribullet' && f.weapon !== 'GatlingGun') continue;
      let x = f.x + Math.cos(f.angle * DEG) * 18, y = f.y + Math.sin(f.angle * DEG) * 18;
      // （第二轮评估：残局把炮线加重 2.5 倍并延长到 2 次反弹，过于保守，胜场 63 → 55、平局增加，不采用）
      let dx = Math.cos(f.angle * DEG), dy = Math.sin(f.angle * DEG), L = 180;
      for (let b = 0; b < 2 && L > 0; b++) {
        const hit = cast(M, x, y, dx, dy, 3.5, L);
        const l = hit ? HIT.t : L;
        H.lines.push({ x0: x, y0: y, x1: x + dx * l, y1: y + dy * l, w: b === 0 ? LINE_W : LINE_W * 0.5 });
        if (!hit) break;
        x += dx * l; y += dy * l; L -= l;
        const d = dx * HIT.nx + dy * HIT.ny; dx -= 2 * d * HIT.nx; dy -= 2 * d * HIT.ny;
      }
    }
    // 不想要的道具：别碰（只在武器是 Default 时才会捡起）
    if (me.weapon === 'Default') for (const p of obs.powerups || []) if (!WANT[p.weapon]) H.pups.push(p);
    // 敌人的死光：穿墙，发射瞬间锁定离发射者最近的敌人（直线距离），
    // 每 50px 一段、每段最多转 6°（最小转弯半径约 477px），整条光束在绘制期间都致命（包括路过的坦克）。
    // 墙挡不住，能躲的只有：别当"最近的敌人"，或者待在它当前朝向转不过来的位置（侧面 / 身后近处）。
    for (const f of foes) {
      if (f.weapon !== 'DeathRay') continue;
      const others = [];
      for (const t of obs.tanks || []) if (t.alive && t.id !== f.id && t.id !== me.id) others.push(t);
      H.rays.push({ fx: f.x, fy: f.y, x: f.x + Math.cos(f.angle * DEG) * 18.6, y: f.y + Math.sin(f.angle * DEG) * 18.6, a: f.angle, others });
    }
    return H;
  }

  // ───────────────────────── 计划：瞄准 + 导航 ─────────────────────────
  function plan(M, obs, me, foes, st, want, myBullets, now) {
    const w = me.weapon || 'Default';
    const myCell = cellOf(M, me.x, me.y);
    const dMe = bfsC(M, myCell);
    // 目标：路径最近的敌人
    let tgt = foes[0], td = 1e9;
    for (const f of foes) {
      const d = dMe[cellOf(M, f.x, f.y)];
      const dd = (d < 0 ? 50 : d) * M.C + Math.hypot(f.x - me.x, f.y - me.y) * 0.1;
      // 拿着死光、而且离它最近的敌人就是自己时优先打它：死光穿墙躲不掉，只有在它发射前打掉才安全
      // （有别的坦克比自己更近时，它会打别人，不去凑近）
      let rayMe = f.weapon === 'DeathRay';
      if (rayMe) { const md = Math.hypot(f.x - me.x, f.y - me.y); for (const t of obs.tanks || []) if (t.alive && t.id !== f.id && t.id !== me.id && Math.hypot(f.x - t.x, f.y - t.y) < md) { rayMe = false; break; } }
      const dd2 = rayMe ? dd * 0.6 : dd;
      if (dd2 < td) { td = dd2; tgt = f; }
    }
    st.dbgTarget = tgt ? tgt.id : null;
    if (!st.holdSince || st.holdWeapon !== w) { st.holdSince = now; st.holdWeapon = w; }
    const held = now - st.holdSince;

    // ── 各武器 ──
    if (w === 'DeathRay') {
      // 朝最近的敌人（直线距离），面向后按一次；发射后再按一次，1.5 秒后恢复普通子弹
      let near = foes[0], nd = 1e9;
      for (const f of foes) { const d = Math.hypot(f.x - me.x, f.y - me.y); if (d < nd) { nd = d; near = f; } }
      const ang = Math.atan2(near.y - me.y, near.x - me.x) / DEG;
      const d = adiff(me.angle, ang);
      if (Math.abs(d) > 2) want.tr = d > 0 ? 1 : -1;
      if (!st.rayPressed && Math.abs(d) < 10) { want.fire = true; st.rayPressed = 1; st.rayT = now; }
      else if (st.rayPressed === 1 && now - st.rayT > 1.7) { want.fire = !st.prevFire; if (want.fire) st.rayPressed = 2; }
      return;
    }
    st.rayPressed = 0;

    if (w === 'WallBreaker') {
      // 打掉前方的墙并换回普通子弹（不会伤到自己）
      want.fire = true;
      navigate(M, obs, me, foes, tgt, st, want, dMe, now);
      return;
    }
    if (w === 'Mines') {
      // 在远离敌人的地方放下，然后离开
      let nd = 1e9;
      for (const f of foes) nd = Math.min(nd, Math.hypot(f.x - me.x, f.y - me.y));
      if (nd > 120 || held > 3) want.fire = true;
      navigate(M, obs, me, foes, tgt, st, want, dMe, now);
      return;
    }
    if (w === 'FragBomb') {
      const bomb = (obs.bullets || []).find(b => b.kind === 'large' && b.owner === me.id);
      if (bomb) {
        // 引爆：敌人在炸弹视线内且够近，自己不在视线内（或足够远）
        let good = false;
        for (const f of foes) {
          const d = Math.hypot(f.x - bomb.x, f.y - bomb.y);
          if (d < 90 && clearLine(M, bomb.x, bomb.y, f.x, f.y, 2)) good = true;
        }
        const dm = Math.hypot(me.x - bomb.x, me.y - bomb.y);
        const meSafe = dm > 330 || !clearLine(M, bomb.x, bomb.y, me.x, me.y, 1);
        if (good && meSafe && !st.prevFire) want.fire = true;
        navigate(M, obs, me, foes, tgt, st, want, dMe, now, bomb);
        return;
      }
    }
    if (w === 'RCMissile') {
      // 炮口安全、前方有一段空间时发射
      const ok = muzzleSafe(M, me, me.angle, 22.7, 4) && !cast(M, me.x, me.y, Math.cos(me.angle * DEG), Math.sin(me.angle * DEG), 5, 45);
      const toward = nextCellAngle(M, me, tgt, dMe);
      if (ok && toward !== null && Math.abs(adiff(me.angle, toward)) < 30) { want.fire = !st.prevFire; return; }
      if (toward !== null) {
        const d = adiff(me.angle, toward);
        if (Math.abs(d) > 2) want.tr = d > 0 ? 1 : -1;
        if (Math.abs(d) < 30 && !ok) want.mv = -1;
        return;
      }
    }

    // ── 射击武器的瞄准 ──
    let r = 3.5, sp = 195, maxB = 3, maxTime = 1.7, mz = MUZZLE[w] || 18.3, selfPad = 2;
    if (w === 'GatlingGun') { r = 2; sp = 199; maxB = 2; maxTime = 1.0; }
    else if (w === 'FragBomb') { r = 5; sp = 127; maxB = 1; maxTime = 2.2; }
    else if (w === 'HomingMissile') { r = 4; sp = 120; maxB = 1; maxTime = 1.9; }
    else if (w === 'RCMissile') { r = 4; sp = 150; maxB = 1; maxTime = 2; }
    const isDefault = w === 'Default' || w === 'Tribullet';

    // 是否允许开火（数量 / 间隔）
    const myCount = myBullets.length;
    const gap = now - (st.lastFireT || -9);
    let fireBudget = true;
    if (w === 'Default') fireBudget = me.canFire !== false && myCount < MAX_OWN && gap > FIRE_GAP;
    if (w === 'Tribullet') fireBudget = myCount < 6 && gap > 0.5;

    // 枚举可到达角度 me.angle + 4k
    let best = null;
    const full = st.frame % 2 === 0 || !st.aim;
    const ks = full ? 45 : 3;
    // 按 |k| 从小到大枚举：0, 1, -1, 2, -2 …，预算用完时保留的是转向最少的方案
    for (let i = 0; i <= 2 * ks; i++) {
      const k = i === 0 ? 0 : (i & 1 ? (i + 1) >> 1 : -(i >> 1));
      const ang = me.angle + 4 * k;
      const turnT = Math.abs(k) / 60;
      if (best && turnT > best.score) break;
      if ((i & 7) === 7 && overBudget()) break;       // 预算用完：停止枚举
      if (!muzzleSafe(M, me, ang, mz, r)) continue;
      const mx = me.x + Math.cos(ang * DEG) * mz, my = me.y + Math.sin(ang * DEG) * mz;
      const S = traceShot(M, mx, my, ang, r, sp, maxTime + 1.2, maxB, me, foes, selfPad);
      if (!S.hitId || S.corner) {
        if (w === 'FragBomb' && S.minD < 45 && S.selfT > 1.5) {
          const sc = turnT + 1 + Math.hypot(S.mx - mx, S.my - my) / sp;
          if (!best || sc < best.score) best = { k, score: sc, tHit: sc };
        }
        continue;
      }
      if (S.tHit > maxTime) continue;
      // 自伤检查：子弹回到自己身边必须明显晚于命中时间
      // 近距离直射（不反弹、0.35 秒内命中）几乎必中，子弹会消失，自伤检查放宽
      // 【保留】后加改动 1/3（放宽自伤 + ≥5 颗只打高把握弹）：1000 局对比胜率不变，自杀 9 → 5
      const close = S.bounces === 0 && S.tHit < 0.35;
      if (close ? S.selfT < S.tHit + 0.15 : (S.selfT < S.tHit + 0.45 || S.selfT < 0.9)) continue;
      // 自己的子弹已经很多（≥5）时，只打近距离、少反弹的高把握弹：多出来的老子弹是自杀的主要来源
      // （第二轮评估：残局把门槛降到 3 颗，5 人混战 100 局胜场 63 → 59，不采用）
      if (w === 'Default' && myCount >= CROWD && (S.tHit > 0.8 || S.bounces > 1)) continue;
      // 敌人在动时远距离反弹不可靠
      const tf = foes.find(f => f.id === S.hitId);
      const moving = tf && Math.hypot(tf.vx, tf.vy) > 20;
      if (moving && S.tHit > 1.0 && S.bounces > 0) continue;
      let ok = true;
      if (w === 'Tribullet') {
        for (const off of [-10, 10]) {
          const S2 = traceShot(M, mx, my, ang + off, r, sp, 2.2, 3, me, [], selfPad);
          if (S2.selfT < 0.6) { ok = false; break; }
        }
      }
      if (!ok) continue;
      const sc = turnT + S.tHit + S.bounces * 0.12 + (moving ? S.tHit * 0.5 : 0);
      if (!best || sc < best.score) best = { k, score: sc, tHit: S.tHit, b: S.bounces };
    }
    st.aim = best;
    // 【保留】后加改动 2/3。原来自己子弹 5–8 颗时会对着眼前的敌人不开火；1500 局对比胜率不降
    // 点射例外：敌人就在炮口前（直射、不反弹、0.6 秒内命中）时，不受自己的子弹数量 / 间隔限制
    // （引擎本身仍要求两发间隔 0.1 秒，由 me.canFire 保证）
    if (w === 'Default' && best && best.b === 0 && best.tHit < 0.6 && me.canFire !== false) fireBudget = true;

    if (best && (fireBudget || best.k !== 0 || !isDefault)) {
      if (best.k > 0) want.tr = 1; else if (best.k < 0) want.tr = -1;
      if (best.k === 0) {
        if (w === 'GatlingGun') { want.fire = true; want.hold = true; }
        else if (fireBudget || !isDefault) want.fire = true;
      }
      // 远距离瞄准时站定；点对点很近时也站定
      return;
    }
    // 近距离直射机会但子弹预算不够：原地等，别靠近
    if (best && !fireBudget) {
      if (best.k > 0) want.tr = 1; else if (best.k < 0) want.tr = -1;
      return;
    }
    // 拿着不会用的道具太久：找个安全方向打出去
    // 追踪导弹：2 秒后会追最近的坦克。只有预计 2 秒后离敌人明显比离自己近时才发射
    if (w === 'HomingMissile' && held > 3 && muzzleSafe(M, me, me.angle, mz, r)) {
      const P = travelEnd(M, me.x + Math.cos(me.angle * DEG) * mz, me.y + Math.sin(me.angle * DEG) * mz, me.angle, 4, 240);
      let fd = 1e9;
      for (const f of foes) fd = Math.min(fd, Math.hypot(P.x - f.x, P.y - f.y));
      if (fd < Math.hypot(P.x - me.x, P.y - me.y) - 90 && !st.prevFire) want.fire = true;
    }
    if (!isDefault && w !== 'FragBomb' && w !== 'HomingMissile' && held > 12 && w !== 'GatlingGun') {
      if (muzzleSafe(M, me, me.angle, mz, r)) {
        const mx = me.x + Math.cos(me.angle * DEG) * mz, my = me.y + Math.sin(me.angle * DEG) * mz;
        const S = traceShot(M, mx, my, me.angle, r, sp, 3, 4, me, [], selfPad);
        if (S.selfT > 2.5) want.fire = !st.prevFire;
      }
    }
    if (w === 'GatlingGun' && held > 15 && muzzleSafe(M, me, me.angle, mz, r)) {
      const mx = me.x + Math.cos(me.angle * DEG) * mz, my = me.y + Math.sin(me.angle * DEG) * mz;
      const S = traceShot(M, mx, my, me.angle, r, sp, 3, 4, me, [], selfPad);
      if (S.selfT > 3) { want.fire = true; want.hold = true; }
    }
    const myHoming = (obs.missiles || []).find(m => m.kind === 'homing' && m.owner === me.id);
    navigate(M, obs, me, foes, tgt, st, want, dMe, now, myHoming || null);
  }

  // 沿直线（含反弹）走 len 像素后的位置
  function travelEnd(M, x, y, ang, r, len) {
    let dx = Math.cos(ang * DEG), dy = Math.sin(ang * DEG);
    for (let b = 0; b < 6 && len > 0; b++) {
      if (!cast(M, x, y, dx, dy, r, len)) { x += dx * len; y += dy * len; break; }
      x += dx * HIT.t; y += dy * HIT.t; len -= HIT.t;
      const d = dx * HIT.nx + dy * HIT.ny; dx -= 2 * d * HIT.nx; dy -= 2 * d * HIT.ny;
    }
    return { x, y };
  }

  // 炮塔盒（前方 15px，±3×±3.5）与炮口弹体都不能碰墙
  function muzzleSafe(M, me, ang, mz, r) {
    const c = Math.cos(ang * DEG), s = Math.sin(ang * DEG);
    for (const d of [12, 15, 18]) if (circleInWall(M, me.x + c * d, me.y + s * d, 4.8)) return false;
    if (mz > 0 && circleInWall(M, me.x + c * mz, me.y + s * mz, r + 1)) return false;
    return true;
  }

  function nextCellAngle(M, me, tgt, dMe) {
    const tc = cellOf(M, tgt.x, tgt.y), mc = cellOf(M, me.x, me.y);
    if (tc === mc) return Math.atan2(tgt.y - me.y, tgt.x - me.x) / DEG;
    const dT = bfsC(M, tc);
    let best = -1, bd = dT[mc];
    for (let k = 0; k < 4; k++) if (M.open[mc * 4 + k]) { const v = mc + M.DI[k]; if (dT[v] >= 0 && dT[v] < bd) { bd = dT[v]; best = v; } }
    if (best < 0) return null;
    return Math.atan2(cy(M, best) - me.y, cx(M, best) - me.x) / DEG;
  }

  // ───────────────────────── 导航 ─────────────────────────
  function navigate(M, obs, me, foes, tgt, st, want, dMe, now, avoidPt) {
    const myCell = cellOf(M, me.x, me.y);
    let goal = cellOf(M, tgt.x, tgt.y);
    // 捡道具：手上是普通子弹、道具比敌人更近
    if (me.weapon === 'Default' && obs.powerupsOn) {
      let bestP = null, bd = 1e9;
      for (const p of obs.powerups || []) {
        if (!WANT[p.weapon]) continue;
        const d = dMe[cellOf(M, p.x, p.y)];
        if (d >= 0 && d <= 4 && d < bd) { bd = d; bestP = p; }
      }
      const de = dMe[goal];
      if (bestP && (de < 0 || bd <= de + 1)) goal = cellOf(M, bestP.x, bestP.y);
    }
    // 需要远离的东西（自己的炸弹 / 追踪导弹）：往离它远的格子走
    if (avoidPt) {
      const da = bfsC(M, cellOf(M, avoidPt.x, avoidPt.y));
      let far = myCell, fd = -1;
      for (let c = 0; c < M.N; c++) if (dMe[c] >= 0 && dMe[c] <= 3 && da[c] > fd) { fd = da[c]; far = c; }
      goal = far;
    }
    // 绕开已武装的地雷所在格
    let blocked = null;
    for (const m of obs.mines || []) {
      const c = cellOf(M, m.x, m.y);
      if (c !== goal && c !== myCell) { blocked = blocked || new Uint8Array(M.N); blocked[c] = 1; }
    }
    const dG = bfs(M, goal, blocked);
    // 沿距离场走出路径
    const path = [myCell];
    let c = myCell;
    for (let n = 0; n < 6 && dG[c] > 0; n++) {
      let nx = -1;
      for (let k = 0; k < 4; k++) if (M.open[c * 4 + k]) { const v = c + M.DI[k]; if (dG[v] >= 0 && dG[v] < dG[c]) { nx = v; break; } }
      if (nx < 0) break;
      path.push(nx); c = nx;
    }
    st.dbgPath = path.slice(1).map(q => [cx(M, q), cy(M, q)]);   // 观战接口：计划路线
    let tx, ty;
    if (path.length === 1) {
      // 同格：直接朝目标（或格子中心）
      const tgtSame = cellOf(M, tgt.x, tgt.y) === myCell;
      tx = tgtSame && !avoidPt ? tgt.x : cx(M, myCell); ty = tgtSame && !avoidPt ? tgt.y : cy(M, myCell);
      if (Math.hypot(tx - me.x, ty - me.y) < 8) return;
    } else {
      // 最远的可直达路点
      tx = cx(M, path[1]); ty = cy(M, path[1]);
      for (let n = path.length - 1; n >= 2; n--) {
        const px = cx(M, path[n]), py = cy(M, path[n]);
        if (clearLine(M, me.x, me.y, px, py, 11)) { tx = px; ty = py; break; }
      }
      // 当前格子中心与下一格不直通（偏离太多）时先回到中心
      if (!clearLine(M, me.x, me.y, tx, ty, 9)) {
        const ccx = cx(M, myCell), ccy = cy(M, myCell);
        if (Math.hypot(ccx - me.x, ccy - me.y) > 6) { tx = ccx; ty = ccy; }
      }
    }
    // 不要冲到敌人脸上：已经近而且直线可见时（无射击方案）就停下转向
    const ang = Math.atan2(ty - me.y, tx - me.x) / DEG;
    const d = adiff(me.angle, ang);
    if (Math.abs(d) > 2.5) want.tr = d > 0 ? 1 : -1;
    if (Math.abs(d) < 35) want.mv = 1;
    else if (Math.abs(d) > 130 && Math.hypot(tx - me.x, ty - me.y) < 45) {
      // 目标在身后且很近：倒车过去，同时让车尾对准目标
      const dr = adiff(me.angle + 180, ang);
      want.mv = -1; want.tr = Math.abs(dr) > 2.5 ? (dr > 0 ? 1 : -1) : 0;
    }
  }

  // ───────────────────────── RC 导弹 ─────────────────────────
  function steerRC(M, obs, me, foes, out) {
    const m = (obs.missiles || []).find(x => x.kind === 'rc' && x.owner === me.id);
    if (!m || !foes.length) return;
    let tgt = foes[0], bd = 1e9;
    for (const f of foes) { const d = Math.hypot(f.x - m.x, f.y - m.y); if (d < bd) { bd = d; tgt = f; } }
    let tx = tgt.x, ty = tgt.y;
    if (!clearLine(M, m.x, m.y, tgt.x, tgt.y, 5)) {
      const blocked = new Uint8Array(M.N);
      const myC = cellOf(M, me.x, me.y), mc = cellOf(M, m.x, m.y), tc = cellOf(M, tgt.x, tgt.y);
      if (myC !== mc && myC !== tc) blocked[myC] = 1;
      const dT = bfs(M, tc, blocked);
      let best = -1, bdd = dT[mc] >= 0 ? dT[mc] : 999;
      for (let k = 0; k < 4; k++) if (M.open[mc * 4 + k]) { const v = mc + M.DI[k]; if (dT[v] >= 0 && dT[v] < bdd) { bdd = dT[v]; best = v; } }
      if (best >= 0) {
        // 先看下下格能否直达，转弯更顺
        tx = cx(M, best); ty = cy(M, best);
        let c2 = -1;
        for (let k = 0; k < 4; k++) if (M.open[best * 4 + k]) { const v = best + M.DI[k]; if (dT[v] >= 0 && dT[v] < dT[best]) { c2 = v; break; } }
        if (c2 >= 0 && clearLine(M, m.x, m.y, cx(M, c2), cy(M, c2), 6)) { tx = cx(M, c2); ty = cy(M, c2); }
      } else { tx = cx(M, mc); ty = cy(M, mc); }
    }
    // 别撞自己：导弹朝自己飞且很近时偏转
    const toMe = Math.atan2(me.y - m.y, me.x - m.x) / DEG;
    let ang = Math.atan2(ty - m.y, tx - m.x) / DEG;
    if (Math.hypot(me.x - m.x, me.y - m.y) < 60 && Math.abs(adiff(ang, toMe)) < 40) ang = toMe + 90 * (adiff(toMe, ang) >= 0 ? 1 : -1);
    const d = adiff(m.angle, ang);
    if (d > 3) out.right = true; else if (d < -3) out.left = true;
  }

  // 【保留】后加改动 3/3：预热只影响耗时、不影响决策（独立的 state，输出丢弃，不调用 Math.random），
  // 所以同一种子结果不变。
  // 预热：第一次调用 act 时 JIT 编译约 2–3ms（慢机器上更多）。在 init 里用一张合成小地图
  // 空跑若干帧，把编译开销挪到 act 之外。每个进程只做一次，不读写任何游戏状态。
  let warmed = false;
  function warmUp() {
    if (warmed) return;
    warmed = true;
    // 合成地图：经典 9×9（墙柱 (cols+1)×(rows+1)），只用于预热编译，与真实比赛无关
    const cols = 9, rows = 9, C = 57, walls = [], maze = [];
    for (let i = 0; i <= cols; i++) {
      maze.push([]);
      for (let j = 0; j <= rows; j++) maze[i].push((i === 4 && j > 1 && j < 7) ? 'D' : (j === 5 && i > 2 && i < 8) ? 'R' : '');
    }
    walls.push({ x0: -3, y0: -3, x1: 516, y1: 3 }, { x0: -3, y0: 510, x1: 516, y1: 516 },
      { x0: -3, y0: -3, x1: 3, y1: 516 }, { x0: 510, y0: -3, x1: 516, y1: 516 },
      { x0: 225, y0: 111, x1: 231, y1: 402 }, { x0: 168, y0: 282, x1: 459, y1: 288 });
    for (let f = 0; f < 40; f++) {
      const obs = { time: f / 60, cols, rows, mode: 2, cell: C, origin: { x: 0, y: 0 }, walls, maze, powerupsOn: true, me: 1,
        tanks: [{ id: 1, me: true, alive: true, x: 80 + f, y: 90, angle: 10 * f, speed: 125, weapon: 'Default', canFire: true },
                { id: 2, alive: true, x: 400, y: 420 - f, angle: 180, speed: 0, weapon: 'Default', canFire: true }],
        bullets: [{ x: 300, y: 100, vx: -150, vy: 120, r: 3.5, kind: 'med', owner: 2, age: 1 },
                  { x: 120, y: 300, vx: 100, vy: -160, r: 3.5, kind: 'med', owner: 1, age: 2 }],
        missiles: [], mines: [], powerups: [{ x: 300, y: 300, weapon: 'GatlingGun' }] };
      act(obs, WARM);
    }
  }
  const WARM = {};

  TT.registerAI('claude', {
    thinkEvery: 0,
    init(info) { try { warmUp(); } catch (e) { /* 预热失败不影响比赛 */ } },
    act(obs, state) {
      try { return act(obs, state || {}); }
      catch (e) { return { up: false, down: false, left: false, right: false, fire: false }; }
    },
  });
})();
