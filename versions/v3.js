// battle.training Armor controller "Kale" (fortress): objective control with an APC and two MBTs.
// Written from scratch for this project with an AI coding agent (Claude Code). Not derived from the starter.
//
// Plan in one paragraph: the APC (2x capture) takes the flank objective on our side of the map and holds it,
// dodging sideways when enemy guns look at it. The two MBTs take the centre (weight 4, opens at tick 500) as a
// pair, face the enemy with their front armour, stop before every shot, lead moving targets, never fire through
// terrain or a friendly hull, and focus the same target. When the APC is threatened they come back to it.
// A tank with no clear shot steps to a nearby point that has one, away from its partner's line of fire.
// A unit hit by a gun it cannot see, or a point contested by someone hidden, makes the tanks go looking instead of
// waiting. Enemies last seen standing still are shot at where they stood (blind fire), kept for a few reloads.
//
// Everything is read from h.rules at runtime; positions are tiles x 65536, angles 0..4095 (0 = east, clockwise).
"use strict";
(function () {
  const FP = 65536, FULL = 4096, HALF = 2048, TAU = Math.PI * 2, ANG = FULL / TAU, SQ2 = Math.SQRT2;
  const N8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  const BIG = 1e30;
  // where the tanks fight: "centre" (APC holds our flank alone), "fortress" (tanks guard the APC's flank),
  // "together" (all three take the centre once it opens). A build-time switch for experiments.
  const DOCTRINE = "centre";
  // tunables (lateral spacing of the tank pair, focus-fire bonus, minimum hit chance for a tank shot)
  const TUNE = { lat: 2.5, focus: 1.35, minHit: 0.55 };
  // blind fire at remembered still enemies: how old a sighting may be, what counts as still, ammo we keep for real targets
  const GHOST = { age: 240, still: 0.02 * 65536, keepAmmo: 5 };
  let SHELL_HIT = 45; // set in hello from the biggest direct-gun damage in the rules

  // ---------------- per-match state (reset in hello) ----------------
  let R, W, H, N, mySide, urban;
  let terr, hts, gnd, pass, clr, tcost;
  let homeX = 0, homeY = 0, foeX = 0, foeY = 0; // spawn tile centres (tiles, float)
  let OBJ = [], centreIdx = -1, flankIdx = -1;
  let homeField = null;
  let mem = new Map(), seenSmokes = new Set(), US = new Map();
  let T = 0, lastSay = -100, sayText = null;
  let HK = null, HV = null, HS = 0; // binary heap for Dijkstra
  let WORK = 0, WORKMAX = 0; // rough per-tick work counter (tile visits), for profiling

  // ---------------- small helpers ----------------
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const angOf = (dx, dy) => { const a = Math.round(Math.atan2(dy, dx) * ANG); return ((a % FULL) + FULL) % FULL; };
  const angDiff = (from, to) => { let d = (to - from) % FULL; if (d < 0) d += FULL; return d >= HALF ? d - FULL : d; };
  const hyp = Math.hypot;
  const tIdx = (x, y) => { const ix = Math.floor(x), iy = Math.floor(y); return ix < 0 || iy < 0 || ix >= W || iy >= H ? -1 : iy * W + ix; };
  const tileX = i => (i % W) + 0.5, tileY = i => Math.floor(i / W) + 0.5;
  const spec = k => R.units[k];
  const isAir = k => !!(R.units[k] && R.units[k].air);
  const P = v => Math.round(v * FP); // tiles -> fixed point

  // ---------------- map analysis ----------------
  function computeClearance() {
    clr = new Uint8Array(N).fill(255);
    const q = new Int32Array(N * 2);
    let qh = 0, qt = 0;
    for (let i = 0; i < N; i++) {
      const x = i % W, y = (i - x) / W;
      if (!pass[i]) { clr[i] = 0; q[qt++] = i; } else if (x === 0 || y === 0 || x === W - 1 || y === H - 1) { clr[i] = 1; q[qt++] = i; }
    }
    while (qh < qt) {
      const i = q[qh++], c = clr[i];
      if (c >= 4) continue;
      const x = i % W, y = (i - x) / W;
      for (const [dx, dy] of N8) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        if (clr[j] > c + 1) { clr[j] = c + 1; if (qt < q.length) q[qt++] = j; }
      }
    }
  }

  function computeCosts() {
    tcost = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      if (!pass[i]) { tcost[i] = BIG; continue; }
      const sp = R.terrainSpeed[terr[i]] || FP;
      const pen = clr[i] <= 1 ? 1.7 : clr[i] === 2 ? 1.15 : 1;
      tcost[i] = (1000 * FP / sp) * pen;
    }
  }

  function hpush(k, v) {
    let i = HS++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (HK[p] <= k) break;
      HK[i] = HK[p]; HV[i] = HV[p]; i = p;
    }
    HK[i] = k; HV[i] = v;
  }
  function hpop() { // returns value, key in HK[HS] after the call is not kept: caller reads popKey
    const v = HV[0]; popKey = HK[0];
    const k = HK[--HS], vv = HV[HS];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= HS) break;
      if (c + 1 < HS && HK[c + 1] < HK[c]) c++;
      if (HK[c] >= k) break;
      HK[i] = HK[c]; HV[i] = HV[c]; i = c;
    }
    HK[i] = k; HV[i] = vv;
    return v;
  }
  let popKey = 0;

  const canDiag = (x, y, dx, dy) => pass[y * W + x + dx] && pass[(y + dy) * W + x];
  function slopeMul(dh) { return dh > 0 ? 1 / Math.max(0.3, 1 - dh / 40) : 1; }

  // Dijkstra from the goal tiles outwards: f[i] = cost for a hull at tile i to reach the goal.
  function makeField(goals) {
    const f = new Float64Array(N).fill(BIG);
    HS = 0;
    for (const g of goals) if (g >= 0 && pass[g]) { f[g] = 0; hpush(0, g); }
    while (HS > 0) {
      const i = hpop(), d = popKey;
      if (d > f[i]) continue;
      const x = i % W, y = (i - x) / W;
      for (let k = 0; k < 8; k++) {
        const dx = N8[k][0], dy = N8[k][1];
        const jx = x + dx, jy = y + dy;
        if (jx < 0 || jy < 0 || jx >= W || jy >= H) continue;
        const j = jy * W + jx;
        if (!pass[j]) continue;
        if (k >= 4 && !(pass[jy * W + x] && pass[y * W + jx])) continue; // no corner cutting
        const c = tcost[i] * (k >= 4 ? SQ2 : 1) * slopeMul(hts[i] - hts[j]);
        const nd = d + c;
        if (nd < f[j]) { f[j] = nd; if (HS < HK.length) hpush(nd, j); }
      }
    }
    return f;
  }

  function nearestPassable(x, y, maxR) {
    const cx = Math.floor(x), cy = Math.floor(y);
    let best = -1, bd = BIG;
    for (let r = 0; r <= maxR; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const i = tIdx(cx + dx + 0.5, cy + dy + 0.5);
        if (i < 0 || !pass[i]) continue;
        const d = hyp(tileX(i) - x, tileY(i) - y) - clr[i] * 0.3;
        if (d < bd) { bd = d; best = i; }
      }
      if (best >= 0 && r >= 2) break;
    }
    return best;
  }

  // Walk tiles crossed by the segment (Amanatides-Woo). visit(tile, tIn, tOut) -> true stops. corner(a, b, t) -> true stops.
  function trace(x0, y0, x1, y1, visit, corner) {
    let ix = Math.floor(x0), iy = Math.floor(y0);
    const ex = Math.floor(x1), ey = Math.floor(y1);
    const dx = x1 - x0, dy = y1 - y0;
    const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0, sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    let tMaxX = sx === 0 ? Infinity : ((sx > 0 ? ix + 1 : ix) - x0) / dx;
    let tMaxY = sy === 0 ? Infinity : ((sy > 0 ? iy + 1 : iy) - y0) / dy;
    const tDX = sx === 0 ? Infinity : Math.abs(1 / dx), tDY = sy === 0 ? Infinity : Math.abs(1 / dy);
    const limit = Math.abs(ex - ix) + Math.abs(ey - iy) + 2;
    for (let n = 0; n < limit && (ix !== ex || iy !== ey); n++) {
      WORK++;
      let t;
      if (Math.abs(tMaxX - tMaxY) < 1e-9) {
        t = tMaxX;
        if (t > 1) break;
        const a = tIdx(ix + sx + 0.5, iy + 0.5), b = tIdx(ix + 0.5, iy + sy + 0.5);
        if (corner && corner(a, b, t)) return true;
        ix += sx; iy += sy; tMaxX += tDX; tMaxY += tDY;
      } else if (tMaxX < tMaxY) {
        t = tMaxX; if (t > 1) break; ix += sx; tMaxX += tDX;
      } else {
        t = tMaxY; if (t > 1) break; iy += sy; tMaxY += tDY;
      }
      if (ix < 0 || iy < 0 || ix >= W || iy >= H) return true;
      if (visit(iy * W + ix, t, Math.min(1, tMaxX, tMaxY))) return true;
    }
    return false;
  }

  // a hull can drive the straight line from (x0,y0) to (x1,y1)
  function driveClear(x0, y0, x1, y1) {
    return !trace(x0, y0, x1, y1, i => !pass[i] || clr[i] < 1, (a, b) => (a < 0 || !pass[a]) || (b < 0 || !pass[b]));
  }

  // ---------------- direct-fire geometry (mirrors exact ballistics) ----------------
  function groundLevel(i) { return urban ? gnd[i] : hts[i]; }
  // can a direct shell from unit u reach the point (ax, ay)? returns false when terrain, ruins or forest stop it.
  function shotClear(u, sp, ax, ay) { return shotClearFrom(u.x / FP, u.y / FP, sp, ax, ay); }
  function shotClearFrom(ux, uy, sp, ax, ay) {
    const ang = Math.atan2(ay - uy, ax - ux);
    const off = sp.radius / FP + 0.2;
    const sx = ux + Math.cos(ang) * off, sy = uy + Math.sin(ang) * off;
    const ui = tIdx(ux, uy), ai = tIdx(ax, ay), si = tIdx(sx, sy);
    if (ui < 0 || ai < 0 || si < 0) return false;
    const z0 = hts[ui] + sp.eyeHeight;
    const zt = groundLevel(ai) + 3;
    if (terr[si] === 6 || hts[si] > z0) return false;
    let forest = 0;
    const zAt = t => z0 + (zt - z0) * t;
    const blocked = trace(sx, sy, ax, ay, (i, tIn, tOut) => {
      if (i === ai) return false;
      if (terr[i] === 6 || hts[i] > Math.min(zAt(tIn), zAt(tOut))) return true;
      if (terr[i] === 1 && ++forest >= (R.forestStopsShellsAfter || 4)) return true;
      return false;
    }, (a, b, t) => {
      const wall = k => k >= 0 && (terr[k] === 6 || hts[k] > zAt(t));
      return wall(a) && wall(b);
    });
    return !blocked;
  }

  // A nearby standing point (rings of 2..6.5 tiles) from which a shell reaches (tx, ty): the closest ring wins.
  // anchor/leash keep the tank near the objective it is holding.
  // would standing at (px,py) and shooting at (tx,ty) crowd a friend: too close, a friend in our line, or us in theirs?
  function crowded(px, py, tx, ty, friends) {
    let dx = tx - px, dy = ty - py;
    const L = hyp(dx, dy) || 1; dx /= L; dy /= L;
    for (const f of friends) {
      const fx = f[0] - px, fy = f[1] - py;
      if (hyp(fx, fy) < 2.2) return true;
      const along = fx * dx + fy * dy;
      if (along > 0 && along < L && Math.abs(fx * dy - fy * dx) < 1) return true;
      let gx = tx - f[0], gy = ty - f[1];
      const G = hyp(gx, gy) || 1; gx /= G; gy /= G;
      const qx = px - f[0], qy = py - f[1];
      const al = qx * gx + qy * gy;
      if (al > 0 && al < G && Math.abs(qx * gy - qy * gx) < 1) return true;
    }
    return false;
  }

  function findPeek(u, sp, tx, ty, anchor, leash, friends) {
    const ux = u.x / FP, uy = u.y / FP;
    const range = sp.gun.maxRange / FP - 1.5;
    for (const r of [2, 3.5, 5, 6.5]) {
      let best = null, bs = BIG;
      for (let k = 0; k < 12; k++) {
        const a = (k * TAU) / 12;
        const i = tIdx(ux + Math.cos(a) * r, uy + Math.sin(a) * r);
        if (i < 0 || !pass[i] || clr[i] < 2) continue;
        const px = tileX(i), py = tileY(i);
        const dT = hyp(tx - px, ty - py);
        if (dT > range || dT < 3) continue;
        const dA = anchor ? hyp(px - anchor[0], py - anchor[1]) : 0;
        if (anchor && dA > leash) continue;
        const s = dT * 0.05 + dA * 0.1 + (k * 0.001);
        if (s >= bs) continue;
        if (friends && crowded(px, py, tx, ty, friends)) continue;
        if (!driveClear(ux, uy, px, py)) continue;
        if (!shotClearFrom(px, py, sp, tx, ty)) continue;
        bs = s; best = [px, py];
      }
      if (best) return best;
    }
    return null;
  }

  // would a shell along `ang` from u hit one of our own hulls before `reach` tiles?
  function friendlyInLine(u, sp, ang, reach, others) {
    const ux = u.x / FP, uy = u.y / FP;
    const off = sp.radius / FP + 0.2;
    const sx = ux + Math.cos(ang) * off, sy = uy + Math.sin(ang) * off;
    const cx = Math.cos(ang), cy = Math.sin(ang);
    for (const f of others) {
      if (f.id === u.id || !f.alive || isAir(f.kind)) continue;
      const fx = f.x / FP - sx, fy = f.y / FP - sy;
      const along = fx * cx + fy * cy;
      if (along < -1 || along > reach) continue;
      const perp = Math.abs(fx * cy - fy * cx);
      if (perp < spec(f.kind).radius / FP + 0.15 + 0.25 + along * 0.02) return true;
    }
    return false;
  }

  // ---------------- contacts memory ----------------
  function updateMemory(o) {
    const visible = new Set();
    for (const c of o.contacts) {
      visible.add(c.id);
      let m = mem.get(c.id);
      if (!m) { m = { id: c.id, kind: c.kind, first: T }; mem.set(c.id, m); }
      m.x = c.x; m.y = c.y; m.heading = c.heading; m.speed = c.speed; m.hpFrac = c.hpFrac; m.seen = T; m.dead = false;
    }
    const wr = R.wreckSmoke;
    for (const s of o.smokes || []) {
      if (seenSmokes.has(s.id)) continue;
      seenSmokes.add(s.id);
      if (s.side === mySide || !wr || s.radius !== wr.radius) continue;
      // a burning wreck of theirs: the enemy we last saw closest to it is gone
      let best = null, bd = 3;
      for (const m of mem.values()) {
        if (m.dead || visible.has(m.id)) continue;
        const d = hyp(m.x - s.x, m.y - s.y) / FP;
        if (d < bd) { bd = d; best = m; }
      }
      if (best) best.dead = true;
    }
  }
  const THREAT = { mbt: 1, missile: 1, artillery: 0.8, apc: 0.25, scout: 0.25, engineer: 0.2, drone: 0.05 };
  function liveEnemies(maxAge) {
    const out = [];
    for (const m of mem.values()) if (!m.dead && T - m.seen <= maxAge) out.push(m);
    return out;
  }

  // ---------------- objectives and spots ----------------
  function setupObjectives(h) {
    OBJ = h.objectives.map((o, k) => ({ k, x: o.x / FP, y: o.y / FP, r: o.radius / FP, w: o.weight }));
    const mx = W / 2, my = H / 2;
    centreIdx = -1;
    for (const ob of OBJ) if (Math.abs(ob.x - mx) < 1 && Math.abs(ob.y - my) < 1) centreIdx = ob.k;
    if (centreIdx < 0 && OBJ.length) centreIdx = OBJ.reduce((b, o) => (o.w > b.w ? o : b), OBJ[0]).k;
    for (const ob of OBJ) {
      const g = nearestPassable(ob.x, ob.y, 6);
      ob.goal = g;
      ob.field = makeField([g]);
      const hi = tIdx(homeX, homeY), fi = tIdx(foeX, foeY);
      ob.dMine = ob.field[nearestPassable(homeX, homeY, 4)] ?? BIG;
      ob.dFoe = ob.field[nearestPassable(foeX, foeY, 4)] ?? BIG;
      void hi; void fi;
    }
    flankIdx = -1;
    let best = BIG;
    for (const ob of OBJ) {
      if (ob.k === centreIdx) continue;
      const s = ob.dMine - ob.dFoe * 0.8;
      if (s < best) { best = s; flankIdx = ob.k; }
    }
  }

  // a standing spot inside objective ob: pulled back towards our side and shifted sideways by `lat` tiles
  function spotIn(ob, back, lat, towardsX, towardsY) {
    let ax = towardsX - ob.x, ay = towardsY - ob.y;
    const l = hyp(ax, ay) || 1; ax /= l; ay /= l;
    const px = -ay, py = ax;
    const want = [ob.x + ax * back + px * lat, ob.y + ay * back + py * lat];
    const lim = Math.max(1, ob.r - 1.2);
    let bestI = -1, bd = BIG;
    const cx = Math.floor(want[0]), cy = Math.floor(want[1]);
    WORK += 81;
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const i = tIdx(cx + dx + 0.5, cy + dy + 0.5);
      if (i < 0 || !pass[i] || clr[i] < 1) continue;
      const x = tileX(i), y = tileY(i);
      if (hyp(x - ob.x, y - ob.y) > lim) continue;
      const d = hyp(x - want[0], y - want[1]) - Math.min(clr[i], 3) * 0.25;
      if (d < bd) { bd = d; bestI = i; }
    }
    return bestI >= 0 ? [tileX(bestI), tileY(bestI)] : [ob.x, ob.y];
  }

  // ---------------- driving ----------------
  function fieldWaypoint(ux, uy, f) {
    let i = tIdx(ux, uy);
    if (i < 0) return null;
    if (!pass[i] || f[i] >= BIG) {
      const j = nearestPassable(ux, uy, 3);
      if (j < 0) return null;
      return [tileX(j), tileY(j)];
    }
    const chain = [];
    let cur = i;
    for (let k = 0; k < 9; k++) {
      const x = cur % W, y = (cur - x) / W;
      let bj = -1, bv = f[cur];
      for (let n = 0; n < 8; n++) {
        const jx = x + N8[n][0], jy = y + N8[n][1];
        if (jx < 0 || jy < 0 || jx >= W || jy >= H) continue;
        const j = jy * W + jx;
        if (!pass[j]) continue;
        if (n >= 4 && !canDiag(x, y, N8[n][0], N8[n][1])) continue;
        if (f[j] < bv) { bv = f[j]; bj = j; }
      }
      if (bj < 0) break;
      chain.push(bj); cur = bj;
    }
    if (!chain.length) return null;
    for (let k = chain.length - 1; k >= 1; k--) {
      const j = chain[k];
      if (driveClear(ux, uy, tileX(j), tileY(j))) return [tileX(j), tileY(j)];
    }
    return [tileX(chain[0]), tileY(chain[0])];
  }

  // pick a field that leads towards (gx, gy): the objective field whose goal is nearest, or home
  function fieldFor(gx, gy) {
    let best = homeField, bd = hyp(homeX - gx, homeY - gy);
    for (const ob of OBJ) {
      const d = hyp(ob.x - gx, ob.y - gy);
      if (d < bd) { bd = d; best = ob.field; }
    }
    return best;
  }

  // steer towards a point; returns {throttle, steer} in engine units
  function steerTo(u, sp, gx, gy, opt) {
    const ux = u.x / FP, uy = u.y / FP;
    const dx = gx - ux, dy = gy - uy, d = hyp(dx, dy);
    const arrive = opt.arrive ?? 0.7;
    if (d < arrive) return { throttle: 0, steer: 0, arrived: true };
    const want = angOf(dx, dy);
    let e = angDiff(u.heading, want);
    let dir = 1;
    if (opt.reverseOk && Math.abs(e) > 1450 && d < (opt.reverseDist ?? 7)) { dir = -1; e = angDiff(u.heading, (want + HALF) % FULL); }
    const ae = Math.abs(e);
    let thr = ae > 850 ? 0 : ae > 420 ? 0.3 : ae > 160 ? 0.7 : 1;
    const vmax = sp.maxSpeed / FP, dec = (2 * sp.accel) / FP;
    const vAllow = Math.sqrt(2 * dec * Math.max(0, d - arrive * 0.5)) + 0.01;
    thr = Math.min(thr, vAllow / vmax);
    if (opt.maxThr !== undefined) thr = Math.min(thr, opt.maxThr);
    const steer = clamp(Math.round((e / sp.turnRate) * FP), -FP, FP);
    return { throttle: Math.round(dir * thr * FP), steer, arrived: false };
  }

  // drive to (gx, gy) using the precomputed fields when the straight line is blocked
  function travel(u, sp, gx, gy, opt) {
    const ux = u.x / FP, uy = u.y / FP;
    const d = hyp(gx - ux, gy - uy);
    let wx = gx, wy = gy;
    if (d > 1.5 && !driveClear(ux, uy, gx, gy)) {
      const f = opt.field || fieldFor(gx, gy);
      const wp = fieldWaypoint(ux, uy, f);
      if (wp) { wx = wp[0]; wy = wp[1]; }
    }
    const far = hyp(wx - gx, wy - gy) > 0.5;
    return steerTo(u, sp, wx, wy, far ? { ...opt, arrive: 0.45 } : opt);
  }

  // ---------------- fire control ----------------
  const VALUE = { mbt: 1.0, missile: 1.15, artillery: 1.1, apc: 0.85, scout: 0.7, engineer: 0.65, drone: 0.6 };

  function facingFrom(c, fromX, fromY) {
    const toShooter = angOf(fromX - c.x / FP, fromY - c.y / FP);
    const rel = Math.abs(angDiff(c.heading, toShooter));
    return rel <= FULL / 6 ? 0 : rel >= FULL / 3 ? 2 : 1;
  }

  // where to aim so a shell meets contact c (both in tiles); returns [x, y, flightTicks]
  function lead(ux, uy, c, sp) {
    const g = sp.gun;
    const v = c.speed / FP, hd = c.heading / ANG;
    const vx = v * Math.cos(hd), vy = v * Math.sin(hd);
    const cx = c.x / FP, cy = c.y / FP;
    const s = g.shellSpeed / FP, off = sp.radius / FP + 0.2;
    let t = 0;
    for (let k = 0; k < 3; k++) {
      const ax = cx + vx * t, ay = cy + vy * t;
      t = Math.max(0, hyp(ax - ux, ay - uy) - off) / s;
    }
    return [clamp(cx + vx * t, 0.2, W - 0.2), clamp(cy + vy * t, 0.2, H - 0.2), t];
  }

  // spread (angle units) of the next shot if we brake now
  function nextSpread(u, sp, braking, steerAbs) {
    const g = sp.gun;
    if (!g.moveDispersion) return 0;
    const v = Math.abs(u.speed);
    const next = braking ? Math.max(0, v - 2 * sp.accel) : v;
    const sf = next < 8 ? 0 : next / sp.maxSpeed;
    return Math.round(g.moveDispersion * Math.max(sf, steerAbs / FP / 2));
  }

  function pickTarget(u, sp, o, focus) {
    const g = sp.gun;
    if (!g || g.mode !== "direct") return null;
    const ux = u.x / FP, uy = u.y / FP;
    const ui = tIdx(ux, uy);
    let best = null;
    for (const c of o.contacts) {
      const air = isAir(c.kind);
      if (air && !g.antiAir) continue;
      const [ax, ay, ft] = lead(ux, uy, c, sp);
      const d = hyp(ax - ux, ay - uy);
      const ai = tIdx(ax, ay);
      let range = g.maxRange / FP;
      if (R.heightAdvantage && ui >= 0 && ai >= 0 && groundLevel(ui) - groundLevel(ai) >= R.heightAdvantage.minDelta) range *= R.heightAdvantage.rangeBonus / FP;
      if (d > range - 0.3) continue;
      if (!air && !shotClear(u, sp, ax, ay)) continue;
      const ang = Math.atan2(ay - uy, ax - ux);
      if (friendlyInLine(u, sp, ang, range, o.units)) continue;
      const cs = spec(c.kind);
      const facing = facingFrom(c, ux, uy);
      const raw = air && cs.damageTaken ? Math.round(g.damage * cs.damageTaken / FP) : g.damage;
      const dmg = Math.max(1, raw - cs.armor[facing]);
      const hp = Math.max(1, (c.hpFrac / FP) * cs.hp);
      const shots = Math.ceil(hp / dmg);
      const allow = Math.atan2(cs.radius / FP + 0.15 - Math.min(0.2, Math.abs(c.speed / FP) * ft * 0.08), d) * ANG;
      let score = (VALUE[c.kind] ?? 0.7) / shots;
      score *= 1.25 - 0.5 * (d / range);
      if (focus && focus.has(c.id)) score *= TUNE.focus;
      if (dmg <= 2) score *= 0.15; // armour shrugs it off
      if (!best || score > best.score) best = { c, ax, ay, d, ft, allow: Math.max(0.5, allow), score, dmg };
    }
    if (best || (u.ammo >= 0 && u.ammo <= GHOST.keepAmmo)) return best;
    // nobody in sight: a ground enemy that was standing still when we last saw it is probably still there
    // (house bots and many others hold position while they shoot from beyond our sensor range)
    for (const m of mem.values()) {
      if (m.dead || m.seen === T || T - m.seen > GHOST.age || isAir(m.kind)) continue;
      if (Math.abs(m.speed) > GHOST.still) continue;
      const ax = m.x / FP, ay = m.y / FP;
      const d = hyp(ax - ux, ay - uy);
      let range = g.maxRange / FP;
      const ai = tIdx(ax, ay);
      if (R.heightAdvantage && ui >= 0 && ai >= 0 && groundLevel(ui) - groundLevel(ai) >= R.heightAdvantage.minDelta) range *= R.heightAdvantage.rangeBonus / FP;
      if (d > range - 0.3 || d < 2) continue;
      if (!shotClear(u, sp, ax, ay)) continue;
      if (friendlyInLine(u, sp, Math.atan2(ay - uy, ax - ux), range, o.units)) continue;
      const cs = spec(m.kind);
      const dmg = Math.max(1, g.damage - cs.armor[facingFrom(m, ux, uy)]);
      if (dmg <= 2) continue;
      const shots = Math.ceil(Math.max(1, (m.hpFrac / FP) * cs.hp) / dmg);
      const score = ((VALUE[m.kind] ?? 0.7) / shots) * (1 - (T - m.seen) / (GHOST.age * 2));
      const allow = Math.atan2(cs.radius / FP + 0.1, d) * ANG;
      if (!best || score > best.score) best = { c: m, ax, ay, d, ft: 0, allow: Math.max(0.5, allow), score, dmg, ghost: true };
    }
    return best;
  }

  // ---------------- the plan ----------------
  function unitState(u) {
    let s = US.get(u.id);
    if (!s) { s = { lx: u.x, ly: u.y, stuck: 0, unstickUntil: -1, unstickSteer: FP, wantMove: false, weave: 1, weaveT: 0, tgt: 0, hp: u.hp, hitT: -1000 }; US.set(u.id, s); }
    return s;
  }

  function threatNear(x, y, radius, maxAge) {
    let t = 0;
    for (const m of liveEnemies(maxAge)) {
      const d = hyp(m.x / FP - x, m.y / FP - y);
      if (d < radius) t += (THREAT[m.kind] ?? 0.3) * (m.hpFrac / FP);
    }
    return t;
  }

  function friendsOf(u, alive) {
    const out = [];
    for (const f of alive) {
      if (f.id === u.id || isAir(f.kind)) continue;
      out.push([f.x / FP, f.y / FP]);
      const s = US.get(f.id);
      if (s && s.peek && T < s.peekUntil + 20) out.push(s.peek);
    }
    return out;
  }

  function seenInside(ob, o) {
    for (const c of o.contacts) if (hyp(c.x / FP - ob.x, c.y / FP - ob.y) <= ob.r + 0.5) return true;
    return false;
  }

  function nearestEnemy(x, y, maxAge, groundOnly) {
    let best = null, bd = BIG;
    for (const m of liveEnemies(maxAge)) {
      if (groundOnly && isAir(m.kind)) continue;
      const d = hyp(m.x / FP - x, m.y / FP - y);
      if (d < bd) { bd = d; best = m; }
    }
    return best ? { m: best, d: bd } : null;
  }

  // ---------------- per-unit behaviour ----------------
  function command(u, o, ctx) {
    const sp = spec(u.kind);
    const st = unitState(u);
    // a hit no bigger than a tank shell means a gun is shooting at us; bigger ones are missiles (moving does not help)
    if (u.hp < st.hp && st.hp - u.hp <= SHELL_HIT) st.hitT = T;
    st.hp = u.hp;
    const ux = u.x / FP, uy = u.y / FP;
    const ord = { id: u.id };
    const g = sp.gun;

    // 1) fire control (direct guns; lock-on missiles keep `target` every tick and fire once locked)
    let shot = null;
    if (g && g.lockTicks) missileOrders(u, sp, o, st, ord);
    else if (g && g.mode === "direct") shot = pickTarget(u, sp, o, ctx.focus);
    if (shot) {
      ord.aimAt = [P(shot.ax), P(shot.ay)];
      st.tgt = shot.c.id;
    } else {
      if (!(g && g.lockTicks)) st.tgt = 0;
      const ne = nearestEnemy(ux, uy, 200, !(g && g.antiAir));
      const look = ne ? [ne.m.x / FP, ne.m.y / FP] : ctx.lookAt;
      if (look && g && g.mode === "direct") ord.aimAt = [P(look[0]), P(look[1])];
    }

    // 2) movement goal
    let mv = null;
    const dodge = dodgeArtillery(u, sp, o);
    if (dodge) mv = dodge;
    else if (!o.canMove) mv = null;
    else if (T < st.unstickUntil) mv = { throttle: -FP, steer: st.unstickSteer >> 1 };
    else mv = ctx.move(u, sp, st, shot);

    // 3) brake for an accurate shot when the gun is almost ready
    let firing = false;
    if (shot && u.ammo !== 0) {
      const v = Math.abs(u.speed);
      const brakeTicks = Math.ceil(v / (2 * sp.accel));
      const hold = ctx.holdFire ? ctx.holdFire(u, shot) : false;
      if (!hold && u.reload <= brakeTicks + 1 && !dodge) {
        if (!ctx.fireOnMove || !ctx.fireOnMove(u, shot)) mv = { throttle: 0, steer: 0 };
      }
      if (u.reload === 0 && !hold) {
        const want = angOf(shot.ax - ux, shot.ay - uy);
        const aligned = Math.abs(angDiff(u.turret, want)) <= sp.turretRate + (g.aimTolerance || 0) - 1;
        // the firing tick sends no steer, so only the hull speed spreads the shot
        const braking = !mv || mv.throttle === 0;
        const spread = nextSpread(u, sp, braking, 0);
        const pHit = spread <= shot.allow ? 1 : (2 * shot.allow + 1) / (2 * spread + 1);
        if (aligned && pHit >= (ctx.minHit ?? 0.55)) { ord.fire = [P(shot.ax), P(shot.ay)]; firing = true; }
      }
    }
    if (mv && o.canMove) { ord.throttle = mv.throttle | 0; ord.steer = mv.steer | 0; }
    if (firing && ord.steer) ord.steer = 0;

    // stuck detection
    const moved = hyp(u.x - st.lx, u.y - st.ly) / FP;
    if (st.wantMove && moved < 0.012) st.stuck++;
    else st.stuck = Math.max(0, st.stuck - 2);
    if (u.blocked && st.wantMove) st.stuck++;
    if (st.stuck > 14 && T >= st.unstickUntil) { st.unstickUntil = T + 16; st.unstickSteer = -st.unstickSteer; st.stuck = 0; }
    st.wantMove = !!(ord.throttle && Math.abs(ord.throttle) > FP * 0.25);
    st.lx = u.x; st.ly = u.y;
    return ord;
  }

  function missileOrders(u, sp, o, st, ord) {
    const g = sp.gun, ux = u.x / FP, uy = u.y / FP;
    const lo = g.minRange / FP + 0.5, hi = g.maxRange / FP - 0.5;
    let best = null, bs = -1;
    for (const c of o.contacts) {
      const d = hyp(c.x / FP - ux, c.y / FP - uy);
      if (d < lo || d > hi) continue;
      const cs = spec(c.kind);
      const dmg = Math.max(1, g.damage * (cs.damageTaken ? cs.damageTaken / FP : 1) - cs.armor[facingFrom(c, ux, uy)]);
      let s = (VALUE[c.kind] ?? 0.7) / Math.ceil(Math.max(1, (c.hpFrac / FP) * cs.hp) / dmg);
      if (c.id === u.lockTarget) s *= 1.6 + u.lockTicks / 20; // keep a lock that is building
      if (s > bs) { bs = s; best = c; }
    }
    if (!best) { st.tgt = 0; return; }
    ord.target = best.id;
    st.tgt = best.id;
    if (u.lockTarget === best.id && u.lockTicks + 1 >= g.lockTicks && u.reload === 0 && u.ammo !== 0) ord.fire = true;
  }

  function dodgeArtillery(u, sp, o) {
    if (!o.incoming || !o.incoming.length || isAir(u.kind)) return null;
    const ux = u.x / FP, uy = u.y / FP;
    const splash = (R.units.artillery ? R.units.artillery.gun.splash : 3 * FP) / FP;
    let worst = null, wd = BIG;
    for (const s of o.incoming) {
      const d = hyp(s.x / FP - ux, s.y / FP - uy);
      if (d < splash + sp.radius / FP + 0.6 && d < wd) { wd = d; worst = s; }
    }
    if (!worst) return null;
    let ax = ux - worst.x / FP, ay = uy - worst.y / FP;
    if (hyp(ax, ay) < 0.05) { ax = Math.cos(u.heading / ANG); ay = Math.sin(u.heading / ANG); }
    const away = angOf(ax, ay);
    const e = angDiff(u.heading, away);
    if (Math.abs(e) <= 1024) return { throttle: FP, steer: clamp(Math.round((e / sp.turnRate) * FP), -FP, FP) };
    const e2 = angDiff(u.heading, (away + HALF) % FULL);
    return { throttle: -FP, steer: clamp(Math.round((e2 / sp.turnRate) * FP), -FP, FP) };
  }

  // keep the front armour towards the most dangerous enemy while standing
  function faceThreat(u, sp, x, y) {
    const want = angOf(x - u.x / FP, y - u.y / FP);
    const e = angDiff(u.heading, want);
    if (Math.abs(e) < 120) return { throttle: 0, steer: 0 };
    return { throttle: 0, steer: clamp(Math.round((e / sp.turnRate) * FP), -FP, FP) };
  }

  // ---------------- controller ----------------
  function hello(h) {
    R = h.rules; mySide = h.side;
    W = h.map.width; H = h.map.height; N = W * H;
    terr = h.map.terrain; hts = h.map.heights; gnd = h.map.ground || h.map.heights;
    urban = !!h.map.ground;
    pass = new Uint8Array(N);
    for (let i = 0; i < N; i++) pass[i] = (R.terrainSpeed[terr[i]] ?? 0) > 0 ? 1 : 0;
    HK = new Float64Array(N * 8); HV = new Int32Array(N * 8); HS = 0;
    computeClearance();
    computeCosts();
    const sp0 = h.map.spawns[mySide], sp1 = h.map.spawns[1 - mySide];
    homeX = sp0[0] + 0.5; homeY = sp0[1] + 0.5; foeX = sp1[0] + 0.5; foeY = sp1[1] + 0.5;
    homeField = makeField([nearestPassable(homeX, homeY, 4)]);
    SHELL_HIT = 0;
    for (const k in R.units) { const g = R.units[k].gun; if (g && g.mode === "direct" && !g.lockTicks) SHELL_HIT = Math.max(SHELL_HIT, g.damage); }
    setupObjectives(h);
    mem = new Map(); seenSmokes = new Set(); US = new Map(); T = 0; lastSay = -100;
  }

  function tick(o) {
    if (WORK > WORKMAX) WORKMAX = WORK;
    WORK = 0;
    T = o.tick;
    updateMemory(o);
    const alive = o.units.filter(u => u.alive);
    const mbts = alive.filter(u => u.kind === "mbt");
    const apc = alive.find(u => u.kind === "apc") || null;
    const centre = OBJ[centreIdx] || null;
    const flank = OBJ[flankIdx] || centre;
    const opens = (R.objectives && R.objectives.centreOpensAt) || 0;

    // who are we shooting at (focus fire)
    const focus = new Set();
    for (const u of alive) { const s = US.get(u.id); if (s && s.tgt) focus.add(s.tgt); }

    // is the APC in danger, and where are the enemies?
    const enemies = liveEnemies(160);
    const apcThreat = apc ? threatNear(apc.x / FP, apc.y / FP, 26, 160) : 0;
    let mbtNearApc = 0;
    if (apc) for (const m of mbts) if (hyp(m.x - apc.x, m.y - apc.y) / FP < 14) mbtNearApc++;
    const defendApc = !!apc && apcThreat >= 0.9 && mbtNearApc === 0;

    // anchor for the tank pair: the centre spots, or the APC's objective when it needs help
    let apcOb = flank, anchorOb;
    if (DOCTRINE === "together") {
      apcOb = centre && T >= opens - 150 ? centre : flank;
      anchorOb = centre || flank;
    } else if (DOCTRINE === "fortress") anchorOb = flank;
    else anchorOb = defendApc ? flank : centre || flank;
    const forward = defendApc || (DOCTRINE === "fortress" && anchorOb === flank);
    const lookAt = enemies.length ? null : [foeX, foeY];

    const orders = [];
    let mbtRank = 0;
    for (const u of alive) {
      let ctx;
      if (u.kind === "apc") {
        ctx = {
          focus, lookAt,
          minHit: 0.35,
          fireOnMove: () => true,
          move: (uu, sp, st) => {
            const ob = apcOb;
            if (!ob) return null;
            const threat = nearestEnemy(uu.x / FP, uu.y / FP, 60, true);
            const hpFrac = uu.hp / uu.maxHp;
            // retreat when badly hurt and enemy guns are near
            if (threat && threat.d < 24 && hpFrac < 0.45 && (THREAT[threat.m.kind] ?? 0) >= 0.8) {
              return travel(uu, sp, homeX, homeY, { field: homeField, arrive: 2 });
            }
            const towards = [homeX, homeY];
            const near = threat && threat.d < 32 && (THREAT[threat.m.kind] ?? 0) >= 0.8;
            if (near || T - st.hitT < 100) {
              // weave sideways inside the circle
              const tx = near ? threat.m.x / FP : foeX, ty = near ? threat.m.y / FP : foeY;
              const s1 = spotIn(ob, 0, 3, tx, ty), s2 = spotIn(ob, 0, -3, tx, ty);
              const goal = st.weave > 0 ? s1 : s2;
              const r = travel(uu, sp, goal[0], goal[1], { field: ob.field, arrive: 0.9, reverseOk: true, reverseDist: 7 });
              if (r.arrived) st.weave = -st.weave;
              return r;
            }
            const spot = spotIn(ob, ob === centre && DOCTRINE === "together" ? 4 : 2.5, 0, towards[0], towards[1]);
            const r = travel(uu, sp, spot[0], spot[1], { field: ob.field, arrive: 0.8, reverseOk: true });
            if (r.arrived) {
              const look = threat ? [threat.m.x / FP, threat.m.y / FP] : centre ? [centre.x, centre.y] : [foeX, foeY];
              return faceThreat(uu, sp, look[0], look[1]);
            }
            return r;
          },
        };
      } else if (u.kind === "mbt" || (g0(u) && g0(u).mode === "direct" && !g0(u).lockTicks)) {
        const rank = mbtRank++;
        ctx = {
          focus, lookAt,
          minHit: TUNE.minHit,
          move: (uu, sp, st, shot) => {
            const ob = anchorOb;
            const threat = nearestEnemy(uu.x / FP, uu.y / FP, 100, true);
            if (shot) {
              // in a firing position: turn the hull towards the gun that worries us most while reloading
              const danger = threat && (THREAT[threat.m.kind] ?? 0) >= 0.8 ? threat.m : shot.c;
              return faceThreat(uu, sp, danger.x / FP, danger.y / FP);
            }
            if (!ob) return null;
            // an enemy we could hit from a few tiles away: step out to a point with a clear shot
            const prey = nearestEnemy(uu.x / FP, uu.y / FP, 40, true);
            if (prey && prey.d < sp.gun.maxRange / FP + 6) {
              if (!st.peek || T >= st.peekUntil || st.peekTgt !== prey.m.id) {
                st.peek = findPeek(uu, sp, prey.m.x / FP, prey.m.y / FP, [ob.x, ob.y], ob.r + 7, friendsOf(uu, alive));
                st.peekUntil = T + 20; st.peekTgt = prey.m.id;
              }
              if (st.peek) {
                const r = travel(uu, sp, st.peek[0], st.peek[1], { field: ob.field, arrive: 0.6, reverseOk: true, reverseDist: 6 });
                if (!r.arrived) return r;
                return faceThreat(uu, sp, prey.m.x / FP, prey.m.y / FP);
              }
            } else st.peek = null;
            const lat = rank === 0 ? TUNE.lat : rank === 1 ? -TUNE.lat : 0;
            const hurt = T - st.hitT < 100;
            const os = o.objectives && o.objectives[ob.k];
            const hidden = !!os && os.state === "contested" && !seenInside(ob, o);
            if (hurt || hidden) {
              let goal = null;
              const old = nearestEnemy(uu.x / FP, uu.y / FP, 900, true);
              if (old && old.d < sp.gun.maxRange / FP + 4) {
                if (!st.probe || T >= st.probeUntil) {
                  st.probe = findPeek(uu, sp, old.m.x / FP, old.m.y / FP, [ob.x, ob.y], ob.r + 7, friendsOf(uu, alive));
                  st.probeUntil = T + 30;
                }
                goal = st.probe;
              }
              if (!goal && hidden) goal = [tileX(ob.goal), tileY(ob.goal)];
              if (!goal) goal = spotIn(ob, 2, (st.weave > 0 ? 1 : -1) * (TUNE.lat + 1.5), homeX, homeY);
              const r = travel(uu, sp, goal[0], goal[1], { field: ob.field, arrive: 0.7, reverseOk: true, reverseDist: 6 });
              if (r.arrived) { st.weave = -st.weave; st.probe = null; }
              return r;
            }
            const towards = forward ? [ob.x * 2 - foeX, ob.y * 2 - foeY] : [homeX, homeY];
            const spot = spotIn(ob, forward ? -1 : 2, lat, towards[0], towards[1]);
            const r = travel(uu, sp, spot[0], spot[1], { field: ob.field, arrive: 0.8, reverseOk: true });
            if (r.arrived) {
              const look = threat ? [threat.m.x / FP, threat.m.y / FP] : [foeX, foeY];
              return faceThreat(uu, sp, look[0], look[1]);
            }
            return r;
          },
        };
      } else {
        // other kinds (sparring variants, or the default squad if a draft is ever refused)
        const ob = anchorOb || flank;
        ctx = {
          focus, lookAt, minHit: 0.4, fireOnMove: () => true,
          move: (uu, sp) => {
            if (!ob) return null;
            if (uu.kind === "drone") {
              // spot from a stand-off point between our anchor and the enemy, away from anti-air guns
              const aa = nearestEnemy(uu.x / FP, uu.y / FP, 80, false);
              const ref = aa ? [aa.m.x / FP, aa.m.y / FP] : [foeX, foeY];
              let dx = ref[0] - ob.x, dy = ref[1] - ob.y;
              const l = hyp(dx, dy) || 1; dx /= l; dy /= l;
              const want = aa ? Math.max(0, l - 20) : 9;
              return steerTo(uu, sp, clamp(ob.x + dx * want, 1, W - 1), clamp(ob.y + dy * want, 1, H - 1), { arrive: 1.5 });
            }
            const back = uu.kind === "missile" || uu.kind === "artillery" ? 5 : 1;
            const spot = spotIn(ob, back, 0, homeX, homeY);
            const r = travel(uu, sp, spot[0], spot[1], { field: ob.field, arrive: 1.2, reverseOk: true });
            if (r.arrived) { const t = nearestEnemy(uu.x / FP, uu.y / FP, 100, true); if (t) return faceThreat(uu, sp, t.m.x / FP, t.m.y / FP); }
            return r;
          },
        };
      }
      let ord;
      try { ord = command(u, o, ctx); } catch (e) { if (globalThis.__KALE_DEBUG) throw e; ord = { id: u.id, throttle: 0, steer: 0 }; }
      if (u.kind === "artillery") artilleryFire(u, o, ord);
      orders.push(ord);
    }

    const out = { units: orders };
    const msg = T === 45 ? "Kale: APC holds our flank, tanks take the centre"
      : defendApc ? "Kale: tanks back to cover the APC" : null;
    if (msg && msg !== sayText && T - lastSay >= 40) { out.say = msg; sayText = msg; lastSay = T; }
    return out;
  }

  function g0(u) { return spec(u.kind) && spec(u.kind).gun; }

  function artilleryFire(u, o, ord) {
    const sp = spec(u.kind), g = sp.gun;
    if (!g || g.mode !== "indirect" || u.reload > 0 || u.ammo === 0) return;
    const ux = u.x / FP, uy = u.y / FP;
    let best = null, bd = BIG;
    for (const c of o.contacts) {
      if (isAir(c.kind)) continue;
      const d = hyp(c.x / FP - ux, c.y / FP - uy);
      if (d < g.minRange / FP + 1 || d > g.maxRange / FP - 1) continue;
      if (d < bd) { bd = d; best = c; }
    }
    if (!best) return;
    const flight = 40 + bd;
    const v = best.speed / FP, hd = best.heading / ANG;
    const ax = clamp(best.x / FP + v * Math.cos(hd) * flight * 0.7, 0.5, W - 0.5);
    const ay = clamp(best.y / FP + v * Math.sin(hd) * flight * 0.7, 0.5, H - 0.5);
    const d2 = hyp(ax - ux, ay - uy);
    if (d2 >= g.minRange / FP && d2 <= g.maxRange / FP) ord.fire = [P(ax), P(ay)];
  }

  globalThis.controller = {
    draft(h) {
      const d = h.draft;
      if (!d) return undefined;
      const pick = ["mbt", "apc", "mbt"];
      const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
      const ok = cost <= d.budget && pick.length >= d.min && pick.length <= d.max && pick.every(k => d.roster.includes(k));
      return ok ? pick : undefined;
    },
    hello,
    tick(o) {
      try { return tick(o); } catch (e) { if (globalThis.__KALE_DEBUG) throw e; return { units: [] }; }
    },
  };
  if (globalThis.__KALE_DEBUG) globalThis.controller._dbg = () => ({ OBJ, centreIdx, flankIdx, pass, clr, tcost, homeField, mem, US, homeX, homeY, foeX, foeY, W, H, shotClear, pickTarget, lead, friendlyInLine, work: () => WORKMAX, workNow: () => WORK });
})();
