// Example AI controller for the clone — a template for plugging in other AIs.
// Each frame act(obs, state) receives a snapshot of the round and returns the held keys
// { up, down, left, right, fire }. "fire" fires on the frame it turns true (like a key press),
// so hold it false for a frame between shots. act() may also return a Promise (e.g. an LLM call).
// Register more controllers the same way and add their <script> to index.html; they then show up
// in the Human/AI selector on the controls page, or via ?mode=2&ai=2:chaser.
(function () {
  const DEG = Math.PI / 180;
  const norm = a => ((a % 360) + 360) % 360;
  const diff = (a, b) => { let d = norm(b - a); return d > 180 ? d - 360 : d; };   // >0: turn right (clockwise)

  // segment p→q against the wall boxes (grown by pad), slab test
  function clear(obs, px, py, qx, qy, pad) {
    const dx = qx - px, dy = qy - py;
    for (const w of obs.walls) {
      let t0 = 0, t1 = 1, ok = true;
      for (const [p, d, lo, hi] of [[px, dx, w.x0 - pad, w.x1 + pad], [py, dy, w.y0 - pad, w.y1 + pad]]) {
        if (Math.abs(d) < 1e-9) { if (p < lo || p > hi) { ok = false; break; } continue; }
        let a = (lo - p) / d, b = (hi - p) / d;
        if (a > b) [a, b] = [b, a];
        t0 = Math.max(t0, a); t1 = Math.min(t1, b);
        if (t0 > t1) { ok = false; break; }
      }
      if (ok) return false;
    }
    return true;
  }

  // 9×9 cells between the 10×10 wall posts; BFS from my cell to the target's cell
  function cellOf(obs, x, y) {
    const c = v => Math.max(0, Math.min(8, Math.floor(v)));
    return [c((x - obs.origin.x) / obs.cell), c((y - obs.origin.y) / obs.cell)];
  }
  function open(obs, i, j, di, dj) {
    const g = obs.maze;
    if (di === 1) return !g[i + 1][j].includes('D');     // right wall of cell = post (i+1,j) going down
    if (di === -1) return !g[i][j].includes('D');
    if (dj === 1) return !g[i][j + 1].includes('R');     // bottom wall = post (i,j+1) going right
    return !g[i][j].includes('R');
  }
  function nextCell(obs, from, to) {
    const key = (i, j) => i * 9 + j, prev = new Map([[key(...from), null]]), q = [from];
    while (q.length) {
      const [i, j] = q.shift();
      if (i === to[0] && j === to[1]) break;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = i + di, nj = j + dj;
        if (ni < 0 || nj < 0 || ni > 8 || nj > 8 || prev.has(key(ni, nj)) || !open(obs, i, j, di, dj)) continue;
        prev.set(key(ni, nj), [i, j]); q.push([ni, nj]);
      }
    }
    let c = to, path = [];
    if (!prev.has(key(...to))) return null;
    while (c) { path.push(c); c = prev.get(key(...c)); }
    path.reverse();
    return { next: path[1] || to, len: path.length };
  }
  const centre = (obs, [i, j]) => [obs.origin.x + obs.cell * (i + 0.5), obs.origin.y + obs.cell * (j + 0.5)];

  TT.registerAI('chaser', {
    act(obs, st) {
      const me = obs.tanks.find(t => t.me);
      const out = { up: false, down: false, left: false, right: false, fire: false };
      const foes = obs.tanks.filter(t => t.alive && !t.me);
      if (!foes.length) return out;
      const steer = (ang, tol) => { const d = diff(me.angle, ang); if (d > tol) out.right = true; else if (d < -tol) out.left = true; return Math.abs(d); };

      // steering my own RC missile: home it on the nearest enemy
      if (me.steeringMissile) {
        const m = obs.missiles.find(x => x.kind === 'rc' && x.owner === me.id);
        if (m) {
          const f = foes.reduce((a, b) => Math.hypot(a.x - m.x, a.y - m.y) < Math.hypot(b.x - m.x, b.y - m.y) ? a : b);
          const d = diff(m.angle, Math.atan2(f.y - m.y, f.x - m.x) / DEG);
          if (d > 4) out.right = true; else if (d < -4) out.left = true;
        }
        return out;
      }

      const myCell = cellOf(obs, me.x, me.y);
      let best = null;
      for (const f of foes) {
        const r = nextCell(obs, myCell, cellOf(obs, f.x, f.y));
        if (r && (!best || r.len < best.r.len)) best = { f, r };
      }
      const f = best ? best.f : foes[0];
      const dist = Math.hypot(f.x - me.x, f.y - me.y);
      const canFire = me.weapon !== 'Default' || me.canFire !== false;
      if (clear(obs, me.x, me.y, f.x, f.y, 3) && dist < 400) {
        const off = steer(Math.atan2(f.y - me.y, f.x - me.x) / DEG, 3);
        if (off < 6 && canFire && !st.firedLast) out.fire = true;
        if (dist > 120 && off < 30) out.up = true;
      } else if (best) {
        const [cx, cy] = centre(obs, best.r.next);
        const off = steer(Math.atan2(cy - me.y, cx - me.x) / DEG, 4);
        if (off < 35) out.up = true;
      }
      st.firedLast = out.fire;
      return out;
    },
  });
})();
