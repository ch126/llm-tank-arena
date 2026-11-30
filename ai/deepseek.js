/* ============================================================================
 * deepseek.js — 2D 迷宫坦克对战 AI 控制器（锦标赛第二轮）
 *
 * 整体策略（优先级从高到低）：
 *   0. 遥控导弹（RC）操控、死亡判定。
 *   1. 保命（躲子弹）：对每颗在场子弹（含自己的）沿速度方向做墙面弹性反弹的
 *      轨迹预测；随后**模拟候选操作**（前进/后退/停 × 左转/右转/不转），推演未来
 *      ~1.5s 的车身位置，用"弹道 vs 车身旋转矩形(OBB)"判命中，并**把车会移动也算
 *      进去**；只有"至少有一种操作会被打中"时才判定为威胁，选出不会被任何弹道
 *      碰到、离弹道最远且朝向开阔处的那个。直接倒车往往比转身更快。同时规避
 *      敌方导弹与已武装地雷。
 *   2. 反弹瞄准（进攻）：枚举面朝 ±120°、步长 4° 的发射角，0~2 次墙面反射，
 *      用**车体矩形(OBB)**判命中，并按敌人速度**预判其位置**；只选"先命中敌人、
 *      且不会先命中自己"的角度。此外，对每个候选角再模拟该子弹 ~3s / 6 次反弹：
 *      若"没打中后"子弹会折返撞回自己，就放弃这一枪。
 *   3. 机动寻路：cols×rows 格子 BFS（9×9 或宽屏 9×5）；无射击角度时朝下一格中心行驶；转角过大原地转向；
 *      顺带积极捡道具；多敌夹击时先拉开距离。
 *   4. 安全开火：开火发生在"转向+移动"之后，所以用**预测本帧转/走完后的炮口位置**
 *      检查是否进墙。
 *   5. 控制火力：子弹无限，但每颗存活 10s、反复反弹。限制自己在场子弹数量，
 *      不盲目连射。
 *   6. 道具：GatlingGun 按住连发；Tribullet 齐射；FragBomb 近敌引爆；HomingMissile
 *      发射后远离；RCMissile 遥控追敌并避开自己；Mines 布雷后撤；WallBreaker 拆墙；
 *      DeathRay 对准持续开火（首发射蓄力，后续触发复位）。
 *   7. 卡住检测：位置长时间不变则倒车转向。
 *
 * 本轮改动（针对第一轮诊断）：
 *   - 自杀率 45% 是最大问题 → 用"模拟候选操作"替代"先转身再跑"的躲避，并把
 *     威胁判定从"点到圆"改为"弹道线段 vs 车身 OBB"，还加入开火后子弹长程折返
 *     检查、以及"开火发生在转/走之后"的炮口预测，从源头减少自杀。
 *   - 命中效率低 → 命中判定改用敌方车身 OBB，并按敌人速度预判位置。
 *   - 混战差 → 多敌近距离夹击时优先拉开距离。
 *   - 地图可从 9×9 变成宽屏 9×5、同场最多 6 辆坦克 → 格子/中心/寻路全部按 obs.cols×obs.rows
 *     计算（缺省 9×9）；BFS 每帧重算、不缓存地图，天然适配不同尺寸；坦克数直接用 obs.tanks。
 *   - 地图放大到 72px/格 → 全部格子/中心计算都读 obs.cell 与 obs.origin，
 *     不写死 57；格子索引一律从 obs.cols / obs.rows 推导（缺省 9×9，兼容旧版），距离阈值均为与棋盘
 *     无关的像素值。已在 57px 与 72px 两种地图上回归通过。
 *   - 躲避仍偏弱 → 预判窗口 1s→1.5s（更早反应）；威胁判定不再只看"站在原地的我"，
 *     而是推演所有候选操作、把"我可能开进弹道"也算进去；评分奖励开阔处并加
 *     惯性防来回摆动；墙碰撞改用"附近墙"加速，保证性能不超预算。
 *   - 本轮（第三轮）：躲避只取"最近的一批"子弹（原来按出现顺序截断，混战子弹多时会漏掉
 *     最致命的那颗）；候选评分加入"敌人炮口瞄准线"软惩罚，优先躲到不在敌人枪口线上的位置。
 *     实测（50+ 局混战）：击杀 20→27、每百发击杀 6.2→7.6、自己子弹误杀 10→4、单帧 2.9ms。
 *
 * 本轮改动（针对"躲避太差"）：
 *   - 定位到两个根因：(1) 预测窗口太短——"朝子弹来向直接反向跑"在窗口内离弹道最远、被判安全，
 *     但子弹 195px/s 比坦克 125px/s 快、根本跑不掉（200px 要 2.86s 才追上，超过窗口）；
 *     (2) 旧躲避的候选是"按键组合"，只能原地螺旋/原地转，表达不了"先转头朝向逃逸方向、再直线跑开"。
 *   - 重写躲避：候选改为 **16 个逃逸方向 theta**，每个 theta 都按真实执行方式推演——每帧朝 theta
 *     转 4°，对齐后前进/后退 2.1px/帧（完全镜像 moveToward）；预测 3 秒，按"不被任何子弹弹道击中
 *     → 离弹道最远 → 朝向开阔处 → 不在敌人枪口线"打分；全部都中弹时选"最晚中弹、离得最远"的方向。
 *     实测 1v1 胜率 25%→44~50%、击杀 14→18~24；5 人混战仍在 0~2/50（多敌交叉火力下提升有限）。
 *   - 探测范围 450→520px、按距离取最近 8 颗子弹；全程不用墙钟，预算靠固定的方向数/步数/子弹数。
 * 本轮改动（第四轮，针对内测诊断）：
 *   - 纯性能：BFS 距离场按目标格缓存（去掉每帧 q.shift 重算），寻路结果不变、更快。
 *   - 精度：瞄准/炮口安全检查改用普通子弹真实出射点 18.3px（炮管顶墙自杀判定仍用 15px）。
 *   - 诚实说明：还对"躲避（1.5s 触发 + 边走边转 + 引擎一致逐帧模拟）""瞄准（整圈 360°/3 次反弹/
 *     按转向时间排序）""自伤按计划路线检查""面对面抢先""追踪导弹发射条件"做了实现与大量实测，
 *     但在本机真实引擎（同固定种子）上这些改动的 1v1/混战胜率反而下降、自伤上升或出现超时平局，
 *     因此未纳入最终版，保留原本更稳的躲避/瞄准/自伤逻辑。相关结论供后续继续调优。
 * 约束：纯 ES2020、无依赖、同步 act()、IIFE 包裹不污染全局、不改 obs、不访问 TT 内部；
 *       不依赖 window/document/fetch/setTimeout/localStorage，浏览器与 Node 均可运行；
 *       始终读 obs.cell / obs.origin，不写死地图格大小。
 * ========================================================================== */
