/*
 * Grok：先不被自己的子弹打死，再抢先一发。
 * 用迷宫格子给墙段分桶，预测子弹和导弹约 1.3 秒内的反弹；有真实威胁就在可连续执行的
 * 前进、倒车、转向里选一条走得掉的路。瞄准含移动提前量、一次镜像反弹，决斗时补二次反射扫描。
 * 开火角度和炮口按“先转 4°、再移动、最后开枪”计算。近距离精准直射视为命中后子弹消失，
 * 避免敌人就在面前却因为身后的墙不敢开枪。开火后离开射线，并限制场上自己的子弹数量。
 */
(function (TT) {
  'use strict';
  if (!TT || typeof TT.registerAI !== 'function') return;
  const D = Math.PI / 180, DT = 1 / 60, HORIZON = 1.7;
  const SPEED = 195, TURN = 240;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const hypot = Math.hypot;
  const ang = (x, y) => Math.atan2(y, x) / D;
  const diff = (a, b) => ((a - b + 540) % 360 + 360) % 360 - 180;
  const dist = (a, b) => hypot(a.x - b.x, a.y - b.y);
  const empty = () => ({ up: false, down: false, left: false, right: false, fire: false });

  function shotKind(weapon) {
    if (weapon === 'FragBomb') return { speed: 127.3, r: 5, life: 5 };
    if (weapon === 'GatlingGun') return { speed: 199, r: 2, life: 5 };
    return { speed: SPEED, r: 3.5, life: 10 };
  }
  function bulletLife(b) {
    const cap = b.kind === 'small' || b.kind === 'large' ? 5 : 10;
    return Math.max(0, cap - (b.age || 0));
  }

  function hitOne(x, y, vx, vy, w, r, limit) {
    const x0 = w.x0, y0 = w.y0, x1 = w.x1, y1 = w.y1;
    if (x > x0 - r && x < x1 + r && y > y0 - r && y < y1 + r) {
      const opts = [[x - (x0 - r), -1, 0], [(x1 + r) - x, 1, 0], [y - (y0 - r), 0, -1], [(y1 + r) - y, 0, 1]];
      opts.sort((p, q) => p[0] - q[0]);
      return { t: 0, hit: true, nx: opts[0][1], ny: opts[0][2] };
    }
    let best = limit, nx = 0, ny = 0, hit = false;
    if (vx > 0) {
      const t = (x0 - r - x) / vx, py = y + vy * t;
      if (t >= 0 && t < best && py >= y0 && py <= y1) { best = t; nx = -1; ny = 0; hit = true; }
    } else if (vx < 0) {
      const t = (x1 + r - x) / vx, py = y + vy * t;
      if (t >= 0 && t < best && py >= y0 && py <= y1) { best = t; nx = 1; ny = 0; hit = true; }
    }
    if (vy > 0) {
      const t = (y0 - r - y) / vy, px = x + vx * t;
      if (t >= 0 && t < best && px >= x0 && px <= x1) { best = t; nx = 0; ny = -1; hit = true; }
    } else if (vy < 0) {
      const t = (y1 + r - y) / vy, px = x + vx * t;
      if (t >= 0 && t < best && px >= x0 && px <= x1) { best = t; nx = 0; ny = 1; hit = true; }
    }
    const vv = vx * vx + vy * vy;
    if (vv > 1e-8) {
      const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
      for (let i = 0; i < 4; i++) {
        const cx = corners[i][0], cy = corners[i][1];
        const lx = x - cx, ly = y - cy, b = lx * vx + ly * vy, c = lx * lx + ly * ly - r * r;
        const disc = b * b - vv * c;
        if (disc < 0) continue;
        const t = (-b - Math.sqrt(disc)) / vv;
        if (t < 0 || t >= best) continue;
        best = t; hit = true;
        nx = (lx + vx * t) / r; ny = (ly + vy * t) / r;
      }
    }
    return hit ? { t: best, hit: true, nx, ny } : null;
  }

  function reflect(vx, vy, nx, ny) {
    const dot = vx * nx + vy * ny;
    return [vx - 2 * dot * nx, vy - 2 * dot * ny];
  }

  function graph(obs) {
    const c = obs.cell || 72, o = obs.origin || { x: 0, y: 0 };
    const g = { c, ox: o.x, oy: o.y, round: obs.round, edges: Array.from({ length: 81 }, () => []), cache: [] };
    const maze = obs.maze || [], walls = obs.walls || [];
    g.walls = walls; g.n = walls.length;
    const has = (x, y, d) => !!(maze[x] && typeof maze[x][y] === 'string' && maze[x][y].includes(d));
    for (let k = 0; k < 81; k++) {
      const i = k % 9, j = (k / 9) | 0;
      const doors = [[1, 0, has(i + 1, j, 'D')], [-1, 0, has(i, j, 'D')], [0, 1, has(i, j + 1, 'R')], [0, -1, has(i, j, 'R')]];
      for (let n = 0; n < 4; n++) {
        const dx = doors[n][0], dy = doors[n][1], blocked = doors[n][2];
        if (i + dx < 0 || i + dx > 8 || j + dy < 0 || j + dy > 8 || blocked) continue;
        g.edges[k].push(k + dx + 9 * dy);
      }
    }
    g.near = Array.from({ length: 81 }, () => []);
    g.segs = [];
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const pad = 12;
      const i0 = clamp(Math.floor((w.x0 - pad - o.x) / c), 0, 8);
      const i1 = clamp(Math.floor((w.x1 + pad - o.x) / c), 0, 8);
      const j0 = clamp(Math.floor((w.y0 - pad - o.y) / c), 0, 8);
      const j1 = clamp(Math.floor((w.y1 + pad - o.y) / c), 0, 8);
      for (let j = j0; j <= j1; j++) for (let i2 = i0; i2 <= i1; i2++) g.near[i2 + 9 * j].push(w);
      if (w.x1 - w.x0 > 8 || w.y1 - w.y0 > 8) g.segs.push(w);
    }
    g.seen = new Uint32Array(walls.length);
    g.stamp = 1;
    g.wallIndex = new Map(walls.map((w, i) => [w, i]));
    return g;
  }

  function cellOf(p, g) {
    return clamp(Math.floor((p.x - g.ox) / g.c), 0, 8) + 9 * clamp(Math.floor((p.y - g.oy) / g.c), 0, 8);
  }
  function center(k, g) {
    const i = k % 9, j = (k / 9) | 0;
    return { x: g.ox + (i + 0.5) * g.c, y: g.oy + (j + 0.5) * g.c };
  }
  function bfs(g, start) {
    const hit = g.cache[start];
    if (hit) return hit;
    const distA = new Uint8Array(81), parent = new Int16Array(81);
    distA.fill(255); parent.fill(-1); distA[start] = 0;
    const q = [start];
    for (let h = 0; h < q.length; h++) for (const n of g.edges[q[h]]) {
      if (distA[n] !== 255) continue;
      distA[n] = distA[q[h]] + 1; parent[n] = q[h]; q.push(n);
    }
    return g.cache[start] = { dist: distA, parent };
  }
  function nextCell(g, start, end) {
    if (start === end) return start;
    const row = bfs(g, start);
    if (row.dist[end] === 255) return start;
    let c = end;
    while (row.parent[c] !== start && row.parent[c] !== -1) c = row.parent[c];
    return c;
  }
  function waypoint(from, to, g) {
    const s = cellOf(from, g), e = cellOf(to, g);
    if (s === e) return to;
    const nxt = nextCell(g, s, e), here = center(s, g);
    const horiz = nxt % 9 !== s % 9;
    if (horiz && Math.abs(from.y - here.y) > g.c * 0.5 - 16) return here;
    if (!horiz && Math.abs(from.x - here.x) > g.c * 0.5 - 16) return here;
    return center(nxt, g);
  }
  function pathOf(from, to, g) {
    const pts = [[from.x, from.y]];
    let k = cellOf(from, g), end = cellOf(to, g), guard = 0;
    while (k !== end && guard++ < 14) {
      const nxt = nextCell(g, k, end);
      if (nxt === k) break;
      const p = center(nxt, g);
      pts.push([p.x, p.y]); k = nxt;
    }
    pts.push([to.x, to.y]);
    return pts;
  }

  function rayWalls(x, y, vx, vy, limit, r, g) {
    if (limit <= 0) return { t: 0, hit: false, nx: 0, ny: 0 };
    const sp = hypot(vx, vy);
    if (sp < 1e-6) return { t: limit, hit: false, nx: 0, ny: 0 };
    let col = Math.floor((x - g.ox) / g.c), row = Math.floor((y - g.oy) / g.c);
    if (col < 0 || col > 8 || row < 0 || row > 8) {
      let best = null;
      for (let i = 0; i < g.walls.length; i++) {
        const h = hitOne(x, y, vx, vy, g.walls[i], r, best ? best.t : limit);
        if (h) best = h;
      }
      return best || { t: limit, hit: false, nx: 0, ny: 0 };
    }
    const sx = Math.sign(vx), sy = Math.sign(vy);
    let tnx = sx ? (g.ox + (col + (sx > 0 ? 1 : 0)) * g.c - x) / vx : Infinity;
    let tny = sy ? (g.oy + (row + (sy > 0 ? 1 : 0)) * g.c - y) / vy : Infinity;
    const dtx = sx ? g.c / Math.abs(vx) : Infinity, dty = sy ? g.c / Math.abs(vy) : Infinity;
    g.stamp = (g.stamp + 1) >>> 0;
    if (!g.stamp) { g.seen.fill(0); g.stamp = 1; }
    let best = null, guard = 0;
    while (guard++ < 30) {
      if (col < 0 || col > 8 || row < 0 || row > 8) break;
      const exit = Math.min(tnx, tny, limit);
      const list = g.near[col + 9 * row];
      for (let i = 0; i < list.length; i++) {
        const w = list[i], id = g.wallIndex.get(w);
        if (id == null || g.seen[id] === g.stamp) continue;
        g.seen[id] = g.stamp;
        const h = hitOne(x, y, vx, vy, w, r, best ? best.t : limit);
        if (h) best = h;
      }
      if (best && best.t <= exit + 1e-6) return best;
      if (exit >= limit - 1e-9) break;
      const stepX = tnx <= tny + 1e-9, stepY = tny <= tnx + 1e-9;
      if (stepX) { col += sx; tnx += dtx; }
      if (stepY) { row += sy; tny += dty; }
    }
    return best || { t: limit, hit: false, nx: 0, ny: 0 };
  }

  function trace(x, y, vx, vy, r, duration, g, maxBounce) {
    const parts = [];
    let time = 0;
    for (let i = 0; i <= maxBounce && time < duration - 1e-4; i++) {
      const h = rayWalls(x, y, vx, vy, duration - time, r, g);
      const seg = Math.max(0, h.t);
      parts.push({ x, y, vx, vy, t0: time, t1: time + seg, r });
      if (!h.hit || seg <= 1e-6) break;
      x += vx * seg; y += vy * seg; time += seg;
      const rv = reflect(vx, vy, h.nx, h.ny);
      vx = rv[0]; vy = rv[1];
      x += vx * 0.0015; y += vy * 0.0015; time += 0.0015;
    }
    return parts;
  }

  function circleBlocked(x, y, r, walls) {
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const dx = x - clamp(x, w.x0, w.x1), dy = y - clamp(y, w.y0, w.y1);
      if (dx * dx + dy * dy < r * r) return true;
    }
    return false;
  }
  function obbHits(x, y, a, cx, cy, hw, hh, walls) {
    const c = Math.cos(a * D), s = Math.sin(a * D);
    const ox = x + cx * c - cy * s, oy = y + cx * s + cy * c;
    const ex = Math.abs(c) * hw + Math.abs(s) * hh, ey = Math.abs(s) * hw + Math.abs(c) * hh;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      if (ox + ex < w.x0 || ox - ex > w.x1 || oy + ey < w.y0 || oy - ey > w.y1) continue;
      const dx = (w.x0 + w.x1) / 2 - ox, dy = (w.y0 + w.y1) / 2 - oy;
      const wx = (w.x1 - w.x0) / 2, wy = (w.y1 - w.y0) / 2;
      if (Math.abs(dx * c + dy * s) < hw + Math.abs(c) * wx + Math.abs(s) * wy &&
          Math.abs(-dx * s + dy * c) < hh + Math.abs(s) * wx + Math.abs(c) * wy) return true;
    }
    return false;
  }
  function bodyHits(x, y, a, walls) { return obbHits(x, y, a, -0.4, 0, 12, 9.8, walls); }
  function turretHits(x, y, a, walls) { return obbHits(x, y, a, 15, 0, 3.2, 3.6, walls); }
  function nearby(g, x, y) {
    const i = clamp(Math.floor((x - g.ox) / g.c), 0, 8), j = clamp(Math.floor((y - g.oy) / g.c), 0, 8);
    const out = [];
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const ii = i + di, jj = j + dj;
      if (ii < 0 || ii > 8 || jj < 0 || jj > 8) continue;
      const list = g.near[ii + 9 * jj];
      for (let k = 0; k < list.length; k++) out.push(list[k]);
    }
    return out;
  }

  function los(a, b, g) {
    const dx = b.x - a.x, dy = b.y - a.y, len = hypot(dx, dy);
    if (len < 1) return true;
    return !rayWalls(a.x, a.y, dx / len, dy / len, len, 2, g).hit;
  }

  function predictEnemy(e, v, t) {
    const move = Math.min(t, v.stop == null ? 0.6 : v.stop);
    return { x: e.x + v.x * move, y: e.y + v.y * move };
  }

  function closest(x, y, vx, vy, t0, t1, ex, ey, evx, evy) {
    // x/ex 都是同一时间原点上的位置，t0/t1 是相对该原点的时刻。
    const rx = x + vx * t0 - ex - evx * t0, ry = y + vy * t0 - ey - evy * t0;
    const rvx = vx - evx, rvy = vy - evy;
    const along = clamp(-(rx * rvx + ry * rvy) / (rvx * rvx + rvy * rvy || 1), 0, Math.max(0, t1 - t0));
    return { miss: hypot(rx + rvx * along, ry + rvy * along), u: t0 + along };
  }

  function tankHit(px, py, pr, tx, ty, ta) {
    const c = Math.cos(ta * D), s = Math.sin(ta * D);
    const dx = px - tx, dy = py - ty;
    const lx = dx * c + dy * s, ly = -dx * s + dy * c;
    const qx = clamp(lx, -12, 12), qy = clamp(ly, -9.7, 9.7);
    return (lx - qx) ** 2 + (ly - qy) ** 2 <= (pr + 0.8) ** 2;
  }

  function evaluate(x, y, vx, vy, r, life, enemies, vel, me, g, bounces) {
    const path = trace(x, y, vx, vy, r, life, g, bounces);
    let best = null, selfBefore = false;
    for (let i = 0; i < path.length; i++) {
      const p = path[i];
      const self = closest(p.x, p.y, p.vx, p.vy, 0, p.t1 - p.t0, me.x, me.y, 0, 0);
      if (self.miss < 13 + r && p.t0 + self.u < 0.7) selfBefore = true;
      for (let n = 0; n < enemies.length; n++) {
        const e = enemies[n], v = vel[e.id] || { x: 0, y: 0, stop: 0.5 };
        for (let phase = 0; phase < 2; phase++) {
          const lo = Math.max(p.t0, phase ? v.stop : 0), hi = Math.min(p.t1, phase ? life : v.stop);
          if (hi < lo) continue;
          const evx = phase ? 0 : v.x, evy = phase ? 0 : v.y;
          const moved = Math.min(lo, v.stop);
          const rel = closest(p.x + p.vx * (lo - p.t0), p.y + p.vy * (lo - p.t0), p.vx, p.vy, 0, hi - lo, e.x + v.x * moved, e.y + v.y * moved, evx, evy);
          const when = lo + rel.u;
          const px = p.x + p.vx * (when - p.t0), py = p.y + p.vy * (when - p.t0);
          if (!tankHit(px, py, r, e.x + v.x * Math.min(when, v.stop), e.y + v.y * Math.min(when, v.stop), e.angle || 0)) continue;
          if (selfBefore && p.t0 + self.u < when) return null;
          const score = 100 - when * 24 - i * 14 - rel.miss * 1.5;
          if (!best || score > best.score) best = { score, id: e.id, time: when, bounce: i, miss: rel.miss, path, hitT: when };
        }
      }
      if (selfBefore && (!best || p.t0 < best.time)) return null;
    }
    return best;
  }

  function muzzlePoint(x, y, a) {
    return { x: x + Math.cos(a * D) * 18.3, y: y + Math.sin(a * D) * 18.3 };
  }

  function aimAt(me, a, enemies, vel, g) {
    const kind = shotKind(me.weapon);
    if (turretHits(me.x, me.y, a, nearby(g, me.x, me.y))) return null;
    const m = muzzlePoint(me.x, me.y, a);
    if (circleBlocked(m.x, m.y, 3, nearby(g, m.x, m.y))) return null;
    const shot = evaluate(m.x, m.y, Math.cos(a * D) * kind.speed, Math.sin(a * D) * kind.speed, kind.r, Math.min(kind.life, 2.4), enemies, vel, me, g, 2);
    if (!shot) return null;
    shot.angle = a;
    shot.score -= Math.abs(diff(a, me.angle)) * 0.16;
    return shot;
  }

  function mirrorAngles(me, e, v, g) {
    const out = [];
    const lead = predictEnemy(e, v, clamp(dist(me, e) / SPEED, 0.05, 0.8));
    out.push(ang(lead.x - me.x, lead.y - me.y));
    const segs = g.segs;
    let bestD = [];
    for (let i = 0; i < segs.length; i++) {
      const w = segs[i];
      const cx = (w.x0 + w.x1) / 2, cy = (w.y0 + w.y1) / 2;
      bestD.push([hypot(cx - me.x, cy - me.y), w]);
    }
    bestD.sort((p, q) => p[0] - q[0]);
    const n = Math.min(16, bestD.length);
    for (let i = 0; i < n; i++) {
      const w = bestD[i][1];
      const horiz = w.x1 - w.x0 > w.y1 - w.y0;
      if (horiz) {
        const plane = me.y < w.y0 ? w.y0 - 4 : w.y1 + 4;
        const iy = 2 * plane - lead.y;
        const a = ang(lead.x - me.x, iy - me.y);
        const vx = Math.cos(a * D), vy = Math.sin(a * D);
        if (Math.abs(vy) < 1e-4) continue;
        const t = (plane - me.y) / vy;
        const hx = me.x + vx * t;
        if (t > 0.04 && t < 2.2 && hx > w.x0 - 2 && hx < w.x1 + 2) out.push(a);
      } else {
        const plane = me.x < w.x0 ? w.x0 - 4 : w.x1 + 4;
        const ix = 2 * plane - lead.x;
        const a = ang(ix - me.x, lead.y - me.y);
        const vx = Math.cos(a * D), vy = Math.sin(a * D);
        if (Math.abs(vx) < 1e-4) continue;
        const t = (plane - me.x) / vx;
        const hy = me.y + vy * t;
        if (t > 0.04 && t < 2.2 && hy > w.y0 - 2 && hy < w.y1 + 2) out.push(a);
      }
    }
    return out;
  }

  function threats(obs, me, enemies, g) {
    const list = [];
    const bullets = obs.bullets || [];
    for (let i = 0; i < bullets.length; i++) {
      const b = bullets[i];
      const sp = hypot(b.vx, b.vy);
      if (sp < 1 || dist(b, me) > sp * HORIZON + 70) continue;
      list.push(...trace(b.x, b.y, b.vx, b.vy, b.r || 3.5, Math.min(HORIZON, bulletLife(b)), g, 7));
    }
    const missiles = obs.missiles || [];
    for (let i = 0; i < missiles.length; i++) {
      const m = missiles[i];
      if (m.homing) {
        let x = m.x, y = m.y, spd = m.speed || 120;
        for (let t = 0; t < HORIZON; t += 0.15) {
          let target = me, bd = dist(m, me);
          for (let n = 0; n < enemies.length; n++) {
            const d = hypot(enemies[n].x - x, enemies[n].y - y);
            if (d < bd) { bd = d; target = enemies[n]; }
          }
          const wp = waypoint({ x, y }, target, g);
          const a = Math.atan2(wp.y - y, wp.x - x);
          spd = Math.min(170, spd + 500 * 0.15);
          const vx = Math.cos(a) * spd, vy = Math.sin(a) * spd;
          list.push({ x, y, vx, vy, t0: t, t1: t + 0.15, r: 5 });
          x += vx * 0.15; y += vy * 0.15;
        }
      } else {
        const a = (m.angle || 0) * D, sp = m.speed || 150;
        list.push(...trace(m.x, m.y, Math.cos(a) * sp, Math.sin(a) * sp, 5, HORIZON, g, 6));
      }
    }
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i];
      if (!e.canFire || e.weapon === 'Mines' || e.weapon === 'WallBreaker') continue;
      const dx = me.x - e.x, dy = me.y - e.y, d = hypot(dx, dy);
      if (d > 240 || d < 1) continue;
      const err = Math.abs(diff(e.angle, ang(dx, dy)));
      if (err > 22) continue;
      if (!los(e, me, g)) continue;
      const a = e.angle * D;
      const weight = err < 8 ? 0.55 : 0.2;
      list.push({ x: e.x + 18 * Math.cos(a), y: e.y + 18 * Math.sin(a), vx: SPEED * Math.cos(a), vy: SPEED * Math.sin(a), r: 3.5, t0: 0.06, t1: 0.06 + (d + 30) / SPEED, speculative: weight });
    }
    return list;
  }

  function urgentHit(me, tracks) {
    let best = null;
    for (let i = 0; i < tracks.length; i++) {
      const p = tracks[i];
      if (p.speculative) continue;
      const span = Math.max(0, p.t1 - p.t0);
      const rel = closest(p.x, p.y, p.vx, p.vy, 0, Math.min(0.62, span), me.x, me.y, 0, 0);
      const when = p.t0 + rel.u;
      if (when > 0.62 || rel.miss > 20) continue;
      if (!best || when < best.when) best = { when, p, miss: rel.miss };
    }
    return best;
  }

  function escapeAngle(me, hit) {
    const p = hit.p;
    const sp = hypot(p.vx, p.vy) || 1;
    const px = -p.vy / sp, py = p.vx / sp;
    const bx = p.x, by = p.y;
    const side = Math.sign((me.x - bx) * px + (me.y - by) * py) || 1;
    return ang(px * side, py * side);
  }

  function frameSpeed(me, drive, last) {
    if (!drive) return 0;
    if (last && last !== drive) return drive * 200 * DT;
    if (last === drive) return clamp((me.speed || 0) + drive * 200 * DT, -125, 125);
    return drive * 125;
  }

  function chooseMove(me, goal, aim, tracks, obs, state, g) {
    const acts = [[1, -1], [1, 0], [1, 1], [-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 0], [0, 1]];
    const step = 0.08, steps = 15;
    const buckets = Array.from({ length: steps }, () => []);
    for (let i = 0; i < tracks.length; i++) {
      const p = tracks[i];
      const a = Math.max(0, Math.floor(p.t0 / step)), b = Math.min(steps - 1, Math.floor(p.t1 / step));
      for (let k = a; k <= b; k++) buckets[k].push(p);
    }
    const mines = obs.mines || [];
    let best = null;
    for (let n = 0; n < acts.length; n++) {
      const drive = acts[n][0], turn = acts[n][1];
      let x = me.x, y = me.y, a = me.angle, risk = 0, hard = 0;
      let speed = frameSpeed(me, drive, state.lastDrive);
      for (let k = 0; k < steps; k++) {
        const t0 = k * step;
        a += turn * TURN * step;
        const c = Math.cos(a * D), s = Math.sin(a * D);
        let nx = x + c * speed * step, ny = y + s * speed * step;
        if (bodyHits(nx, ny, a, nearby(g, nx, ny))) { nx = x; ny = y; speed *= 0.1; hard += 4000; }
        else speed = clamp(speed + drive * 200 * step, -125, 125);
        const vx = (nx - x) / step, vy = (ny - y) / step;
        const bucket = buckets[k];
        for (let i = 0; i < bucket.length; i++) {
          const p = bucket[i];
          const lo = Math.max(t0, p.t0), hi = Math.min(t0 + step, p.t1);
          if (hi < lo) continue;
          const rel = closest(p.x, p.y, p.vx, p.vy, lo - p.t0, hi - p.t0, x + vx * (p.t0 - t0), y + vy * (p.t0 - t0), vx, vy);
          const px = p.x + p.vx * rel.u, py = p.y + p.vy * rel.u;
          const sx = x + vx * (p.t0 + rel.u - t0), sy = y + vy * (p.t0 + rel.u - t0);
          const hit = tankHit(px, py, (p.r || 3.5) + 3.5, sx, sy, a);
          const gap = rel.miss - 16 - (p.r || 3.5);
          const w = p.speculative || 0;
          const scale = w ? w : 1;
          if (hit) risk += scale * 22000 / ((0.16 + lo) * (0.16 + lo));
          else if (gap < 18) risk += scale * (18 - gap) * 46 / (0.22 + lo);
        }
        for (let i = 0; i < mines.length; i++) {
          const m = mines[i];
          if (!m.armed && m.owner === me.id) continue;
          if (hypot(nx - m.x, ny - m.y) < 30) risk += 8000 / (0.4 + t0);
        }
        x = nx; y = ny;
      }
      let score = -risk - hard - hypot(x - goal.x, y - goal.y) * 0.55;
      if (aim != null) score -= Math.abs(diff(aim, a)) * 0.22;
      if (drive === 0) score -= 10;
      if (state.lastDrive === drive && state.lastTurn === turn) score += 18;
      if (state.lastDrive && drive && drive !== state.lastDrive) score -= 3600;
      if (state.lastTurn && turn === -state.lastTurn) score -= 80;
      if (state.escape != null) {
        const ex = Math.cos(state.escape * D), ey = Math.sin(state.escape * D);
        score += ((x - me.x) * ex + (y - me.y) * ey) * 1.4;
      }
      if (state.stuck > 0.45 && drive === -1) score += 30;
      if (!best || score > best.score) best = { drive, turn, score, risk };
    }
    return best || { drive: 0, turn: 0, score: 0, risk: 0 };
  }

  function futureSelfHit(me, a, drive, last, goal, g, path, hitT) {
    let x = me.x, y = me.y, heading = me.angle;
    let speed = frameSpeed(me, drive, last);
    const dest = goal || me;
    const steps = Math.min(46, Math.ceil(hitT / 0.08));
    for (let i = 0; i < steps; i++) {
      const t = i * 0.08, t1 = t + 0.08;
      if (t >= hitT) return false;
      const wp = waypoint({ x, y }, dest, g);
      const want = ang(wp.x - x, wp.y - y);
      const back = Math.abs(diff(want, heading)) > 100;
      const delta = diff(want + (back ? 180 : 0), heading);
      const dv = i < 2 ? drive : Math.abs(delta) > 35 ? 0 : back ? -1 : 1;
      heading += i < 2 ? (a - me.angle) : clamp(delta, -TURN * 0.08, TURN * 0.08);
      const c = Math.cos(heading * D), s = Math.sin(heading * D);
      let nx = x + c * speed * 0.08, ny = y + s * speed * 0.08;
      if (bodyHits(nx, ny, heading, nearby(g, nx, ny))) { nx = x; ny = y; speed = 0; }
      else speed = clamp(speed + dv * 200 * 0.08, -125, 125);
      const vx = (nx - x) / 0.08, vy = (ny - y) / 0.08;
      for (let j = 0; j < path.length; j++) {
        const p = path[j];
        if (p.t1 < t || p.t0 > t1 || p.t0 >= hitT) continue;
        const lo = Math.max(t, p.t0), hi = Math.min(t1, p.t1, hitT);
        if (hi < lo) continue;
        const rel = closest(p.x, p.y, p.vx, p.vy, lo - p.t0, hi - p.t0, x + vx * (p.t0 - t), y + vy * (p.t0 - t), vx, vy);
        const px = p.x + p.vx * rel.u, py = p.y + p.vy * rel.u;
        const sx = x + vx * (p.t0 + rel.u - t), sy = y + vy * (p.t0 + rel.u - t);
        if (tankHit(px, py, p.r, sx, sy, heading)) return true;
      }
      x = nx; y = ny;
    }
    return false;
  }

  function removable(w, g) {
    const horiz = w.x1 - w.x0 > w.y1 - w.y0;
    if (horiz) return w.y0 > g.oy + 4 && w.y1 < g.oy + 9 * g.c - 4;
    return w.x0 > g.ox + 4 && w.x1 < g.ox + 9 * g.c - 4;
  }
  function firstSeg(x, y, a, g) {
    const vx = Math.cos(a * D), vy = Math.sin(a * D);
    let best = null, bt = 900;
    for (let i = 0; i < g.segs.length; i++) {
      const h = hitOne(x, y, vx, vy, g.segs[i], 1, bt);
      if (h && h.t < bt) { bt = h.t; best = g.segs[i]; }
    }
    return best;
  }

  TT.registerAI('grok', {
    thinkEvery: 0,
    init(info) { if (info && info.state) info.state.booted = false; },
    act(obs, state) {
      const out = empty();
      if (!obs || !state) return out;
      const tanks = obs.tanks || [];
      const me = tanks.find(t => t.id === obs.me);
      if (!me || !me.alive) return out;
      if (!state.booted || state.round !== obs.round) {
        state.booted = true; state.round = obs.round; state.frame = 0; state.hist = {};
        state.held = false; state.lastDrive = 0; state.lastTurn = 0; state.aim = null;
        state.stuck = 0; state.shotFrame = -999; state.g = null; state.peel = 0; state.note = '';
        state.flank = 0; state.escape = null;
      }
      state.frame++;
      const now = state.frame * DT;
      const walls = obs.walls || [];
      if (!state.g || state.g.n !== walls.length || state.g.c !== (obs.cell || 72)) state.g = graph(obs);
      const g = state.g;
      const enemies = [];
      for (let i = 0; i < tanks.length; i++) if (tanks[i].alive && tanks[i].id !== me.id) enemies.push(tanks[i]);
      const vel = {};
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i], old = state.hist[e.id];
        const v = old ? { x: clamp((e.x - old.x) / DT, -125, 125), y: clamp((e.y - old.y) / DT, -125, 125) } : { x: 0, y: 0 };
        const sp = hypot(v.x, v.y);
        v.stop = sp < 1 ? 0 : rayWalls(e.x, e.y, v.x, v.y, 0.7, 12, g).t;
        vel[e.id] = v;
        state.hist[e.id] = { x: e.x, y: e.y };
      }
      if (state.pos && state.lastDrive && dist(me, state.pos) < 0.35) state.stuck += DT;
      else state.stuck = Math.max(0, (state.stuck || 0) - DT * 2);
      state.pos = { x: me.x, y: me.y };

      if (me.steeringMissile) {
        const missile = (obs.missiles || []).find(m => m.owner === me.id && m.kind === 'rc');
        let target = enemies[0] || null;
        for (let i = 1; i < enemies.length; i++) if (!target || dist(missile || me, enemies[i]) < dist(missile || me, target)) target = enemies[i];
        if (missile && target) {
          let wp = waypoint(missile, target, g);
          const board = obs.board;
          if (board) {
            const margin = 36;
            if (missile.x < board.x0 + margin || missile.x > board.x1 - margin || missile.y < board.y0 + margin || missile.y > board.y1 - margin) {
              wp = { x: (board.x0 + board.x1) / 2, y: (board.y0 + board.y1) / 2 };
            }
          }
          const d = diff(ang(wp.x - missile.x, wp.y - missile.y), missile.angle);
          out.left = d < -2; out.right = d > 2;
          state.debug = { target: target.id, note: '遥控导弹', path: pathOf(missile, target, g) };
        }
        state.held = false; state.lastDrive = 0; state.lastTurn = out.right ? 1 : out.left ? -1 : 0;
        return out;
      }

      let target = null, bestD = Infinity;
      for (let i = 0; i < enemies.length; i++) {
        const e = enemies[i];
        const steps = bfs(g, cellOf(me, g)).dist[cellOf(e, g)];
        const facing = Math.abs(diff(e.angle, ang(me.x - e.x, me.y - e.y)));
        const see = dist(me, e) < 320 && los(e, me, g);
        const d = (steps === 255 ? 40 : steps) * g.c + dist(me, e) * 0.25 - (see && facing < 30 ? 80 : 0);
        if (d < bestD) { bestD = d; target = e; }
      }
      let pickup = null;
      if (me.weapon === 'Default' && obs.powerupsOn) {
        const weight = { DeathRay: 180, GatlingGun: 70, Tribullet: 64, FragBomb: 48, HomingMissile: 36, RCMissile: 30, Mines: 24, WallBreaker: 20 };
        const steps = bfs(g, cellOf(me, g)).dist;
        for (const p of obs.powerups || []) {
          const bonus = weight[p.weapon] || 0;
          if (!bonus) continue;
          const k = cellOf(p, g);
          if (steps[k] === 255 || steps[k] > bonus / 18) continue;
          if (!pickup || bonus - steps[k] * 8 > pickup.score) pickup = { p, score: bonus - steps[k] * 8 };
        }
      }
      const chase = target || me;
      const dest = pickup && (!target || pickup.score > 40) ? pickup.p : chase;
      let goal = waypoint(me, dest, g);
      if (target && dest === chase && los(me, target, g)) {
        const facing = Math.abs(diff(target.angle, ang(me.x - target.x, me.y - target.y)));
        if (facing < 32 && dist(me, target) > 90) {
          if (!state.flank) state.flank = Math.random() < 0.5 ? 1 : -1;
          const dx = goal.x - me.x, dy = goal.y - me.y;
          const len = hypot(dx, dy) || 1;
          const alt = { x: goal.x - dy / len * 40 * state.flank, y: goal.y + dx / len * 40 * state.flank };
          if (!bodyHits(alt.x, alt.y, me.angle, nearby(g, alt.x, alt.y))) goal = alt;
        } else if (facing > 50) state.flank = 0;
      }
      const multi = enemies.length > 1;

      if (state.frame % 4 === 1 || !state.aim) {
        let best = null;
        const consider = a => {
          const shot = aimAt(me, a, enemies, vel, g);
          if (shot && (!best || shot.score > best.score)) best = shot;
        };
        consider(me.angle);
        for (let i = 0; i < enemies.length; i++) {
          const angles = mirrorAngles(me, enemies[i], vel[enemies[i].id], g);
          for (let j = 0; j < angles.length; j++) consider(angles[j]);
        }
        if (!multi && target && state.frame % 8 === 1) {
          for (let a = 0; a < 360; a += 10) consider(me.angle + a);
        }
        state.aim = best;
      }
      let aiming = state.aim && state.aim.score > 8 ? state.aim.angle : null;
      if (target && dist(me, target) < 300 && los(me, target, g)) {
        const v = vel[target.id], leadT = clamp(dist(me, target) / SPEED, 0, v.stop || 0);
        aiming = ang(target.x + v.x * leadT - me.x, target.y + v.y * leadT - me.y);
      }

      const tracks = threats(obs, me, enemies, g);
      const realTracks = [];
      for (let i = 0; i < tracks.length; i++) if (!tracks[i].speculative) realTracks.push(tracks[i]);
      const urgent = urgentHit(me, realTracks);
      state.escape = urgent ? escapeAngle(me, urgent) : null;
      let lethal = !!urgent;
      let desired = ang(goal.x - me.x, goal.y - me.y), drive = 1;
      const faceErr = Math.abs(diff(desired, me.angle));
      if (faceErr > 75 && !realTracks.length) drive = 0;
      if (aiming != null && !urgent && !realTracks.length) {
        desired = aiming;
        const err = Math.abs(diff(aiming, me.angle));
        drive = err > 55 ? 0 : 1;
      }
      if (state.peel > 0 && !realTracks.length) { drive = state.peelDir || -1; state.peel--; }
      else if (state.peel > 0) state.peel--;
      if (state.stuck > 0.5 && !realTracks.length) { desired = me.angle + 140; drive = -1; }
      let move = { drive, turn: Math.abs(diff(desired, me.angle)) > 2 ? Math.sign(diff(desired, me.angle)) : 0, risk: 0 };
      const dodge = realTracks.length > 0 || state.stuck > 0.5 || (obs.mines || []).some(m => m.armed && dist(me, m) < 70);
      if (dodge) {
        const dodgeGoal = urgent
          ? { x: me.x + Math.cos(state.escape * D) * 90, y: me.y + Math.sin(state.escape * D) * 90 }
          : goal;
        move = chooseMove(me, dodgeGoal, urgent ? null : aiming, realTracks, obs, state, g);
        if (move.risk > 700) lethal = true;
      }
      if (!urgent && aiming != null) {
        const err = diff(aiming, me.angle);
        if (Math.abs(err) > 3) move.turn = Math.sign(err);
      }
      const nextA = me.angle + move.turn * 4;
      const spd = frameSpeed(me, move.drive, state.lastDrive);
      let nx = me.x + Math.cos(nextA * D) * spd * DT, ny = me.y + Math.sin(nextA * D) * spd * DT;
      if (bodyHits(nx, ny, nextA, nearby(g, nx, ny))) { nx = me.x; ny = me.y; }
      const pose = { x: nx, y: ny, angle: nextA, weapon: me.weapon };
      const muzzleBad = turretHits(nx, ny, nextA, nearby(g, nx, ny));
      if (muzzleBad && move.drive >= 0) { move.drive = -1; drive = -1; }

      const weapon = me.weapon || 'Default';
      let fire = false, note = pickup ? '去捡道具' : '接近敌人';
      const own = (obs.bullets || []).filter(b => b.owner === me.id);
      const ready = !state.held && (weapon !== 'Default' || me.canFire !== false);
      const actual = enemies.length ? aimAt(pose, nextA, enemies, vel, g) : null;
      if (actual && ready && !muzzleBad) {
        const confident = actual.bounce === 0 && actual.time <= 0.42 && actual.miss <= 6;
        const cap = confident ? 6 : multi ? 2 : 4;
        const kind = shotKind(weapon === 'GatlingGun' ? 'Default' : weapon);
        const m = muzzlePoint(nx, ny, nextA);
        const horizon = confident ? actual.time : Math.min(kind.life, 3.6);
        const path = trace(m.x, m.y, Math.cos(nextA * D) * kind.speed, Math.sin(nextA * D) * kind.speed, kind.r, horizon + 0.02, g, 6);
        let returns = futureSelfHit(pose, nextA, move.drive, state.lastDrive, dest, g, path, horizon);
        if (confident) returns = false;
        const bounceOk = actual.bounce === 0 || (actual.bounce === 1 && actual.time < 0.9 && actual.miss < 6);
        const safeEnough = actual.bounce === 0 && actual.time < 0.55 ? (move.risk || 0) < 12000 : (move.risk || 0) < 2500;
        if (!returns && !urgent && bounceOk && own.length < cap && safeEnough) {
          fire = true;
          note = actual.bounce ? '反弹瞄准' : '直射';
        }
      }
      if (weapon === 'DeathRay') {
        const foe = target;
        if (foe) {
          const v = vel[foe.id];
          desired = ang(foe.x + v.x * 0.12 - me.x, foe.y + v.y * 0.12 - me.y);
          move.turn = Math.abs(diff(desired, me.angle)) > 2 ? Math.sign(diff(desired, me.angle)) : 0;
        }
        fire = ready && !!foe && Math.abs(diff(desired, me.angle)) < 16 && !muzzleBad && !lethal;
        if (state.rayAt && now - state.rayAt < 1.6) fire = ready && now - state.rayAt > 0.05 && now - state.rayAt < 0.12;
        note = '死亡射线';
      } else if (weapon === 'WallBreaker') {
        const seg = firstSeg(me.x, me.y, nextA, g);
        fire = ready && !!seg && removable(seg, g) && !muzzleBad;
        if (!fire && ready && state.frame > 40) fire = !muzzleBad;
        note = '拆墙';
      } else if (weapon === 'Mines') {
        fire = ready && move.drive !== 0 && (!target || dist(me, target) > 70) && !muzzleBad;
        note = '布雷';
      } else if (weapon === 'GatlingGun') {
        const aligned = actual && actual.bounce === 0 && actual.time < 1.1 && Math.abs(diff(actual.angle, nextA)) < 8;
        let sides = true;
        if (aligned) {
          for (const off of [-10, 10]) {
            const aa = (nextA + off) * D;
            const m = muzzlePoint(nx, ny, nextA);
            const path = trace(m.x, m.y, Math.cos(aa) * 199, Math.sin(aa) * 199, 2, 0.45, g, 2);
            if (futureSelfHit(pose, nextA, move.drive, state.lastDrive, dest, g, path, 0.45)) sides = false;
          }
        }
        fire = !!(aligned && sides && !muzzleBad && move.risk < 8000);
        note = '加特林';
      } else if (weapon === 'HomingMissile') {
        fire = fire && !!target && dist(me, target) > 40 && move.drive <= 0;
        if (fire) state.peel = 20, state.peelDir = -1;
        note = '追踪导弹，准备拉开';
      } else if (weapon === 'RCMissile') {
        fire = fire && !lethal;
        note = '发射遥控导弹';
      } else if (weapon === 'FragBomb') {
        const bomb = own.find(b => b.kind === 'large');
        if (bomb) {
          const nearFoe = enemies.some(e => dist(e, bomb) < 78);
          fire = ready && nearFoe && dist(me, bomb) > 125;
          note = '等破片引爆';
        } else fire = fire && ready;
      } else if (weapon === 'Tribullet') {
        fire = fire && [-10, 10].every(off => {
          const aa = (nextA + off) * D, m = muzzlePoint(nx, ny, nextA);
          const path = trace(m.x, m.y, Math.cos(aa) * SPEED, Math.sin(aa) * SPEED, 3.5, 0.5, g, 2);
          return !futureSelfHit(pose, nextA, move.drive, state.lastDrive, dest, g, path, 0.5);
        });
        note = '三连发';
      }
      if (fire && weapon !== 'GatlingGun' && weapon !== 'DeathRay') {
        state.shotFrame = state.frame; state.peel = state.peel || 8; state.peelDir = move.drive > 0 ? -1 : 1;
      }
      if (fire && weapon === 'DeathRay' && !state.rayAt) state.rayAt = now;
      if (weapon !== 'DeathRay') state.rayAt = 0;

      out.up = move.drive === 1; out.down = move.drive === -1;
      out.left = move.turn === -1; out.right = move.turn === 1;
      out.fire = !!fire;
      if (lethal) note = '躲避子弹';
      state.held = !!fire; state.lastDrive = move.drive; state.lastTurn = move.turn;
      state.debug = {
        path: pathOf(me, dest, g),
        target: (actual && actual.id) || (target && target.id) || 0,
        note
      };
      return out;
    }
  });
})(typeof TT !== 'undefined' ? TT : globalThis.TT);
