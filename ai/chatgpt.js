/*
 * 本轮把避弹延长到 3.6 秒、最多追踪 48 次反弹；真实弹道优先，瞄准时主动离开敌方炮线。
 * 破片引爆检查 400px 射程与掩体，并记住爆炸危险区；死亡射线按穿墙追踪路径检查自身和后续移动。
 * 固定候选数与模拟步数，不使用墙钟预算；兼容动态地图尺寸、旧快照及 2–6 辆坦克。
 */
(function () {
  'use strict';
  const D = Math.PI / 180, STEP = 0.075, HORIZON = 3.6, MOVE_STEPS = 48;
  const MUZZLE = { Default: 18.3, Tribullet: 18.3, GatlingGun: 16.8, FragBomb: 18.9, HomingMissile: 19.2, RCMissile: 22.7 };
  // 勇气参数（后加，用户要求"别当怯战蜥蜴"）：
  // 只在 ≥3 个敌人时才找掩体；超过 IDLE_HUNT 秒没开枪就放弃掩体直接追猎；
  // 掩体选在离最近敌人约 STRIKE 格的位置（打得到），而不是越远越好。
  const BRAVE = { guardMinEnemies: 2, IDLE_HUNT: 4, STRIKE: 4 };   // 回调过一次：太猛死得多
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const diff = (a, b) => ((a - b + 540) % 360 + 360) % 360 - 180;
  const angle = (x, y) => Math.atan2(y, x) / D;
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const empty = () => ({ up: false, down: false, left: false, right: false, fire: false });

  // 射线与扩张墙矩形相交；返回首次接触及反射轴。
  function scanWalls(x, y, vx, vy, limit, radius, walls, result) {
    let best = limit, axis = 0, nx = 0, ny = 0;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      let lo = -Infinity, hi = Infinity, ax = 0;
      if (Math.abs(vx) < 1e-9) {
        if (x < w.x0 - radius || x > w.x1 + radius) continue;
      } else {
        let a = (w.x0 - radius - x) / vx, b = (w.x1 + radius - x) / vx;
        if (a > b) { const z = a; a = b; b = z; }
        if (a > lo) { lo = a; ax = 1; }
        hi = Math.min(hi, b);
      }
      if (Math.abs(vy) < 1e-9) {
        if (y < w.y0 - radius || y > w.y1 + radius) continue;
      } else {
        let a = (w.y0 - radius - y) / vy, b = (w.y1 + radius - y) / vy;
        if (a > b) { const z = a; a = b; b = z; }
        if (a > lo) { lo = a; ax = 2; }
        hi = Math.min(hi, b);
      }
      if (hi < Math.max(0,lo) || lo >= best) continue;
      const entry = Math.max(0,lo), px=x+vx*entry, py=y+vy*entry;
      const cx=clamp(px,w.x0,w.x1), cy=clamp(py,w.y0,w.y1);
      if (px!==cx && py!==cy) {
        // 墙柱拐角的法线随碰撞点变化，不能直接翻转速度分量。
        const dx=x-cx,dy=y-cy,qa=vx*vx+vy*vy,qb=dx*vx+dy*vy;
        const disc=qb*qb-qa*(dx*dx+dy*dy-radius*radius);
        if (disc<0 || qb>=0 || !qa) continue;
        const t=(-qb-Math.sqrt(disc))/qa;
        if (t< -0.00001 || t>=best || t>hi) continue;
        best=Math.max(0,t); axis=3;
        nx=(dx+vx*t)/radius; ny=(dy+vy*t)/radius;
      } else if (lo >= -0.00001) {
        best=Math.max(0,lo); axis=ax;
      }
    }
    if (!result) return {t:best,axis,nx,ny};
    result.t=best;result.axis=axis;result.nx=nx;result.ny=ny;return result;
  }

  // 射线按穿过格子的顺序走，只在当前格附近的墙中求精确接触点。
  function hitWall(x,y,vx,vy,limit,radius,walls) {
    const g=walls.grid;
    if (!g) return scanWalls(x,y,vx,vy,limit,radius,walls);
    let col=Math.floor((x-g.ox)/g.c), row=Math.floor((y-g.oy)/g.c);
    if(col<0 || col>=g.cols || row<0 || row>=g.rows) return scanWalls(x,y,vx,vy,limit,radius,walls);
    const sx=Math.sign(vx), sy=Math.sign(vy);
    let tx=sx?(g.ox+(col+(sx>0?1:0))*g.c-x)/vx:Infinity;
    let ty=sy?(g.oy+(row+(sy>0?1:0))*g.c-y)/vy:Infinity;
    const dx=sx?g.c/Math.abs(vx):Infinity, dy=sy?g.c/Math.abs(vy):Infinity;
    while(col>=0 && col<g.cols && row>=0 && row<g.rows){
      const end=Math.min(tx,ty,limit);
      const h=scanWalls(x,y,vx,vy,Math.min(limit,end+1e-9),radius,g.near[col+g.cols*row],g.hit);
      if(h.axis || end>=limit)return h;
      const crossX=tx<=ty, crossY=ty<=tx;
      if(crossX){col+=sx;tx+=dx;}
      if(crossY){row+=sy;ty+=dy;}
    }
    return scanWalls(x,y,vx,vy,limit,radius,walls);
  }

  function trace(x, y, vx, vy, r, duration, walls, maxBounce) {
    const parts = [];
    let time = 0;
    for (let i = 0; i <= maxBounce && time < duration; i++) {
      const h = hitWall(x, y, vx, vy, duration - time, r, walls);
      parts.push({ x, y, vx, vy, t0: time, t1: time + h.t, r });
      x += vx * h.t; y += vy * h.t; time += h.t;
      if (!h.axis) break;
      if (h.axis === 1) vx = -vx;
      else if (h.axis === 2) vy = -vy;
      else { const dot=vx*h.nx+vy*h.ny; vx-=2*dot*h.nx; vy-=2*dot*h.ny; }
      x += vx * 0.0001; y += vy * 0.0001; time += 0.0001;
    }
    return parts;
  }

  function clear(x, y, r, walls) {
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i];
      const dx = x - clamp(x, w.x0, w.x1), dy = y - clamp(y, w.y0, w.y1);
      if (dx * dx + dy * dy < r * r) return false;
    }
    return true;
  }

  function bodyClear(x, y, a, walls) {
    const c = Math.cos(a * D), s = Math.sin(a * D);
    const ex = Math.abs(c) * 12 + Math.abs(s) * 9.7;
    const ey = Math.abs(s) * 12 + Math.abs(c) * 9.7;
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i], wx = (w.x1 - w.x0) / 2, wy = (w.y1 - w.y0) / 2;
      const dx = (w.x0 + w.x1) / 2 - x, dy = (w.y0 + w.y1) / 2 - y;
      if (Math.abs(dx) >= wx + ex || Math.abs(dy) >= wy + ey) continue;
      if (Math.abs(dx * c + dy * s) >= 12 + Math.abs(c) * wx + Math.abs(s) * wy) continue;
      if (Math.abs(-dx * s + dy * c) >= 9.7 + Math.abs(s) * wx + Math.abs(c) * wy) continue;
      return false;
    }
    return true;
  }

  function cellOf(p, g) {
    return clamp(Math.floor((p.x - g.ox) / g.c), 0, g.cols - 1) + g.cols * clamp(Math.floor((p.y - g.oy) / g.c), 0, g.rows - 1);
  }
  function center(k, g) { return { x: g.ox + (k % g.cols + 0.5) * g.c, y: g.oy + (Math.floor(k / g.cols) + 0.5) * g.c }; }
  function graph(obs) {
    const cols = obs.cols || 9, rows = obs.rows || 9, count = cols * rows;
    const c = obs.cell || ((obs.board && (obs.board.x1-obs.board.x0-2)/cols) || 1), o = obs.origin || { x: (obs.board || {}).x0 || 0, y: (obs.board || {}).y0 || 0 };
    const g = { c, cols, rows, count, ox: o.x, oy: o.y, edges: Array.from({ length: count }, () => []) };
    const m = obs.maze || [], walls = obs.walls || [];
    const has = (x, y, d) => !!(m[x] && typeof m[x][y] === 'string' && m[x][y].includes(d));
    for (let k = 0; k < g.count; k++) {
      const x = k % g.cols, y = Math.floor(k / g.cols);
      for (const [dx, dy, blocked] of [[1, 0, has(x + 1, y, 'D')], [-1, 0, has(x, y, 'D')], [0, 1, has(x, y + 1, 'R')], [0, -1, has(x, y, 'R')]]) {
        if (x + dx < 0 || x + dx >= cols || y + dy < 0 || y + dy >= rows || blocked) continue;
        const p = center(k, g);
        if (!m.length && !clear(p.x + dx * c / 2, p.y + dy * c / 2, 13, walls)) continue;
        g.edges[k].push(k + dx + cols * dy);
      }
    }
    // 车身外接圆约 16px，把每段墙放入所有可能接触它的格子。
    g.near=Array.from({length:count},()=>[]);
    for(const w of walls){
      const left=clamp(Math.ceil((w.x0-17-g.ox)/c)-1,0,cols-1);
      const right=clamp(Math.floor((w.x1+17-g.ox)/c),0,cols-1);
      const top=clamp(Math.ceil((w.y0-17-g.oy)/c)-1,0,rows-1);
      const bottom=clamp(Math.floor((w.y1+17-g.oy)/c),0,rows-1);
      for(let j=top;j<=bottom;j++)for(let i=left;i<=right;i++)g.near[i+cols*j].push(w);
    }
    g.sight = new Int8Array(count*count);
    g.hit={};g.walls=walls.slice(); g.walls.grid=g;
    g.paths = [];
    g.wallCount = walls.length;
    return g;
  }
  function distances(start,g) {
    if (g.paths[start]) return g.paths[start];
    const dist=new Uint8Array(g.count), first=new Uint8Array(g.count), q=[start];
    dist.fill(255); dist[start]=0;
    for (let h=0;h<q.length;h++) for (const n of g.edges[q[h]]) {
      if (dist[n]!==255) continue;
      dist[n]=dist[q[h]]+1; first[n]=h===0?n:first[q[h]]; q.push(n);
    }
    return g.paths[start]={dist,first};
  }
  function visible(a,b,walls) {
    const dx=b.x-a.x,dy=b.y-a.y;
    return !hitWall(a.x,a.y,dx,dy,1,3.5,walls).axis;
  }
  function strategy(me,enemies,obs,state,target) {
    const g=state.g, here=cellOf(me,g), steps=distances(here,g).dist;
    const multi=enemies.length>1, walls=g.walls;
    const idle=state.frame/60-Math.max(state.shot,0)>BRAVE.IDLE_HUNT;   // 太久没开枪 → 出去打
    const guarding=enemies.length>=BRAVE.guardMinEnemies && !idle;
    const enemyRows=enemies.map(e=>distances(cellOf(e,g),g).dist);
    let destination=target||center(here,g), value=-Infinity, pickup=false;
    // 比较藏身点，同时考虑谁会先到、逃生出口和敌方交叉射线。
    function cellSight(k,e) {
      const other=cellOf(e,g), key=k*g.count+other;
      if(!g.sight[key]){
        const v=visible(center(k,g),center(other,g),walls)?1:-1;
        g.sight[key]=v;g.sight[other*g.count+k]=v;
      }
      return g.sight[key]>0;
    }
    function shelter(k,p) {
      let closest=30, second=30, seen=0, approach=0, ambush=0;
      const next=k===here?here:distances(here,g).first[k];
      for (let i=0;i<enemies.length;i++) {
        const d=enemyRows[i][k];
        if (d<closest) {second=closest; closest=d;} else second=Math.min(second,d);
        const e=enemies[i],range=distance(p,e);
        if(range<g.c*5 && cellSight(k,e)){
          seen++;
          const away=Math.abs(diff(e.angle,angle(p.x-e.x,p.y-e.y)));
          if(away>75 && range<3*g.c && enemies.some(other=>other!==e && distance(other,e)<3.5*g.c)){
            ambush=Math.max(ambush,140-range*0.22);
          }
        }
        if(next!==here && enemyRows[i][next]<enemyRows[i][here] && enemyRows[i][next]<=3)approach+=24;
      }
      return -Math.abs(Math.min(closest,10)-BRAVE.STRIKE)*8+Math.min(second,12)*2-steps[k]*5-seen*45-approach+(seen===1?ambush:0)
        -(g.edges[k].length<2?19:0)+(state.destCell===k?6:0);
    }
    if (guarding) for (let k=0;k<g.count;k++) {
      if (steps[k]>7) continue;
      const p=center(k,g), v=shelter(k,p);
      if(v>value){value=v;destination=p;}
    }
    if(me.weapon==='Default' && obs.powerupsOn) {
      const weight={DeathRay:175,Tribullet:44,Mines:40,FragBomb:33,GatlingGun:32,WallBreaker:20};
      for(const p of obs.powerups||[]) {
        const k=cellOf(p,g), bonus=weight[p.weapon]||0;
        if(!bonus || steps[k]*g.c/125>bonus/13) continue;
        const v=guarding?shelter(k,p)+bonus:bonus-steps[k]*9;
        if(v>(guarding?value:Math.max(0,value))){value=v;destination=p;pickup=true;}
      }
    }
    state.destCell=cellOf(destination,g);
    return {destination,pickup,guarding};
  }
  // 按同一时间轴比较行车线与反射线，远期折返用作降低火力的条件。
  function safeShot(me,a,speed,r,move,goal,g,walls,own,life,off) {
    const c=Math.cos(a*D),s=Math.sin(a*D);
    const shot=(a+off)*D;
    const muzzle=MUZZLE[me.weapon] || 18.3;
    const path=trace(me.x+muzzle*c,me.y+muzzle*s,Math.cos(shot)*speed,Math.sin(shot)*speed,r,life,walls,64);
    let x=me.x,y=me.y,heading=a,idx=0;
    for(let i=0;i<50;i++){
      const waypoint=route({x,y},goal,g).point;
      const t=i/10, end=t+0.1, desired=angle(waypoint.x-x,waypoint.y-y);
      const back=Math.abs(diff(desired,heading))>95;
      const delta=diff(desired+(back?180:0),heading);
      const drive=i<2?move.drive:Math.abs(delta)>32 || Math.hypot(goal.x-x,goal.y-y)<5?0:back?-1:1;
      heading+=i<2?move.turn*24:clamp(delta,-24,24);
      let vx=125*drive*Math.cos(heading*D),vy=125*drive*Math.sin(heading*D);
      if(!bodyClear(x+vx/10,y+vy/10,heading,g.near[cellOf({x:x+vx/10,y:y+vy/10},g)])){vx=0;vy=0;}
      while(idx<path.length && path[idx].t1<t) idx++;
      for(let j=idx;j<path.length && path[j].t0<=end;j++){
        const p=path[j],lo=Math.max(t,p.t0,j===0?0.12:0),hi=Math.min(end,p.t1);
        if(hi<lo) continue;
        const dx=p.x+p.vx*(lo-p.t0)-x-vx*(lo-t),dy=p.y+p.vy*(lo-p.t0)-y-vy*(lo-t);
        const ux=p.vx-vx,uy=p.vy-vy,dt=clamp(-(dx*ux+dy*uy)/(ux*ux+uy*uy||1),0,hi-lo);
        if((dx+dt*ux)**2+(dy+dt*uy)**2<(15+r)**2)return false;
      }
      x+=vx/10;y+=vy/10;
    }
    let visits=0;
    for(const p of path){
      if(p.t1<5)continue;
      const t=clamp(((x-p.x)*p.vx+(y-p.y)*p.vy)/(speed*speed),0,p.t1-p.t0);
      if(Math.hypot(p.x+p.vx*t-x,p.y+p.vy*t-y)<50)visits++;
    }
    return visits+own<6;
  }
  function route(from, to, g) {
    const start = cellOf(from, g), end = cellOf(to, g);
    if (start === end) return { point: to, length: 0 };
    const row = distances(start,g), length=row.dist[end];
    if (length===255) return {point:center(start,g),length:999};
    const k=row.first[end];
    const next = center(k, g), here = center(start, g);
    // 先对齐通道中心，避免切角撞墙。
    if ((k % g.cols === start % g.cols && Math.abs(from.x - here.x) > g.c/2-18) ||
        (Math.floor(k / g.cols) === Math.floor(start / g.cols) && Math.abs(from.y - here.y) > g.c/2-18)) return { point: here, length };
    return { point: next, length };
  }

  function aimScore(me, a, enemies, walls, velocity, speed) {
    const c = Math.cos(a * D), s = Math.sin(a * D), muzzle = MUZZLE[me.weapon] || 18.3;
    const x = me.x + c * muzzle, y = me.y + s * muzzle;
    if (!clear(x, y, 6, walls) || !clear(me.x + c * 10, me.y + s * 10, 5, walls)) return null;
    const path = trace(x, y, c * speed, s * speed, 3.5, 2.6, walls, 2);
    let best = null;
    for (let i = 0; i < path.length; i++) {
      const p = path[i];
      // 排除很快折返自身的射击。
      if (i > 0) {
        const t = clamp(((me.x - p.x) * p.vx + (me.y - p.y) * p.vy) / (speed * speed), 0, p.t1 - p.t0);
        if (Math.hypot(p.x + p.vx * t - me.x, p.y + p.vy * t - me.y) < 22 && p.t0 + t < 0.65) break;
      }
      for (const e of enemies) {
        const v = velocity[e.id] || { x: 0, y: 0 };
        const stop = v.stop;
        for (let phase = 0; phase < 2; phase++) {
          const lo = Math.max(p.t0, phase ? stop : 0), hi = Math.min(p.t1, phase ? Infinity : stop);
          if (hi < lo) continue;
          const lead = Math.min(lo, stop), evx = phase ? 0 : v.x, evy = phase ? 0 : v.y;
          const dx = p.x + p.vx * (lo - p.t0) - e.x - v.x * lead;
          const dy = p.y + p.vy * (lo - p.t0) - e.y - v.y * lead;
          const rvx = p.vx - evx, rvy = p.vy - evy;
          const t = clamp(-(dx * rvx + dy * rvy) / (rvx * rvx + rvy * rvy || 1), 0, hi - lo);
          const miss = Math.hypot(dx + rvx * t, dy + rvy * t);
          if (miss > 12) continue;
          const when = lo + t;
          const score = 90 + (v.priority||0) - when * 22 - i * 12 - miss * 2;
          if (!best || score > best.score) best = { angle: a, score, id:e.id, time: when, miss, path, bounce: i };
        }
      }
    }
    return best;
  }

  function threats(obs, me, enemies, g) {
    const walls = g.walls, list = [];
    for (const b of obs.bullets || []) {
      const sp = Math.hypot(b.vx, b.vy);
      if (!sp || distance(b, me) > sp * HORIZON + 205) continue;
      const life = (b.kind === 'small' || b.kind === 'large' ? 5 : 10) - (b.age || 0);
      list.push(...trace(b.x, b.y, b.vx, b.vy, b.r || 3.5, Math.min(HORIZON, Math.max(0, life)), walls, 48));
    }
    for (const m of obs.missiles || []) {
      if (m.homing) {
        let x = m.x, y = m.y;
        const target = [me, ...enemies].reduce((a, b) => distance(m, a) < distance(m, b) ? a : b);
        for (let t = 0; t < HORIZON; t += STEP) {
          const p = route({ x, y }, target, g).point, a = Math.atan2(p.y - y, p.x - x);
          const vx = Math.cos(a) * 170, vy = Math.sin(a) * 170;
          list.push({ x, y, vx, vy, t0: t, t1: t + STEP, r: 6 });
          x += vx * STEP; y += vy * STEP;
        }
      } else list.push(...trace(m.x, m.y, Math.cos(m.angle * D) * m.speed, Math.sin(m.angle * D) * m.speed, 5, HORIZON, walls, 12));
    }
    return list;
  }

  function segmentDistance(x,y,p) {
    const dx=p.x1-p.x,dy=p.y1-p.y;
    const t=clamp(((x-p.x)*dx+(y-p.y)*dy)/(dx*dx+dy*dy||1),0,1);
    return Math.hypot(x-p.x-dx*t,y-p.y-dy*t);
  }
  // 弹片不会反弹，最慢减速度 50px/s²，因此最大射程为 400px。
  // 三条视线为车身宽度留余量；墙后安全不等于引爆后可以立即冲出掩体。
  function blastSafe(me,b,walls) {
    const dx=me.x-b.x,dy=me.y-b.y,d=Math.hypot(dx,dy);
    if(d>435)return true;
    if(d<35)return false;
    for(const offset of [-20,0,20]) {
      const x=me.x-dy/d*offset,y=me.y+dx/d*offset;
      if(!hitWall(b.x,b.y,x-b.x,y-b.y,1,0,walls).axis)return false;
    }
    return true;
  }
  // 引擎每帧生成 50px、最多转向 6° 的穿墙线段；它不进行墙面反射。
  function rayPath(me,a,enemies,obs) {
    let target=null;
    for(const e of enemies)if(!target || distance(me,e)<distance(me,target))target=e;
    const segments=[], board=obs.board || {x0:obs.origin?.x||0,y0:obs.origin?.y||0,
      x1:(obs.origin?.x||0)+(obs.cols||9)*(obs.cell||72),y1:(obs.origin?.y||0)+(obs.rows||9)*(obs.cell||72)};
    let x=me.x+18.3*Math.cos(a*D),y=me.y+18.3*Math.sin(a*D),safe=!!target;
    for(let i=0;i<96;i++) {
      if(target)a+=clamp(diff(angle(target.x-x,target.y-y),a),-6,6);
      const x1=x+50*Math.cos(a*D),y1=y+50*Math.sin(a*D),p={x,y,x1,y1};
      segments.push(p);
      if(segmentDistance(me.x,me.y,p)<(i?55:16))safe=false;
      x=x1;y=y1;
      if(x<board.x0 || x>board.x1 || y<board.y0 || y>board.y1)return {segments,safe};
    }
    return {segments,safe:false};
  }

  function chooseMove(me, goal, aim, tracks, obs, state) {

    const buckets = Array.from({length:MOVE_STEPS},()=>[]);
    for (const p of tracks) for (let k=Math.max(0,Math.floor(p.t0/STEP));k<=Math.min(MOVE_STEPS-1,Math.floor(p.t1/STEP));k++) buckets[k].push(p);
    const candidates=state.moveCandidates || [];
    // 比较持续执行的前进、倒车和停车动作。
    if (!state.moveCandidates){
    for(const drive of [1,-1]){
      for(const offset of [0,-24,24,-52,52,-84,84,-120,120]){
        candidates.push({drive,offset});
      }
    }
      candidates.push({drive:0,offset:0});
      state.moveCandidates=candidates;
    }
    candidates[candidates.length-1].offset=aim===null?0:diff(aim,me.angle);
    let best=null;
    for(const action of candidates){
      const steer=Math.abs(action.offset)>2?Math.sign(action.offset):0;
      const command=action.drive;
      let x = me.x, y = me.y, a = me.angle, risk = 0, realRisk = 0, collisions = 0;
      let speed = action.drive === 0 ? 0 : state.lastDrive && state.lastDrive !== action.drive ?
        action.drive * 200 / 60 : action.drive * 125;
      for (let k = 0; k < MOVE_STEPS; k++) {
        const t0 = k * STEP, t1 = t0 + STEP;
        let heading=me.angle+action.offset;
        let drive=action.drive;
        if(k>=16 && drive!==0) {
          const dest=state.plan ? state.plan.destination : goal;
          const waypoint=route({x,y},dest,state.g).point;
          heading=angle(waypoint.x-x,waypoint.y-y)+(drive<0?180:0);
          if(Math.abs(diff(heading,a))>35 || distance({x,y},dest)<5)drive=0;
        }
        const delta=diff(heading,a);
        a+=clamp(delta,-240*STEP,240*STEP);
        if(!drive)speed=0;
        const ca=Math.cos(a*D),sa=Math.sin(a*D);
        let nx = x + ca * speed * STEP;
        let ny = y + sa * speed * STEP;
        if (!bodyClear(nx, ny, a, state.g.near[cellOf({x:nx,y:ny},state.g)])) { nx = x; ny = y; speed = 0; collisions += 1; }
        speed = clamp(speed + drive * 200 * STEP, -125, 125);
        const vx = (nx - x) / STEP, vy = (ny - y) / STEP;
        for (const p of buckets[k]) {
          const lo = Math.max(t0, p.t0), hi = Math.min(t1, p.t1);
          if (hi < lo) continue;
          const rx = p.x + p.vx * (lo - p.t0) - x - vx * (lo - t0);
          const ry = p.y + p.vy * (lo - p.t0) - y - vy * (lo - t0);
          const ux = p.vx - vx, uy = p.vy - vy;
          const dt = clamp(-(rx * ux + ry * uy) / (ux * ux + uy * uy || 1), 0, hi - lo);
          const dx = rx + ux * dt, dy = ry + uy * dt;
          const c = ca, s = sa;
          const bx = Math.max(0, Math.abs(dx * c + dy * s) - 12);
          const by = Math.max(0, Math.abs(-dx * s + dy * c) - 9.7);
          const gap = Math.sqrt(bx*bx + by*by) - p.r;
          let penalty = 0;
          if (gap < 2) penalty = (16000 + (2 - gap) * 1000) / ((0.17 + lo)*(0.17 + lo));
          else if (gap < 13) penalty = (13 - gap) * 10 / (0.4 + lo);
          risk += penalty * (p.speculative ? 0.18 : 1);
          if (!p.speculative) realRisk += penalty;
        }
        for (const m of obs.mines || []) {
          if (!m.armed && m.owner === me.id) continue;
          if (m.owner === me.id && distance(me, m) < 23 && Math.hypot(nx - m.x, ny - m.y) < 23) continue;
          if (Math.hypot(nx - m.x, ny - m.y) < 32) risk += 9000 / (0.5 + t0);
        }
        for (const blast of state.blasts || []) {
          if (state.frame/60 + t0 < blast.until && !blastSafe({x:nx,y:ny},blast,state.g.walls)) risk += 18000/(0.5+t0);
        }
        for (const seg of state.raySegments || []) {
          if (state.frame/60+t0 < state.rayUntil && segmentDistance(nx,ny,seg)<22) risk += 50000/(0.2+t0);
        }
        x = nx; y = ny;
      }
      let score = -risk - collisions * 9 - Math.hypot(x - goal.x, y - goal.y) * 0.8;
      if (aim !== null) score -= Math.abs(diff(aim,me.angle+action.offset))*0.38;
      if (action.drive === 0) score -= state.exposed ? 320 : 35;
      if (state.lastDrive === action.drive && state.lastTurn === steer) score += 3;
      if (state.stuck > 0.65 && action.drive === -1) score += 45;
      if (!best || score > best.score) best = { drive:command, turn:steer, score, risk:realRisk };
    }
    return best;
  }

  TT.registerAI('chatgpt', {
    thinkEvery: 0,
    init(info) { if (info && info.state) { info.state.round = null; } },
    act(obs, state) {
      const out = empty();
      if (!obs || !state) return out;
      const tanks = obs.tanks || [], me = tanks.find(t => t.id === obs.me);
      if (!me || !me.alive) return out;
      state.frame = state.g && state.round===obs.round ? state.frame+1 : 0;
      const now=state.frame/60;
      if (!state.g || state.round !== obs.round || now < (state.time || 0)) {
        state.g = graph(obs); state.round = obs.round; state.history = {};
        state.shot = -100; state.pressed = false; state.nextAim = 0;
        state.aim = null; state.plan=null; state.stuck=0; state.blasts=[]; state.raySegments=[]; state.rayCharge=null;
      }
      if ((obs.cols || 9) !== state.g.cols || (obs.rows || 9) !== state.g.rows || (obs.walls||[]).length !== state.g.wallCount || (obs.cell && obs.cell!==state.g.c) || (obs.origin && (obs.origin.x!==state.g.ox || obs.origin.y!==state.g.oy))) { state.g=graph(obs); state.plan=null; state.aim=null; state.nextAim=0; }
      const dt = 1 / 60; // 快照时间只精确到 0.1 秒，位移却每帧更新。
      const enemies = tanks.filter(t => t.alive && t.id !== me.id), velocity = {};
      if(enemies.length>1)state.startedCrowded=true;
      for (const e of enemies) {
        const old = state.history[e.id];
        velocity[e.id] = old ? { x: clamp((e.x - old.x) / dt, -125, 125), y: clamp((e.y - old.y) / dt, -125, 125) } : { x: 0, y: 0 };
        const v=velocity[e.id];
        v.stop=Math.min(0.65, hitWall(e.x,e.y,v.x,v.y,0.65,14,state.g.walls).t);
        state.history[e.id] = { x: e.x, y: e.y };
      }
      if (state.position && state.lastDrive && distance(me, state.position) < 0.3) state.stuck += dt;
      else state.stuck = Math.max(0, state.stuck - dt * 2);
      state.position = { x: me.x, y: me.y }; state.time = now;
      let target = null, bestDistance = Infinity;
      for (const e of enemies) {
        const facing=Math.abs(diff(e.angle,angle(me.x-e.x,me.y-e.y)));
        const direct=distance(me,e)<270 && visible(e,me,state.g.walls);
        velocity[e.id].priority=direct?Math.max(0,20-facing/4):0;
        if(enemies.length>1 && direct && facing>75 && enemies.some(q=>q!==e && distance(e,q)<3.5*state.g.c))velocity[e.id].priority+=26;
        const d=route(me,e,state.g).length*state.g.c*0.8+distance(me,e)*0.3-velocity[e.id].priority*5;
        if (d < bestDistance) { bestDistance = d; target = e; }
      }
      if (me.steeringMissile) {
        const missile = (obs.missiles || []).find(m => m.owner === me.id && m.kind === 'rc');
        if (missile && target) {
          const p = route(missile, target, state.g).point;
          const d = diff(angle(p.x - missile.x, p.y - missile.y), missile.angle);
          out.left = d < -2; out.right = d > 2;
        }
        state.pressed = false; return out;
      }
      if (!state.plan || state.frame%16===0 || state.count!==enemies.length || state.weapon!==me.weapon) {
        state.plan=strategy(me,enemies,obs,state,target); state.count=enemies.length; state.weapon=me.weapon;
      }
      const multi=enemies.length>1;
      const destination=state.plan.guarding||state.plan.pickup?state.plan.destination:target||me;
      const goal=route(me,destination,state.g).point;
      const walls = state.g.walls, own = (obs.bullets || []).filter(b => b.owner === me.id);
      if (now >= state.nextAim) {
        state.nextAim = now + 0.09; state.aim = null;
        const angles = [me.angle];
        for (const e of enemies) {
          const v = velocity[e.id], lead = Math.min(v.stop, distance(me, e) / 195);
          angles.push(angle(e.x - me.x, e.y - me.y), angle(e.x + v.x * lead - me.x, e.y + v.y * lead - me.y));
        }
        for (let k = -45; k <= 45; k++) angles.push(me.angle + k * 4);
        for (const a of angles) {
          const shot = aimScore(me, a, enemies, walls, velocity, 195);
          if (!shot) continue;
          shot.score -= Math.abs(diff(a, me.angle)) * 0.20;
          if (!state.aim || shot.score > state.aim.score) state.aim = shot;
        }
      }
      let aiming = state.aim && state.aim.score > 12 ? state.aim.angle : null;
      state.blasts=(state.blasts||[]).filter(b=>b.until>now);
      if(now>state.rayUntil) state.raySegments=[];
      if(state.rayCharge!==null && now-state.rayCharge>=1.5){
        state.raySegments=rayPath(me,me.angle,enemies,obs).segments;
        state.rayUntil=now+0.7; state.rayCharge=null;
      }
      const exposed=enemies.filter(e=>distance(e,me)<310 && visible(e,me,walls));
      state.exposed=exposed.some(e=>e.canFire && Math.abs(diff(e.angle,angle(me.x-e.x,me.y-e.y)))<32);
      const crossfire=id=>multi && exposed.some(e=>e.id!==id && (distance(me,e)<150 ||
        Math.abs(diff(e.angle,angle(me.x-e.x,me.y-e.y)))<45));
      if (!enemies.length || (state.aim && ((multi && (crossfire(state.aim.id) || state.aim.time>(exposed.length===1?1.8:1.1))) ||
        (state.plan.pickup && state.aim.time>0.55)))) aiming=null;
      // 光线每段只能略微转向；蓄力期间隔墙持续指向最近敌人。
      if(me.weapon==='DeathRay' && enemies.length) {
        let closest=enemies[0];
        for(const e of enemies)if(distance(me,e)<distance(me,closest))closest=e;
        const lead=Math.min(0.16,distance(me,closest)/3000),v=velocity[closest.id];
        aiming=angle(closest.x+v.x*lead-me.x,closest.y+v.y*lead-me.y);
      }
      if(state.plan.guarding && aiming===null && target && distance(me,destination)<12){
        // 守住掩体时把炮口预先转向敌人最可能进入的通道。
        const k=cellOf(me,state.g), row=distances(k,state.g), end=cellOf(target,state.g);
        const entry=k===end?target:center(row.first[end],state.g);
        aiming=angle(entry.x-me.x,entry.y-me.y);
      }
      const tracks = threats(obs, me, enemies, state.g);
      // 蓄力末段重新计算实际炮口方向，光束形成后把已有线段当作禁区。
      if(state.rayCharge!==null && now-state.rayCharge>1.3){
        const ray=rayPath(me,me.angle,enemies,obs);
        state.raySegments=ray.segments; state.rayUntil=state.rayCharge+2.2;
      }
      // 预判近处敌人下一帧直射，避免等到子弹出现才离开射线。
      for (const e of enemies) {
        const dx = me.x - e.x, dy = me.y - e.y, dist = Math.hypot(dx, dy);
        if (dist > 330 || dist < 1 || !e.canFire) continue;
        const a = e.angle * D, c = Math.cos(a), s = Math.sin(a);
        if (dx*c + dy*s < 0 || Math.abs(dx*s - dy*c) > 28) continue;
        const h = hitWall(e.x, e.y, c, s, dist, 3.5, walls);
        if (h.axis) continue;
        for (const delay of [0.04, 0.34, 0.64]) tracks.push({ x: e.x+18*c, y: e.y+18*s, vx: 195*c, vy: 195*s, r: 3.5, t0: delay, t1: delay+(dist+50)/195, speculative:true });
      }
      let desired = angle(goal.x-me.x, goal.y-me.y);
      let drive = 1;
      if (Math.abs(diff(desired,me.angle)) > 95) { desired += 180; drive = -1; }
      if (aiming !== null) {
        desired=aiming;
        const along=(goal.x-me.x)*Math.cos(aiming*D)+(goal.y-me.y)*Math.sin(aiming*D);
        drive=Math.abs(along)>18?Math.sign(along):0;
        if(!bodyClear(me.x+drive*12*Math.cos(aiming*D),me.y+drive*12*Math.sin(aiming*D),aiming,state.g.near[cellOf(me,state.g)]))drive=0;
      }
      const error = diff(desired,me.angle);
      if (Math.abs(error)>24 || distance(me,goal)<3) drive = 0;
      let move = {drive, turn: Math.abs(error)>2 ? Math.sign(error) : 0, risk:0};
      // 预定动作转向后才移动，不能用当前朝向的直线代替。
      let urgent = false;
      if (tracks.length) {
        let x=me.x,y=me.y,a=me.angle;
        let speed=drive===0?0:state.lastDrive && state.lastDrive!==drive?drive*200/60:drive*125;
        for(let t0=0;t0<HORIZON && !urgent;t0+=STEP){
          const t1=t0+STEP;
          a+=clamp(diff(desired,a),-240*STEP,240*STEP);
          let nx=x+Math.cos(a*D)*speed*STEP,ny=y+Math.sin(a*D)*speed*STEP;
          if(!bodyClear(nx,ny,a,state.g.near[cellOf({x:nx,y:ny},state.g)])){nx=x;ny=y;speed=0;}
          speed=clamp(speed+drive*200*STEP,-125,125);
          for(const p of tracks){
            const lo=Math.max(t0,p.t0),hi=Math.min(t1,p.t1);
            if(hi<lo)continue;
            const vx=(nx-x)/STEP,vy=(ny-y)/STEP;
            const rx=p.x+p.vx*(lo-p.t0)-x-vx*(lo-t0),ry=p.y+p.vy*(lo-p.t0)-y-vy*(lo-t0);
            const ux=p.vx-vx,uy=p.vy-vy,dt=clamp(-(rx*ux+ry*uy)/(ux*ux+uy*uy||1),0,hi-lo);
            if((rx+ux*dt)**2+(ry+uy*dt)**2<(23+p.r)**2){urgent=true;break;}
          }
          x=nx;y=ny;
        }
      }
      if (urgent || state.exposed || (state.blasts||[]).length || (state.raySegments||[]).length || state.stuck>0.5 || (obs.mines || []).some(m=>distance(me,m)<80)) {
        move = chooseMove(me,goal,aiming,tracks,obs,state);
      }
      let fire = false;
      const nextAngle = me.angle + move.turn * 4;
      const changed=state.lastDrive && state.lastDrive!==move.drive;
      const speed=move.drive===0?0:changed?move.drive*200/60:state.lastDrive===move.drive?
        clamp((me.speed||0)+move.drive*200/60,-125,125):125*move.drive;
      let nextMe={x:me.x+Math.cos(nextAngle*D)*speed/60,y:me.y+Math.sin(nextAngle*D)*speed/60,weapon:me.weapon};
      if (!bodyClear(nextMe.x,nextMe.y,nextAngle,state.g.near[cellOf(nextMe,state.g)])) nextMe=me;
      const actual = aimScore(nextMe, nextAngle, enemies, walls, velocity, me.weapon === 'FragBomb' ? 127.3 : 195);
      const muzzleSafe = clear(nextMe.x + Math.cos(nextAngle * D) * 15, nextMe.y + Math.sin(nextAngle * D) * 15, 7, walls);
      const ready=!state.pressed && (me.weapon!=='Default' || me.canFire===true);
      const safe=(off,speed,r,life)=>safeShot(nextMe,nextAngle,speed,r,move,destination,state.g,walls,own.length,life,off);
      const opening=actual && actual.score>10 && muzzleSafe && move.risk<5000 && !crossfire(actual.id) &&
        (!multi || !enemies.some(e=>e.id!==actual.id && distance(e,nextMe)<state.g.c*3 &&
          Math.abs(diff(e.angle,angle(nextMe.x-e.x,nextMe.y-e.y)))<35 && visible(e,nextMe,walls)));
      if(opening && ready && own.length<(multi?(exposed.length===1?4:2):actual.time<0.85?6:4)) {
        // 即使预计会命中也检查完整寿命，敌人可能及时躲开。
        fire=safe(0,me.weapon==='FragBomb'?127.3:195,me.weapon==='FragBomb'?5:3.5,
          me.weapon==='FragBomb'?5:10);
      }
      const weapon = me.weapon || 'Default';
      if (weapon === 'DeathRay') {
        const ray=rayPath(nextMe,nextAngle,enemies,obs);
        fire=!state.pressed && now-state.shot>2.3 && enemies.length>0 && ray.safe && move.risk<1000;
        if(fire && state.rayCharge===null) state.rayCharge=now;
      }
      else if (weapon === 'WallBreaker') fire = !state.pressed && enemies.length > 0;
      else if (weapon === 'Mines') fire = !state.pressed && move.drive !== 0 && (!target || distance(me, target) > 65);
      else if (weapon === 'GatlingGun') fire = opening && safe(-10,199,2,5) && safe(10,199,2,5) && actual.bounce === 0 && actual.time < 1.3 && muzzleSafe && own.length < 5 && move.risk < 5000;
      else if (weapon === 'HomingMissile') fire = fire && !!target && distance(me, target) < 220 && move.drive === -1 && actual.bounce === 0;
      else if (weapon === 'RCMissile') fire = fire && tracks.length === 0;
      else if (weapon === 'FragBomb') {
        const bomb = own.find(b => b.kind === 'large');
        if (bomb) {
          fire = !state.pressed && blastSafe(nextMe,bomb,walls) && enemies.some(e => distance(e,bomb)<300 && visible(e,bomb,walls));
          if(fire)state.blasts.push({x:bomb.x,y:bomb.y,until:now+4.2});
        }
      } else if (weapon === 'Tribullet') fire = fire && own.length === 0 && [-10, 10].every(off => {
        const a = (nextAngle + off) * D;
        return safe(off,195,3.5,10) && hitWall(nextMe.x + Math.cos(a) * 15, nextMe.y + Math.sin(a) * 15, Math.cos(a), Math.sin(a), 65, 4, walls).t > 60;
      });
      out.up = move.drive === 1; out.down = move.drive === -1;
      out.left = move.turn === -1; out.right = move.turn === 1; out.fire = !!fire;
      if (fire && (!state.pressed || weapon === 'GatlingGun')) state.shot = now;
      state.pressed = !!fire; state.lastDrive = move.drive; state.lastTurn = move.turn;
      // 可选的观战接口：把计划路线、目标和当前意图交给游戏画出来（不影响决策）
      {
        const g=state.g, end=cellOf(destination,g), path=[];
        let cur=cellOf(me,g);
        for(let i=0;i<14 && cur!==end;i++){
          const row=distances(cur,g); if(row.dist[end]===255) break;
          cur=row.first[end]; const p=center(cur,g); path.push([p.x,p.y]);
        }
        if(destination && destination!==me) path.push([destination.x,destination.y]);
        const note=urgent?'躲子弹':state.plan.pickup?'去捡道具':aiming!==null?(fire?'开火！':'瞄准中')
          :state.plan.guarding?'去掩体':target?'追击':'巡逻';
        state.debug={path,target:target?target.id:null,note};
      }
      return out;
    }
  });
})();