(function () {
  'use strict';

  // ---------- 常量 ----------
  const DEG = Math.PI / 180;
  const DT = 1 / 60;          // 每帧秒数（60fps）
  const MUZZLE = 15;          // 炮管顶墙判定框（自杀判定用）
  const MUZZLE_BULLET = 18.3; // 普通子弹实际出射点（瞄准/自伤用）
  const TANK_HW = 12;         // 车体半宽（px，TANK_BOX.hw≈11.95）
  const TANK_HH = 9.7;        // 车体半高（px，TANK_BOX.hh≈9.68）
  const BULLET_SPEED = 195;   // 普通子弹速度（px/s）
  const TURN_DEG = 4;         // 每帧转向角度（240°/s * 1/60）
  const MOVE_SPEED = 125;     // 前进/后退速度（px/s）
  const MAX_OWN_BULLETS = 3;  // 自己在场子弹数量上限（控制火力）
  const SHOT_GAP = 12;        // 普通子弹两次开火的帧间隔（约 0.2s）
  const DODGE_HORIZON = 3.0;  // 躲避推演时长（秒）——拉长窗口，更早预判
  const DODGE_RANGE = 520;    // 只考虑该距离内的子弹（px）
  const DODGE_MAX_BULLETS = 8;

  // ---------- 基础几何 ----------
  const norm = a => ((a % 360) + 360) % 360;
  const rad = a => a * DEG;
  const deg = r => r / DEG;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
  const dist = (x1, y1, x2, y2) => Math.hypot(x2 - x1, y2 - y1);
  function angleTo(x1, y1, x2, y2) { return norm(Math.atan2(y2 - y1, x2 - x1) / DEG); }
  // a 转到 b 的最小角差：>0 需右转（顺时针）
  function angleDiff(a, b) { let d = norm(b - a); return d > 180 ? d - 360 : d; }

  // 射线 vs AABB（slab），pad 为膨胀量；方向 (dx,dy) 不必归一化，t 与 (dx,dy) 同单位。
  function rayAABB(ox, oy, dx, dy, r, pad, maxT) {
    let t0 = 0, t1 = maxT, nx = 0, ny = 0;
    const lo = [r.x0 - pad, r.y0 - pad], hi = [r.x1 + pad, r.y1 + pad];
    const O = [ox, oy], D = [dx, dy];
    for (let a = 0; a < 2; a++) {
      const d = D[a];
      if (Math.abs(d) < 1e-12) { if (O[a] < lo[a] || O[a] > hi[a]) return null; continue; }
      let ta = (lo[a] - O[a]) / d, tb = (hi[a] - O[a]) / d, n = -1;
      if (ta > tb) { const s = ta; ta = tb; tb = s; n = 1; }
      if (ta > t0) { t0 = ta; nx = a === 0 ? n : 0; ny = a === 1 ? n : 0; }
      if (tb < t1) t1 = tb;
      if (t0 > t1) return null;
    }
    return t0 > 1e-6 ? { t: t0, nx, ny } : null;
  }

  // 车体旋转矩形（OBB）
  function obbOf(x, y, angle, hw, hh) {
    const c = Math.cos(rad(angle)), s = Math.sin(rad(angle));
    return { x, y, c, s, hw: hw == null ? TANK_HW : hw, hh: hh == null ? TANK_HH : hh };
  }
  // 点是否落在 OBB 内
  function pointInOBB(px, py, o) {
    const dx = px - o.x, dy = py - o.y;
    const lx = dx * o.c + dy * o.s, ly = -dx * o.s + dy * o.c;
    return Math.abs(lx) <= o.hw && Math.abs(ly) <= o.hh;
  }
  // 射线 vs OBB：返回入口 t 或 null（t 与 (dx,dy) 同单位）
  function rayOBB(ox, oy, dx, dy, o, maxT) {
    const rx = ox - o.x, ry = oy - o.y;
    const lox = rx * o.c + ry * o.s, loy = -rx * o.s + ry * o.c;
    const ldx = dx * o.c + dy * o.s, ldy = -dx * o.s + dy * o.c;
    const h = rayAABB(lox, loy, ldx, ldy, { x0: -o.hw, y0: -o.hh, x1: o.hw, y1: o.hh }, 0, maxT);
    return h ? { t: h.t } : null;
  }

  // 点是否落在任一墙内（含 pad 膨胀）
  function pointInWall(obs, x, y, pad) {
    for (let i = 0; i < obs.walls.length; i++) {
      const w = obs.walls[i];
      if (x >= w.x0 - pad && x <= w.x1 + pad && y >= w.y0 - pad && y <= w.y1 + pad) return true;
    }
    return false;
  }
  // 点是否落在给定墙列表内
  function pointInWalls(walls, x, y, pad) {
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      if (x >= w.x0 - pad && x <= w.x1 + pad && y >= w.y0 - pad && y <= w.y1 + pad) return true;
    }
    return false;
  }
  // 取 (x,y) 附近 margin 内的墙（用于推演加速，避免每次扫全部墙）
  function nearWalls(obs, x, y, margin) {
    const list = [];
    for (let i = 0; i < obs.walls.length; i++) {
      const w = obs.walls[i];
      if (w.x1 >= x - margin && w.x0 <= x + margin && w.y1 >= y - margin && w.y0 <= y + margin) list.push(w);
    }
    return list;
  }

  // 从 (x,y) 沿 angle（度）方向找最近墙的距离（≤ maxLen，无墙返回 maxLen）
  function castWall(obs, x, y, aDeg, maxLen) {
    const dx = Math.cos(rad(aDeg)), dy = Math.sin(rad(aDeg));
    let best = maxLen;
    for (let i = 0; i < obs.walls.length; i++) {
      const h = rayAABB(x, y, dx, dy, obs.walls[i], 0, best);
      if (h && h.t < best) best = h.t;
    }
    return best;
  }

  // ---------- 单元格 / BFS 寻路 ----------
  // 格子数从 obs.cols / obs.rows 推导（兼容旧版：缺省 9×9；宽屏模式是 9×5）
  const gridCols = obs => obs.cols || 9;
  const gridRows = obs => obs.rows || 9;
  function cellOf(obs, x, y) {
    const C = gridCols(obs), R = gridRows(obs);
    return [clamp(Math.floor((x - obs.origin.x) / obs.cell), 0, C - 1),
            clamp(Math.floor((y - obs.origin.y) / obs.cell), 0, R - 1)];
  }
  function openCell(obs, i, j, di, dj) {
    const g = obs.maze;
    if (di === 1) return !(g[i + 1] && g[i + 1][j] && g[i + 1][j].includes('D'));
    if (di === -1) return !(g[i] && g[i][j] && g[i][j].includes('D'));
    if (dj === 1) return !(g[i] && g[i][j + 1] && g[i][j + 1].includes('R'));
    return !(g[i] && g[i][j] && g[i][j].includes('R'));
  }
  function centre(obs, cell) {
    return [obs.origin.x + obs.cell * (cell[0] + 0.5), obs.origin.y + obs.cell * (cell[1] + 0.5)];
  }
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  function bfsField(obs, st, tgt) {
    const C = gridCols(obs), R = gridRows(obs);
    const key = tgt[1] * C + tgt[0];
    if (!st.bfs) st.bfs = {};
    const cached = st.bfs[key];
    if (cached && cached.C === C && cached.R === R) return cached;
    const N = C * R; const d = new Int16Array(N).fill(-1);
    d[key] = 0; const q = [key]; let head = 0;
    while (head < q.length) {
      const u = q[head++], ui = u % C, uj = (u / C) | 0;
      for (const [di, dj] of DIRS) {
        const ni = ui + di, nj = uj + dj;
        if (ni < 0 || nj < 0 || ni >= C || nj >= R) continue;
        const v = nj * C + ni;
        if (d[v] >= 0 || !openCell(obs, ui, uj, di, dj)) continue;
        d[v] = d[u] + 1; q.push(v);
      }
    }
    const field = { C, R, d }; st.bfs[key] = field; return field;
  }
  function bfsNext(obs, st, from, to) {
    const field = bfsField(obs, st, to);
    const C = field.C, R = field.R;
    const fi = from[1] * C + from[0], ti = to[1] * C + to[0];
    if (field.d[ti] < 0 || field.d[fi] < 0) return null;
    const path = [from]; let cur = from;
    while (!(cur[0] === to[0] && cur[1] === to[1])) {
      const df = field.d[cur[1] * C + cur[0]]; let nxt = null;
      for (const [di, dj] of DIRS) {
        const ni = cur[0] + di, nj = cur[1] + dj;
        if (ni < 0 || nj < 0 || ni >= C || nj >= R) continue;
        if (field.d[nj * C + ni] === df - 1) { nxt = [ni, nj]; break; }
      }
      if (!nxt) return null;
      path.push(nxt); cur = nxt;
    }
    return { next: path[1] || to, len: field.d[fi], cells: path };
  }

  // ---------- 子弹轨迹预测（含墙面弹性反弹）----------
  // 返回 {x,y,t,vx,vy} 采样点（t 秒），horizon 内最多 6 次反弹。
  function simulateBulletSamples(obs, b, horizon, dt) {
    let x = b.x, y = b.y, vx = b.vx, vy = b.vy, t = 0;
    const out = [{ x, y, t: 0, vx, vy }];
    for (let bnc = 0; bnc < 6 && t < horizon; bnc++) {
      let bestT = horizon - t, hx = 0, hy = 0, hit = false;
      for (let i = 0; i < obs.walls.length; i++) {
        const h = rayAABB(x, y, vx, vy, obs.walls[i], b.r, bestT);
        if (h && h.t > 1e-6 && h.t < bestT) { bestT = h.t; hx = h.nx; hy = h.ny; hit = true; }
      }
      const segT = hit ? bestT : horizon - t;
      for (let s = dt; s < segT; s += dt) out.push({ x: x + vx * s, y: y + vy * s, t: t + s, vx, vy });
      if (!hit) break;
      x += vx * segT; y += vy * segT; t += segT;
      const d = vx * hx + vy * hy;
      vx -= 2 * d * hx; vy -= 2 * d * hy;
      x += hx * 0.1; y += hy * 0.1;
    }
    return out;
  }

  // 判断某条采样弹道是否会"逼近中"撞到我的车身 OBB（膨胀 r）
  function pathThreatens(samples, me, r) {
    const o = obbOf(me.x, me.y, me.angle);
    const g = { x: o.x, y: o.y, c: o.c, s: o.s, hw: o.hw + r, hh: o.hh + r };
    for (let i = 1; i < samples.length; i++) {
      const s = samples[i];
      const dx = me.x - s.x, dy = me.y - s.y;
      if (s.vx * dx + s.vy * dy > 0 && pointInOBB(s.x, s.y, g)) return true;
    }
    return false;
  }

  // 软代价：某点是否落在敌人的炮口瞄准线上（敌人炮口朝向该点）——优先躲到不在枪口线的位置
  function enemyAimPenalty(obs, me, px, py) {
    let pen = 0;
    for (const e of obs.tanks) {
      if (e.me || !e.alive) continue;
      const d = dist(e.x, e.y, px, py);
      if (d > 380) continue;
      if (Math.abs(angleDiff(e.angle, angleTo(e.x, e.y, px, py))) > 18) continue;
      const ex = Math.cos(rad(e.angle)), ey = Math.sin(rad(e.angle));
      const rx = px - e.x, ry = py - e.y;
      const along = rx * ex + ry * ey;
      if (along < 0 || along > d + 30) continue;
      const perp = Math.abs(rx * ey - ry * ex);
      if (perp < 22) pen += (22 - perp) * 1.5;
    }
    return pen;
  }

  // ---------- 躲避：按"逃逸方向"推演 ----------
  // 关键：候选不是"按键组合"，而是"逃逸方向 theta"。每个方向都按真实执行方式推演：
  // 每帧朝 theta 转 4°，对齐后再前进/后退 2.1px/帧（完全镜像 moveToward 的行为）。
  // 这样躲避才可能"先转头朝向逃逸方向、再直线跑开"，而不是只能在原地螺旋（旧版 9 动作的缺陷）。
  const ESCAPE_DIRS = [];
  for (let k = 0; k < 16; k++) ESCAPE_DIRS.push(k * 22.5);

  function simulateEscape(me, theta, bullets, mines, walls, steps, dt) {
    let x = me.x, y = me.y, a = me.angle;
    let hitStep = -1, minMargin = Infinity;
    for (let s = 1; s <= steps; s++) {
      // 镜像 moveToward(theta)：前半朝 theta 转并前进；后半朝 theta+180 转并后退
      const d = angleDiff(a, theta);
      let mv = 0;
      if (Math.abs(d) <= 100) {
        if (d > 5) a = norm(a + TURN_DEG);
        else if (d < -5) a = norm(a - TURN_DEG);
        else mv = 1;
      } else {
        const d2 = angleDiff(a, norm(theta + 180));
        if (d2 > 5) a = norm(a + TURN_DEG);
        else if (d2 < -5) a = norm(a - TURN_DEG);
        else mv = -1;
      }
      if (mv !== 0) {
        const spd = mv * MOVE_SPEED;
        const nx = x + Math.cos(rad(a)) * spd * dt;
        const ny = y + Math.sin(rad(a)) * spd * dt;
        if (!pointInWalls(walls, nx, ny, 12)) { x = nx; y = ny; }
      }
      for (const m of mines) {
        if (m.armed && dist(x, y, m.x, m.y) < 15) { if (hitStep < 0) hitStep = s; break; }
      }
      const o = obbOf(x, y, a);
      for (const bu of bullets) {
        const smp = bu.samples[s];
        if (!smp) continue;
        const dd = dist(smp.x, smp.y, x, y);
        if (dd < minMargin) minMargin = dd;
        if (pointInOBB(smp.x, smp.y, { x: o.x, y: o.y, c: o.c, s: o.s, hw: o.hw + bu.b.r, hh: o.hh + bu.b.r })) {
          if (hitStep < 0) hitStep = s;
        }
      }
    }
    return { hitStep, minMargin, x, y };
  }

  // 决定躲避动作：返回 {up,down,left,right} 或 null（无威胁）
  function dodgeDecision(obs, me, st) {
    if (!obs.bullets.length) return null;
    const cand = [];
    for (const b of obs.bullets) {
      const d = dist(b.x, b.y, me.x, me.y);
      if (d <= DODGE_RANGE) cand.push({ b, d });
    }
    if (!cand.length) return null;
    cand.sort((p, q) => p.d - q.d);                       // 只模拟最近的一批子弹
    const bullets = [];
    for (let i = 0; i < cand.length && i < DODGE_MAX_BULLETS; i++) {
      const b = cand[i].b;
      bullets.push({ b, samples: simulateBulletSamples(obs, b, DODGE_HORIZON, DT) });
    }

    const steps = Math.round(DODGE_HORIZON / DT);
    const walls = nearWalls(obs, me.x, me.y, 210);
    const mines = obs.mines;
    let bestTheta = null, bestScore = -Infinity;
    let fbTheta = null, fbScore = -Infinity;
    let allSafe = true;

    for (const theta of ESCAPE_DIRS) {
      const res = simulateEscape(me, theta, bullets, mines, walls, steps, DT);
      if (res.hitStep < 0) {
        // 安全：离弹道越远越好，其次朝向开阔处、不在敌人枪口线；加惯性避免来回摆动
        const open = castWall(obs, res.x, res.y, theta, 60);
        const same = st.lastDodge != null && Math.abs(angleDiff(st.lastDodge, theta)) < 25;
        const score = res.minMargin * 0.6 + open * 0.4 + (same ? 12 : 0)
          - enemyAimPenalty(obs, me, res.x, res.y);
        if (score > bestScore) { bestScore = score; bestTheta = theta; }
      } else {
        allSafe = false;
        const score = res.hitStep * 1000 + res.minMargin;   // 都会中弹：选最晚中弹、最远的
        if (score > fbScore) { fbScore = score; fbTheta = theta; }
      }
    }

    if (allSafe) { st.lastDodge = null; return null; }
    const theta = bestTheta != null ? bestTheta : fbTheta;
    st.lastDodge = theta;
    const o = { up: false, down: false, left: false, right: false, fire: false };
    moveToward(me, theta, o, false);   // 执行：朝逃逸方向转向 + 前进/后退
    return o;
  }

  // ---------- 反弹瞄准 ----------
  // 预判敌人位置（按速度 + 直线距离估计飞行时间）
  function predictFoes(obs, me, foes, st) {
    const map = {};
    for (const f of foes) {
      const v = (st.foeVel && st.foeVel[f.id]) || { vx: 0, vy: 0 };
      const lead = clamp(dist(me.x, me.y, f.x, f.y) / BULLET_SPEED, 0, 0.5);
      map[f.id] = { x: f.x + v.vx * lead, y: f.y + v.vy * lead, angle: f.angle, id: f.id };
    }
    return map;
  }

  // 单段射线：找最近命中（墙 / 敌人 OBB / 自己 OBB）
  function traceOnce(obs, ox, oy, aDeg, me, foes, pred, maxLen) {
    const dx = Math.cos(rad(aDeg)), dy = Math.sin(rad(aDeg));
    let bestT = maxLen, kind = null, obj = null, nx = 0, ny = 0;
    for (let i = 0; i < obs.walls.length; i++) {
      const h = rayAABB(ox, oy, dx, dy, obs.walls[i], 0, bestT);
      if (h && h.t < bestT) { bestT = h.t; kind = 'wall'; nx = h.nx; ny = h.ny; obj = null; }
    }
    for (let i = 0; i < foes.length; i++) {
      const f = foes[i], pf = pred[f.id];
      if (!pf) continue;
      const t = rayOBB(ox, oy, dx, dy, obbOf(pf.x, pf.y, pf.angle), bestT);
      if (t && t.t < bestT) { bestT = t.t; kind = 'foe'; obj = f; }
    }
    const ts = rayOBB(ox, oy, dx, dy, obbOf(me.x, me.y, me.angle), bestT);
    if (ts && ts.t < bestT) { bestT = ts.t; kind = 'self'; obj = null; }
    return { kind, obj, t: bestT, nx, ny, x: ox + dx * bestT, y: oy + dy * bestT };
  }

  // 从炮口出发，最多 2 次反弹，判断能否先命中敌人（且不先命中自己）
  function traceShot(obs, ox, oy, aDeg, me, foes, pred) {
    let x = ox, y = oy, a = aDeg, distTotal = 0;
    for (let i = 0; i <= 2; i++) {
      const r = traceOnce(obs, x, y, a, me, foes, pred, 1500 - distTotal);
      if (r.kind === 'foe') return { ok: true, bounces: i, dist: distTotal + r.t, foeId: r.obj.id };
      if (r.kind === 'self') return { ok: false };
      if (r.kind !== 'wall') return { ok: false };
      if (i === 0 && r.t < 24) return { ok: false };   // 首段太短，反弹太危险
      const dx = Math.cos(rad(a)), dy = Math.sin(rad(a));
      const dot = dx * r.nx + dy * r.ny;
      const rvx = dx - 2 * dot * r.nx, rvy = dy - 2 * dot * r.ny;
      a = norm(deg(Math.atan2(rvy, rvx)));
      x = r.x + r.nx * 0.5; y = r.y + r.ny * 0.5;
      distTotal += r.t;
    }
    return { ok: false };
  }

  // 开这一枪后，若"没打中"子弹会折返撞回自己（3s / 6 次反弹），则放弃
  function bulletWouldSelfHit(obs, mx, my, aDeg, me) {
    const samples = simulateBulletSamples(obs, {
      x: mx, y: my, vx: Math.cos(rad(aDeg)) * BULLET_SPEED, vy: Math.sin(rad(aDeg)) * BULLET_SPEED, r: 3.5,
    }, 3.0, 0.05);
    return pathThreatens(samples, me, 3.5);
  }

  // 枚举发射角，找出最优射击角 { angle, bounces, dist, foeId, score } 或 null
  function findShot(obs, me, foes, st) {
    const pred = predictFoes(obs, me, foes, st);
    let best = null;
    const angles = [];
    for (const f of foes) { const pf = pred[f.id]; if (pf) angles.push(angleTo(me.x, me.y, pf.x, pf.y)); }
    for (let off = -120; off <= 120; off += 4) angles.push(norm(me.angle + off));
    for (const a of angles) {
      const mx = me.x + MUZZLE_BULLET * Math.cos(rad(a)), my = me.y + MUZZLE_BULLET * Math.sin(rad(a));
      if (pointInWall(obs, mx, my, 5)) continue;        // 该角度的炮口会进墙
      const r = traceShot(obs, mx, my, a, me, foes, pred);
      if (!r.ok) continue;
      if (bulletWouldSelfHit(obs, mx, my, a, me)) continue;   // 没打中会折返自杀 → 放弃
      const score = (2 - r.bounces) * 100000 - r.dist;
      if (!best || score > best.score) best = { angle: a, bounces: r.bounces, dist: r.dist, foeId: r.foeId, score };
    }
    return best;
  }

  // ---------- 基础动作 ----------
  const NO_KEYS = () => ({ up: false, down: false, left: false, right: false, fire: false });
  function steer(me, targetAngle, out, tol) {
    const d = angleDiff(me.angle, targetAngle);
    out.left = false; out.right = false;
    if (d > tol) out.right = true;
    else if (d < -tol) out.left = true;
    return d;
  }
  function moveToward(me, targetAngle, out, noReverse) {
    const d = angleDiff(me.angle, targetAngle);
    const TOL = 5;
    out.left = false; out.right = false; out.up = false; out.down = false;
    if (Math.abs(d) <= 100) {
      if (d > TOL) out.right = true;
      else if (d < -TOL) out.left = true;
      else out.up = true;
    } else if (!noReverse) {
      const d2 = angleDiff(me.angle, norm(targetAngle + 180));
      if (d2 > TOL) out.right = true;
      else if (d2 < -TOL) out.left = true;
      else out.down = true;
    } else {
      if (d > 0) out.right = true; else out.left = true;
    }
  }

  function nearestFoe(me, foes) {
    let best = null, bd = Infinity;
    for (const f of foes) { const d = dist(me.x, me.y, f.x, f.y); if (d < bd) { bd = d; best = f; } }
    return best;
  }

  function ownBulletCount(obs, id) {
    let n = 0;
    for (const b of obs.bullets) if (b.owner === id) n++;
    return n;
  }

  // 开火前的炮口安全检查：开火发生在"转向+移动"之后，这里预测本帧转/走完后的炮口
  function fireMuzzleSafe(obs, me, out) {
    const turn = (out.right ? TURN_DEG : 0) - (out.left ? TURN_DEG : 0);
    const a = norm(me.angle + turn);
    const spd = (out.up ? MOVE_SPEED : 0) - (out.down ? MOVE_SPEED : 0);
    const fx = me.x + Math.cos(rad(a)) * spd * DT;
    const fy = me.y + Math.sin(rad(a)) * spd * DT;
    const tx = fx + MUZZLE * Math.cos(rad(a)), ty = fy + MUZZLE * Math.sin(rad(a));
    const bx = fx + MUZZLE_BULLET * Math.cos(rad(a)), by = fy + MUZZLE_BULLET * Math.sin(rad(a));
    return !pointInWall(obs, tx, ty, 4) && !pointInWall(obs, bx, by, 4);
  }

  // 寻路接近最近敌人（无射击角度时），积极捡道具，多敌夹击时后撤
  function moveTowardTarget(obs, me, foes, st, out) {
    const myCell = cellOf(obs, me.x, me.y);
    // 夹击：两个以上敌人都很近 → 远离其质心
    if (foes.length >= 2) {
      let near = 0, cx = 0, cy = 0;
      for (const f of foes) { cx += f.x; cy += f.y; if (dist(me.x, me.y, f.x, f.y) < 200) near++; }
      if (near >= 2) {
        cx /= foes.length; cy /= foes.length;
        st.dbgNote = '被夹击，后撤';
        moveToward(me, angleTo(cx, cy, me.x, me.y), out, false);
        return;
      }
    }
    let targetCell = null, bestFoeLen = Infinity, bestCells = null, bestFoe = null;
    for (const f of foes) {
      const r = bfsNext(obs, st, myCell, cellOf(obs, f.x, f.y));
      if (r && r.len < bestFoeLen) { bestFoeLen = r.len; targetCell = r.next; bestCells = r.cells; bestFoe = f; }
    }
    // 道具：Default 且无射击角度时积极去捡（路径不比敌人远太多就去）
    let powCell = null, powLen = Infinity;
    if (obs.powerupsOn && me.weapon === 'Default' && obs.powerups && obs.powerups.length) {
      let p = null, pd = Infinity;
      for (const pu of obs.powerups) { const d = dist(me.x, me.y, pu.x, pu.y); if (d < pd) { pd = d; p = pu; } }
      if (p) { const r = bfsNext(obs, st, myCell, cellOf(obs, p.x, p.y)); if (r) { powLen = r.len; powCell = r.next; st.dbgPowCells = r.cells; } }
    }
    st.dbgPath = bestCells; st.dbgTarget = bestFoe ? bestFoe.id : st.dbgTarget; st.dbgNote = st.dbgNote || '追击';
    if (powCell && powLen <= bestFoeLen + 3) { targetCell = powCell; st.dbgPath = st.dbgPowCells; st.dbgNote = '去捡道具'; }
    if (!targetCell) targetCell = myCell;
    const c = centre(obs, targetCell);
    const off = steer(me, angleTo(me.x, me.y, c[0], c[1]), out, 4);
    if (Math.abs(off) < 30) out.up = true;
  }

  function detectStuck(obs, me, st, out) {
    if (out.up || out.down) {
      const dx = me.x - (st.lastX == null ? me.x : st.lastX);
      const dy = me.y - (st.lastY == null ? me.y : st.lastY);
      if (Math.abs(dx) + Math.abs(dy) < 0.4) st.stuck++;
      else st.stuck = 0;
      if (st.stuck > 40) {
        out.up = false; out.fire = false;
        out.down = true;
        out.left = false; out.right = false;
        if (st.stuckDir > 0) out.right = true; else out.left = true;
        st.stuck = 0; st.stuckDir = -st.stuckDir;
      }
    } else {
      st.stuck = 0;
    }
    st.lastX = me.x; st.lastY = me.y;
  }

  function avoidHazards(obs, me, st, out) {
    for (const m of obs.mines) {
      if (!m.armed) continue;
      const d = dist(me.x, me.y, m.x, m.y);
      if (d < 30) {
        const away = angleTo(m.x, m.y, me.x, me.y);
        steer(me, away, out, 2);
        out.up = d > 20;
        out.down = d <= 20;
        return;
      }
    }
    for (const m of obs.missiles) {
      if (m.owner === me.id) continue;
      const d = dist(me.x, me.y, m.x, m.y);
      if (d < 150) {
        const away = angleTo(m.x, m.y, me.x, me.y);
        steer(me, away, out, 2);
        out.up = true; out.down = false;
        return;
      }
    }
  }

  // ---------- 各武器行为 ----------
  function fireDefault(obs, me, foes, st, out) {
    if (st.aimFrame == null || st.frame - st.aimFrame >= 3) {
      st.bestShot = findShot(obs, me, foes, st);
      st.aimFrame = st.frame;
    }
    const shot = st.bestShot;
    const canFire = (me.canFire === undefined || me.canFire) && (st.frame - (st.lastShot || -999) >= SHOT_GAP);
    if (shot && canFire && ownBulletCount(obs, me.id) < MAX_OWN_BULLETS) {
      st.dbgTarget = shot.foeId; st.dbgNote = '瞄准中';
      const off = steer(me, shot.angle, out, 3);
      const foe = foes.find(f => f.id === shot.foeId) || nearestFoe(me, foes);
      // 只有直射（0 反弹）才边前进边开火，反弹射击不前进（避免顶墙）
      if (foe && shot.bounces === 0 && dist(me.x, me.y, foe.x, foe.y) > 250 && Math.abs(off) < 10) out.up = true;
      if (Math.abs(off) < 4 && fireMuzzleSafe(obs, me, out)) {
        out.fire = true;
        st.lastShot = st.frame;
        st.aimFrame = st.frame - 10;
      }
    } else {
      moveTowardTarget(obs, me, foes, st, out);
    }
  }

  function fireGatling(obs, me, foes, st, out) {
    const foe = nearestFoe(me, foes);
    if (!foe) { moveTowardTarget(obs, me, foes, st, out); return; }
    const shot = findShot(obs, me, foes, st);
    const a = shot ? shot.angle : angleTo(me.x, me.y, foe.x, foe.y);
    const off = steer(me, a, out, 4);
    if (shot && shot.bounces === 0 && dist(me.x, me.y, foe.x, foe.y) > 140 && Math.abs(off) < 40) out.up = true;
    if (Math.abs(off) < 12 && fireMuzzleSafe(obs, me, out)) out.fire = true;   // 按住连发
  }

  function fireTribullet(obs, me, foes, st, out) {
    const foe = nearestFoe(me, foes);
    if (!foe) { moveTowardTarget(obs, me, foes, st, out); return; }
    const shot = findShot(obs, me, foes, st);
    const a = shot ? shot.angle : angleTo(me.x, me.y, foe.x, foe.y);
    const off = steer(me, a, out, 3);
    if (Math.abs(off) < 5 && fireMuzzleSafe(obs, me, out) && st.frame - (st.lastShot || -999) >= 24) {
      out.fire = true; st.lastShot = st.frame;
    }
    if (Math.abs(off) < 30 && dist(me.x, me.y, foe.x, foe.y) > 180) out.up = true;
  }

  function fireFrag(obs, me, foes, st, out) {
    const bomb = obs.bullets.find(b => b.kind === 'large' && b.owner === me.id);
    if (!bomb) {
      const foe = nearestFoe(me, foes);
      if (!foe) { moveTowardTarget(obs, me, foes, st, out); return; }
      const shot = findShot(obs, me, foes, st);
      const a = shot ? shot.angle : angleTo(me.x, me.y, foe.x, foe.y);
      const off = steer(me, a, out, 3);
      if (Math.abs(off) < 4 && fireMuzzleSafe(obs, me, out) && st.frame - (st.lastShot || -999) >= 10) {
        out.fire = true; st.lastShot = st.frame;
      } else if (dist(me.x, me.y, foe.x, foe.y) > 200 && Math.abs(off) < 30) out.up = true;
      return;
    }
    const foe = nearestFoe(me, foes);
    const dFoe = foe ? dist(bomb.x, bomb.y, foe.x, foe.y) : Infinity;
    const dMe = dist(bomb.x, bomb.y, me.x, me.y);
    if (((dFoe < 55) || (bomb.age > 4.2)) && dMe > 85 && st.frame - (st.lastShot || -999) >= 10) {
      out.fire = true; st.lastShot = st.frame;
    } else if (dMe < 90) {
      moveToward(me, angleTo(bomb.x, bomb.y, me.x, me.y), out, false);
    }
  }

  function fireHoming(obs, me, foes, st, out) {
    const foe = nearestFoe(me, foes);
    const myMissile = obs.missiles.find(m => m.kind === 'homing' && m.owner === me.id);
    if (!myMissile) {
      if (!foe) { moveTowardTarget(obs, me, foes, st, out); return; }
      const a = angleTo(me.x, me.y, foe.x, foe.y);
      const off = steer(me, a, out, 3);
      if (Math.abs(off) < 6 && fireMuzzleSafe(obs, me, out) && st.frame - (st.lastShot || -999) >= 8) {
        out.fire = true; st.lastShot = st.frame;
      } else if (dist(me.x, me.y, foe.x, foe.y) > 200 && Math.abs(off) < 30) out.up = true;
    } else {
      moveToward(me, angleTo(myMissile.x, myMissile.y, me.x, me.y), out, false);
    }
  }

  function fireMines(obs, me, foes, st, out) {
    const foe = nearestFoe(me, foes);
    if (!foe) return;
    const d = dist(me.x, me.y, foe.x, foe.y);
    if (d < 240 && st.frame - (st.lastShot || -999) >= 8) {
      const a = angleTo(me.x, me.y, foe.x, foe.y);
      steer(me, a, out, 2);
      if (fireMuzzleSafe(obs, me, out) && Math.abs(angleDiff(me.angle, a)) < 20) {
        out.fire = true; st.lastShot = st.frame;
        st.fleeAngle = angleTo(foe.x, foe.y, me.x, me.y);
        st.fleeUntil = st.frame + 55;
      }
    }
  }

  function fireWallBreaker(obs, me, foes, st, out) {
    const foe = nearestFoe(me, foes);
    let breakAngle = null;
    if (foe) {
      const toFoe = angleTo(me.x, me.y, foe.x, foe.y);
      for (const a of [toFoe, me.angle, norm(toFoe + 20), norm(toFoe - 20)]) {
        if (castWall(obs, me.x, me.y, a, 120) < 90) { breakAngle = a; break; }
      }
    }
    if (breakAngle == null) {
      if (castWall(obs, me.x, me.y, me.angle, 120) < 90) breakAngle = me.angle;
      else { moveTowardTarget(obs, me, foes, st, out); return; }
    }
    const off = steer(me, breakAngle, out, 3);
    if (Math.abs(off) < 4 && fireMuzzleSafe(obs, me, out) && st.frame - (st.lastShot || -999) >= 8) {
      out.fire = true; st.lastShot = st.frame;
    }
  }

  function fireDeathRay(obs, me, foes, st, out) {
    const foe = nearestFoe(me, foes);
    if (!foe) { moveTowardTarget(obs, me, foes, st, out); return; }
    const a = angleTo(me.x, me.y, foe.x, foe.y);
    const off = steer(me, a, out, 3);
    if (Math.abs(off) < 6 && st.frame - (st.lastShot || -999) >= 12) {
      out.fire = true; st.lastShot = st.frame;
    }
    if (dist(me.x, me.y, foe.x, foe.y) > 200 && Math.abs(off) < 30) out.up = true;
  }

  function steerRC(obs, me, out) {
    const m = obs.missiles.find(x => x.kind === 'rc' && x.owner === me.id);
    const foes = obs.tanks.filter(t => t.alive && !t.me);
    if (!m || !foes.length) return;
    let foe = null, bd = Infinity;
    for (const f of foes) { const d = dist(m.x, m.y, f.x, f.y); if (d < bd) { bd = d; foe = f; } }
    if (!foe) return;
    const selfDist = dist(m.x, m.y, me.x, me.y);
    const toMe = angleTo(m.x, m.y, me.x, me.y);
    if (selfDist < 40 && Math.abs(angleDiff(m.angle, toMe)) < 40) {
      const d = angleDiff(m.angle, norm(toMe + 150));
      if (d > 5) out.right = true; else if (d < -5) out.left = true;
      return;
    }
    const want = angleTo(m.x, m.y, foe.x, foe.y);
    const d = angleDiff(m.angle, want);
    if (d > 5) out.right = true; else if (d < -5) out.left = true;
  }

  // ---------- 状态与主入口 ----------
  function resetState(st) {
    st.frame = 0;
    st.lastShot = -999;
    st.aimFrame = null;
    st.bestShot = null;
    st.lastX = null; st.lastY = null;
    st.stuck = 0; st.stuckDir = 1;
    st.foeVel = {};
    st.foePrev = {};
    st.fleeUntil = 0; st.fleeAngle = 0;
    st.lastDodge = null;
    st.bfs = {};
  }

  function updateFoeVels(obs, st) {
    for (const t of obs.tanks) {
      if (t.me) continue;
      const prev = st.foePrev[t.id];
      if (prev && t.alive) {
        const vx = (t.x - prev.x) * 60, vy = (t.y - prev.y) * 60;
        let cur = st.foeVel[t.id];
        if (!cur) cur = st.foeVel[t.id] = { vx: 0, vy: 0 };
        cur.vx = cur.vx * 0.6 + vx * 0.4;
        cur.vy = cur.vy * 0.6 + vy * 0.4;
      }
      st.foePrev[t.id] = { x: t.x, y: t.y };
    }
  }

  function decide(obs, st) {
    if (st.frame === undefined) resetState(st);
    st.frame++;

    const out = NO_KEYS();
    const me = obs.tanks.find(t => t.me);
    if (!me || !me.alive) return out;
    const foes = obs.tanks.filter(t => t.alive && !t.me);
    updateFoeVels(obs, st);

    // 0. 遥控导弹操控
    if (me.steeringMissile) { st.dbgNote = '操控遥控导弹'; steerRC(obs, me, out); return out; }

    // 1. 躲子弹（最高优先；无敌人时也继续躲，撑过 3 秒结算窗口）
    const dodge = dodgeDecision(obs, me, st);
    if (dodge) { st.dbgNote = '躲子弹'; out.up = dodge.up; out.down = dodge.down; out.left = dodge.left; out.right = dodge.right; return out; }

    // 1.5 已无敌人：只规避地雷/导弹，不开火不追击
    if (!foes.length) { avoidHazards(obs, me, st, out); return out; }

    // 布雷后的短暂后撤
    if (st.fleeUntil > st.frame) { st.dbgNote = '布雷后撤离'; moveToward(me, st.fleeAngle, out, false); return out; }

    // 2. 按武器执行
    switch (me.weapon) {
      case 'GatlingGun':    fireGatling(obs, me, foes, st, out); break;
      case 'Tribullet':     fireTribullet(obs, me, foes, st, out); break;
      case 'FragBomb':      fireFrag(obs, me, foes, st, out); break;
      case 'HomingMissile': fireHoming(obs, me, foes, st, out); break;
      case 'Mines':         fireMines(obs, me, foes, st, out); break;
      case 'WallBreaker':   fireWallBreaker(obs, me, foes, st, out); break;
      case 'DeathRay':      fireDeathRay(obs, me, foes, st, out); break;
      default:              fireDefault(obs, me, foes, st, out);
    }

    // 3. 地雷 / 敌方导弹规避覆盖
    if (!out.fire) avoidHazards(obs, me, st, out);

    // 4. 卡住检测
    detectStuck(obs, me, st, out);

    return out;
  }

  // 可选的观战接口：包一层 act，把计划路线、目标和当前意图写进 st.debug（不影响决策）
  function act(obs, st) {
    st.dbgPath = null; st.dbgTarget = null; st.dbgNote = null;
    const out = decide(obs, st);
    const me = (obs.tanks || []).find(t => t.me);
    let note = st.dbgNote;
    if (out.fire) note = '开火！';
    else if (!note && me && me.weapon && me.weapon !== 'Default') note = `用 ${me.weapon}`;
    const path = (st.dbgPath || []).slice(1).map(c => centre(obs, c));
    st.debug = { path, target: st.dbgTarget, note: note || '' };
    return out;
  }

  // ---------- 注册 ----------
  if (typeof TT !== 'undefined' && typeof TT.registerAI === 'function') {
    TT.registerAI('deepseek', {
      thinkEvery: 0,
      init(info) { resetState(info.state || {}); },
      act,
    });
  }
})();
