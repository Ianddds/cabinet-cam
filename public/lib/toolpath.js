// Toolpaths for one nested sheet: dado/rabbet pockets first, then profiles
// (holes before outlines, smallest parts first), with optional onion skin.
// Z is relative to the material top (0 = top, negative = into the material);
// the post-processor shifts it if the machine is zeroed on the table.
import { stepoverOf, finishAllowOf } from './tools.js';
import { placedGeometry } from './nest.js';
import { ensureCCW, ensureCW, bbox, signedArea, pointInPolygon } from './geometry.js';
import { offset, union, intersect, difference, inRegion, area } from './clip.js';
import { usesSkin, usesTabs } from './settings.js';
import { machineTime } from './machine.js';

// chain order: a link up to this long from one leg into the next is fed at
// depth across floor not cut yet (it's pocket all the way), not lifted over
const CHAIN_LINK = 1.0;
function levels(target, step, minFirst = 0) {
  const out = [];
  const n = Math.max(1, Math.ceil(target / step - 1e-6));
  // compression bits: the first pass (the one that cuts the surface) is at
  // least minFirst - even past the stepdown (the bit's min stepdown wins; the
  // toolpath warns); the rest split what's left equally (once the surface is
  // cut their depth doesn't matter)
  const first = target / n;
  if (minFirst > 0 && n > 1 && first < minFirst - 1e-9) {
    const f = Math.min(minFirst, target);
    out.push(-f);
    if (target - f < 1e-6) return out;   // the min stepdown reaches the bottom: one pass
    for (const z of levels(target - f, step)) out.push(z - f);
    return out;
  }
  for (let i = 1; i <= n; i++) out.push(-Math.min(target, (target * i) / n));
  return out;
}

class PathBuilder {
  constructor(safeZ) {
    this.moves = [];
    this.safeZ = safeZ;
    this.z = safeZ;
    this.x = null; this.y = null;
  }
  // low: a move within one part, before it is cut free, only clears the
  // material top by hopZ instead of going up to safe Z (nothing to hit there)
  rapidTo(x, y, low = false) {
    if (low && this.x != null) {
      const hz = Math.min(this.hopZ ?? 0.1, this.safeZ);
      if (this.z !== hz) this.rapidZ(hz);
      this.moves.push({ g: 0, x, y, z: hz });
      this.x = x; this.y = y;
      return;
    }
    if (this.z < this.safeZ) this.retract();
    this.moves.push({ g: 0, x, y, z: this.safeZ });
    this.x = x; this.y = y;
  }
  retract() {
    this.moves.push({ g: 0, x: this.x, y: this.y, z: this.safeZ });
    this.z = this.safeZ;
  }
  // Plunge with the loaded tool: entry ipm down to the entry depth, then plunge/drill ipm.
  // top: where the material starts here. Below the sheet top (a stepdown into
  // floor an earlier level already cut) there's no face to enter: rapid down to
  // just above that floor and plunge the rest at plunge ipm, no slow entry.
  plunge(z, top = 0) {
    const t = this.tool || {};
    const df = t.drillFeed || t.plunge || 30;
    const ef = t.entryFeed || df;
    const ez = -(t.entryDepth || 0);
    const push = (zz, f) => { this.moves.push({ g: 1, x: this.x, y: this.y, z: zz, f, plunge: true, op: this.op }); this.z = zz; };
    if (top < -1e-9 && z < top + 1e-9) {
      if (this.z > top + 0.02 + 1e-9) this.rapidZ(top + 0.02);
      if (z < this.z - 1e-9) push(z, df);
      return;
    }
    if (this.z > ez + 1e-9 && z < ez - 1e-9) {
      push(ez, ef);
      push(z, df);
    } else {
      push(z, this.z > ez + 1e-9 ? ef : df);
    }
  }
  feed(x, y, f) {
    this.moves.push({ g: 1, x, y, z: this.z, f, op: this.op });
    this.x = x; this.y = y;
  }
  // feed in X, Y and Z together (a ramp)
  feed3(x, y, z, f, extra) {
    this.moves.push({ g: 1, x, y, z, f, op: this.op, ...extra });
    this.x = x; this.y = y; this.z = z;
  }
  // Go to (x,y,z): rapid when up, otherwise feed at depth if already there.
  startAt(x, y, z, low = false, top = 0) {
    const here = this.x !== null && Math.abs(this.x - x) < 1e-6 && Math.abs(this.y - y) < 1e-6;
    if (!here) this.rapidTo(x, y, low);
    else if (this.z < z - 1e-9) this.rapidZ(z); // already in the cut but deeper than this op wants
    if (this.z > 0.05) this.rapidZ(0.05); // rapid down to just above the surface
    if (z < this.z) this.plunge(z, top);
  }
  // Short move inside one pocket: lift just clear of the material top, move
  // over at that height, plunge. Never drags the tool sideways through stock.
  // height for a hop between cuts on one part: Hop height (at least 0.05",
  // never above safe Z); 0 = always safe Z
  hopHeight() {
    const h = this.hopZ ?? 0.1;
    return h > 0 ? Math.min(Math.max(h, 0.05), this.safeZ) : this.safeZ;
  }
  hopTo(x, y, z, top = 0) {
    // (hopOk: when set, a hop it turns down goes up to safe Z instead)
    const clear = this.hopOk && this.x != null && !this.hopOk([this.x, this.y], [x, y]) ? this.safeZ : this.hopHeight();
    if (this.x == null) { this.startAt(x, y, z, false, top); return; }
    if (this.z < clear) this.rapidZ(clear);
    this.moves.push({ g: 0, x, y, z: this.z });
    this.x = x; this.y = y;
    if (z < this.z) this.plunge(z, top);
  }
  toolchange(tool, note) {
    if (this.z < this.safeZ) this.retract();
    this.moves.push({ toolchange: true, tool, note });
    this.tool = tool;
  }
  // feed straight up (over a tab)
  lift(z, f) {
    this.moves.push({ g: 1, x: this.x, y: this.y, z, f, op: this.op });
    this.z = z;
  }
  rapidZ(z) {
    this.moves.push({ g: 0, x: this.x, y: this.y, z });
    this.z = z;
  }
  comment(text) { this.moves.push({ comment: text }); }
  // stop for the operator: spindle off, wait for continue (posts: M5 + M0 / C7 + PAUSE)
  pause(note) {
    if (this.z < this.safeZ) this.retract();
    this.moves.push({ pause: true, note });
  }
}

// A sampled loop that is a circle -> { cx, cy, d }, else null.
function asCircle(loop) {
  if (loop.length < 8) return null;
  const b = bbox(loop);
  if (Math.abs(b.w - b.h) > 0.004) return null;
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2, r = (b.w + b.h) / 4;
  for (const [x, y] of loop) if (Math.abs(Math.hypot(x - cx, y - cy) - r) > 0.003) return null;
  return { cx, cy, d: 2 * r };
}
const DRILL_TOL = 0.006; // inch

const distToSeg = (p, a, b) => {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-12;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
};
// inside the region, or on its boundary (within tol)
function inOrOn(p, loops, tol = 2e-3) {
  if (inRegion(p, loops)) return true;
  for (const l of loops) for (let k = 0; k < l.length; k++) if (distToSeg(p, l[k], l[(k + 1) % l.length]) < tol) return true;
  return false;
}

// Break an axis-aligned floor into legs: each grid cell joins the direction in
// which the floor runs longest through it, and cells are merged into strips.
// Returns [{ x0, y0, x1, y1, alongX }] or null if an edge isn't axis-aligned.
export function legsOf(floor, eps = 1e-4) {
  for (const l of floor) {
    for (let i = 0; i < l.length; i++) {
      const a = l[i], b = l[(i + 1) % l.length];
      if (Math.abs(a[0] - b[0]) > eps && Math.abs(a[1] - b[1]) > eps) return null;
    }
  }
  const uniq = (v) => v.sort((a, b) => a - b).filter((x, i, arr) => i === 0 || x - arr[i - 1] > eps);
  const xs = uniq(floor.flat().map((p) => p[0]));
  const ys = uniq(floor.flat().map((p) => p[1]));
  const nx = xs.length - 1, ny = ys.length - 1;
  const inF = [];
  for (let i = 0; i < nx; i++) {
    inF.push([]);
    for (let j = 0; j < ny; j++) inF[i].push(inRegion([(xs[i] + xs[i + 1]) / 2, (ys[j] + ys[j + 1]) / 2], floor));
  }
  // run length through each cell, horizontally and vertically
  const orient = inF.map((col) => col.map(() => null));
  for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) {
    if (!inF[i][j]) continue;
    let a = i, b = i;
    while (a > 0 && inF[a - 1][j]) a--;
    while (b < nx - 1 && inF[b + 1][j]) b++;
    let c = j, d = j;
    while (c > 0 && inF[i][c - 1]) c--;
    while (d < ny - 1 && inF[i][d + 1]) d++;
    orient[i][j] = xs[b + 1] - xs[a] >= ys[d + 1] - ys[c] ? 'H' : 'V';
  }
  const legs = [];
  // horizontal strips, then stack strips with identical x extents
  const hs = [];
  for (let j = 0; j < ny; j++) {
    let start = null;
    for (let i = 0; i <= nx; i++) {
      const on = i < nx && orient[i][j] === 'H';
      if (on && start === null) start = i;
      if (!on && start !== null) { hs.push({ x0: xs[start], x1: xs[i], y0: ys[j], y1: ys[j + 1] }); start = null; }
    }
  }
  for (const r of hs) {
    const m = legs.find((L) => L.alongX && Math.abs(L.x0 - r.x0) < eps && Math.abs(L.x1 - r.x1) < eps && Math.abs(L.y1 - r.y0) < eps);
    if (m) m.y1 = r.y1; else legs.push({ ...r, alongX: true });
  }
  // vertical strips, then place strips side by side with identical y extents
  const vs = [];
  for (let i = 0; i < nx; i++) {
    let start = null;
    for (let j = 0; j <= ny; j++) {
      const on = j < ny && orient[i][j] === 'V';
      if (on && start === null) start = j;
      if (!on && start !== null) { vs.push({ x0: xs[i], x1: xs[i + 1], y0: ys[start], y1: ys[j] }); start = null; }
    }
  }
  for (const r of vs) {
    const m = legs.find((L) => !L.alongX && Math.abs(L.y0 - r.y0) < eps && Math.abs(L.y1 - r.y1) < eps && Math.abs(L.x1 - r.x0) < eps);
    if (m) m.x1 = r.x1; else legs.push({ ...r, alongX: false });
  }
  return legs;
}

// Split round lobes (corner reliefs) off a pocket floor. A run of 2+ edges that
// aren't axis-aligned and whose chord is axis-aligned is treated as a circular
// lobe: it's replaced by its chord in the core, and returned as { c, r }.
// Anything else (real arcs) is left alone.
export function splitLobes(loops, eps = 1e-4) {
  const axis = (a, b) => Math.abs(a[0] - b[0]) < eps || Math.abs(a[1] - b[1]) < eps;
  const lobes = [];
  const core = loops.map((loop) => {
    const n = loop.length;
    let s0 = -1;
    for (let i = 0; i < n; i++) if (axis(loop[i], loop[(i + 1) % n])) { s0 = i; break; }
    if (s0 < 0) return loop;
    const L = loop.slice(s0 + 1).concat(loop.slice(0, s0 + 1)); // L[0] starts after an axis edge
    const out = [];
    let i = 0;
    while (i < n) {
      const p = L[i], q = L[(i + 1) % n];
      if (axis(p, q)) { out.push(p); i++; continue; }
      let k = i;
      while (k < n && !axis(L[k], L[(k + 1) % n])) k++;
      const run = L.slice(i, k + 1).concat(k + 1 > n ? [L[0]] : []);
      const first = run[0], last = run[run.length - 1];
      // overlapping reliefs merge into one run: split it at the cusps (sharp turns)
      const pieces = [];
      let st = 0;
      for (let m = 1; m < run.length - 1; m++) {
        const ax = run[m][0] - run[m - 1][0], ay = run[m][1] - run[m - 1][1];
        const bx = run[m + 1][0] - run[m][0], by = run[m + 1][1] - run[m][1];
        const cos = (ax * bx + ay * by) / ((Math.hypot(ax, ay) * Math.hypot(bx, by)) || 1);
        if (cos < 0.5) { pieces.push(run.slice(st, m + 1)); st = m; }   // > 60 degree turn
      }
      pieces.push(run.slice(st));
      const fits = pieces.map((pc) => {
        if (pc.length < 3) return null;
        const c = circumcentre(pc[0], pc[Math.floor(pc.length / 2)], pc[pc.length - 1]);
        if (!c) return null;
        const r = Math.hypot(pc[0][0] - c[0], pc[0][1] - c[1]);
        const m = pc[Math.floor(pc.length / 2)], ol = Math.hypot(m[0] - c[0], m[1] - c[1]) || 1;
        // a, b: the chord ends; out: the way the relief bulges (away from the dado)
        return { c, r, a: pc[0], b: pc[pc.length - 1], out: [(m[0] - c[0]) / ol, (m[1] - c[1]) / ol] };
      });
      if (axis(first, last) && fits.every((f) => f)) {
        lobes.push(...fits);
        out.push(first);           // chord replaces the arc(s)
      } else {
        for (let m = i; m < k; m++) out.push(L[m]);
      }
      i = k;
    }
    return out;
  });
  return { core, lobes };
}

// Is p a vertex of the loops where the boundary actually turns (not a point
// along a straight run)?
function isCornerOf(p, loops, tol = 1e-3) {
  for (const l of loops) {
    for (let i = 0; i < l.length; i++) {
      if (Math.hypot(l[i][0] - p[0], l[i][1] - p[1]) > tol) continue;
      const a = l[(i - 1 + l.length) % l.length], b = l[(i + 1) % l.length];
      const ux = p[0] - a[0], uy = p[1] - a[1], vx = b[0] - p[0], vy = b[1] - p[1];
      const s = (ux * vy - uy * vx) / ((Math.hypot(ux, uy) * Math.hypot(vx, vy)) || 1);
      return Math.abs(s) > 0.5;
    }
  }
  return false;
}

function circumcentre(a, b, c) {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-12) return null;
  const a2 = a[0] ** 2 + a[1] ** 2, b2 = b[0] ** 2 + b[1] ** 2, c2 = c[0] ** 2 + c[1] ** 2;
  return [(a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d,
          (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d];
}

// Legs from the dado walls Cabinet build tagged ({ cut, seg }). Each cut's
// walls give its direction and the band between them (one wall = a rabbet: the
// band runs from the wall across the floor on its side); the leg runs as far
// along that band as the floor does. Longest first; each leg gives up the
// squares an earlier leg already covers (leg.clip). Returns null if the walls
// don't explain the whole floor (then the shape decides, as before).
export function legsFromWalls(core, walls) {
  const eps = 1e-3;
  const fb = bbox(core.flat());
  const BIG = 1 + Math.max(fb.w, fb.h);
  const byCut = new Map();
  for (const wl of walls) {
    const [a, b] = wl.seg;
    const alongX = Math.abs(b[1] - a[1]) < eps && Math.abs(b[0] - a[0]) > eps;
    const alongY = Math.abs(b[0] - a[0]) < eps && Math.abs(b[1] - a[1]) > eps;
    if (!alongX && !alongY) continue;            // not square to the part: skip that wall
    const at = alongX ? a[1] : a[0];             // across-coordinate of the wall
    const lo = alongX ? Math.min(a[0], b[0]) : Math.min(a[1], b[1]);
    const hi = alongX ? Math.max(a[0], b[0]) : Math.max(a[1], b[1]);
    const k = wl.cut;
    if (!byCut.has(k)) byCut.set(k, []);
    byCut.get(k).push({ alongX, at, lo, hi });
  }
  const rect = (alongX, a0, a1, c0, c1) => alongX
    ? [[a0, c0], [a1, c0], [a1, c1], [a0, c1]]
    : [[c0, a0], [c0, a1], [c1, a1], [c1, a0]];
  const legs = [];
  for (const ws of byCut.values()) {
    const alongX = ws[0].alongX;
    if (ws.some((w) => w.alongX !== alongX)) continue;
    const ats = ws.map((w) => w.at);
    let c0 = Math.min(...ats), c1 = Math.max(...ats);
    const lo = Math.min(...ws.map((w) => w.lo)), hi = Math.max(...ws.map((w) => w.hi));
    if (c1 - c0 < eps) {
      // one wall (rabbet): the floor is on one side of it; go across to the floor's edge
      // which side the floor is on: probed beside each piece of the wall, where
      // the other side is material (the middle of the run can be where a groove
      // opens off the rabbet, floor both sides)
      let dir = 0;
      for (const w of ws.slice().sort((p, q) => (q.hi - q.lo) - (p.hi - p.lo))) {
        const mid = (w.lo + w.hi) / 2;
        const probe = (d) => inRegion(alongX ? [mid, c0 + d] : [c0 + d, mid], core);
        const pp = probe(0.01), pm = probe(-0.01);
        if (pp !== pm) { dir = pp ? 1 : -1; break; }
      }
      if (!dir) continue;
      const strip = intersect(core, [rect(alongX, lo, hi, c0, c0 + dir * BIG)]);
      if (!strip.length) continue;
      const sb = bbox(strip.flat());
      const far = alongX ? (dir > 0 ? sb.y1 : sb.y0) : (dir > 0 ? sb.x1 : sb.x0);
      c0 = Math.min(c0, far); c1 = Math.max(c1, far);
    }
    // run along the band as far as the floor goes (past reliefs that shortened the walls)
    const band = intersect(core, [rect(alongX, (alongX ? fb.x0 : fb.y0) - 1, (alongX ? fb.x1 : fb.y1) + 1, c0 + eps, c1 - eps)]);
    const mine = band.filter((l) => {
      const lb = bbox(l);
      const l0 = alongX ? lb.x0 : lb.y0, l1 = alongX ? lb.x1 : lb.y1;
      return l1 >= lo - eps && l0 <= hi + eps;   // the piece the walls belong to
    });
    if (!mine.length) continue;
    const mb = bbox(mine.flat());
    const a0 = alongX ? mb.x0 : mb.y0, a1 = alongX ? mb.x1 : mb.y1;
    legs.push(alongX ? { x0: a0, y0: c0, x1: a1, y1: c1, alongX, len: a1 - a0, wlo: lo, whi: hi }
                     : { x0: c0, y0: a0, x1: c1, y1: a1, alongX, len: a1 - a0, wlo: lo, whi: hi });
  }
  if (!legs.length) return null;
  legs.sort((p, q) => q.len - p.len);
  const box = (lg) => [[lg.x0, lg.y0], [lg.x1, lg.y0], [lg.x1, lg.y1], [lg.x0, lg.y1]];
  // every bit of floor must belong to some leg, or the records are incomplete
  const left = difference(core, union(legs.map(box), [], 'nonzero')).filter((l) => area([l]) > 1e-3);
  if (left.length) return null;
  // A leg that ends inside another leg running straight across it (a drawer's
  // bottom groove ending in its end rabbet, a back groove ending in the bottom
  // rabbet): the floor carries on past its walls only because the other leg is
  // cut there. It stops at the end of its own walls (stopLo / stopHi): the leg
  // across cuts that square, and this one's rows don't run on through it and out
  // of the part.
  for (const lg of legs) {
    for (const hiEnd of [false, true]) {
      const w = hiEnd ? lg.whi : lg.wlo;
      const end = lg.alongX ? (hiEnd ? lg.x1 : lg.x0) : (hiEnd ? lg.y1 : lg.y0);
      if (Math.abs(end - w) < eps || (hiEnd ? end < w : end > w)) continue;
      const sb = lg.alongX ? { x0: Math.min(w, end), x1: Math.max(w, end), y0: lg.y0, y1: lg.y1 }
                           : { x0: lg.x0, x1: lg.x1, y0: Math.min(w, end), y1: Math.max(w, end) };
      const across = legs.find((o) => o !== lg && o.alongX !== lg.alongX &&
        o.x0 <= sb.x0 + eps && o.x1 >= sb.x1 - eps && o.y0 <= sb.y0 + eps && o.y1 >= sb.y1 - eps &&
        (o.alongX ? o.x0 < sb.x0 - eps && o.x1 > sb.x1 + eps : o.y0 < sb.y0 - eps && o.y1 > sb.y1 + eps));
      if (!across) continue;
      if (lg.alongX) { if (hiEnd) lg.x1 = w; else lg.x0 = w; } else if (hiEnd) lg.y1 = w; else lg.y0 = w;
      if (hiEnd) lg.stopHi = true; else lg.stopLo = true;
      lg.len = lg.alongX ? lg.x1 - lg.x0 : lg.y1 - lg.y0;
    }
  }
  // each square where two legs cross belongs to one of them: the leg that runs
  // on through it on both sides when the other ends there, else the longer one
  const thru = (lg, J) => (lg.alongX ? lg.x0 < J.x0 - eps && lg.x1 > J.x1 + eps : lg.y0 < J.y0 - eps && lg.y1 > J.y1 + eps);
  legs.forEach((lg, i) => {
    const lose = [], loseRun = [];
    legs.forEach((o, k) => {
      if (o === lg) return;
      const J = { x0: Math.max(lg.x0, o.x0), y0: Math.max(lg.y0, o.y0), x1: Math.min(lg.x1, o.x1), y1: Math.min(lg.y1, o.y1) };
      if (J.x1 - J.x0 < eps || J.y1 - J.y0 < eps) return;
      const mine = thru(lg, J), theirs = thru(o, J);
      // (clipRun, for straight wall rows: a square at the end of this leg goes
      // with its run-out past the part edge, else the rows stub out into the air
      // there and turn back)
      const Jx = { ...J };
      if (lg.alongX) { if (J.x0 - lg.x0 < eps) Jx.x0 -= 1; if (lg.x1 - J.x1 < eps) Jx.x1 += 1; }
      else { if (J.y0 - lg.y0 < eps) Jx.y0 -= 1; if (lg.y1 - J.y1 < eps) Jx.y1 += 1; }
      if ((theirs && !mine) || (mine === theirs && k < i)) { lose.push(box(J)); loseRun.push(box(Jx)); }   // longer first (sorted)
    });
    if (lose.length) { lg.clip = union(lose, [], 'nonzero'); lg.clipRun = union(loseRun, [], 'nonzero'); }
  });
  return legs;
}

// Zig-zag rows over a region; returns chains (polylines), one plunge each.
// range: [lo, hi] tool-centre limits across the rows (wall to wall of the leg);
// default = the region's extent.
function planRows(allowed, alongX, step, link = true, range = null, dropEnds = false) {
  const sw = (pts) => (alongX ? pts : pts.map(([x, y]) => [y, x]));
  const A = allowed.map(sw);
  const ab = bbox(A.flat());
  const eps = 1e-4;
  const lo0 = range ? Math.max(range[0], ab.y0) : ab.y0;
  const hi0 = range ? Math.min(range[1], ab.y1) : ab.y1;
  const span = Math.max(0, hi0 - lo0 - 2 * eps);
  const n = span < 1e-6 ? 1 : Math.ceil(span / step - 1e-9) + 1;
  const rows = [];
  for (let i = 0; i < n; i++) {
    // dropEnds: the outermost rows run on the region's edge, where a wall lap goes anyway
    if (dropEnds && n > 1 && (i === 0 || i === n - 1)) continue;
    const y = n === 1 ? (lo0 + hi0) / 2 : lo0 + eps + (span * i) / (n - 1);
    const xs = [];
    for (const l of A) {
      for (let k = 0; k < l.length; k++) {
        const [x1, y1] = l[k], [x2, y2] = l[(k + 1) % l.length];
        if ((y1 - y) * (y2 - y) < 0) xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
      }
    }
    xs.sort((p, q) => p - q);
    const segs = [];
    for (let k = 0; k + 1 < xs.length; k += 2) segs.push({ y, a: xs[k], b: xs[k + 1], used: false });
    rows.push(segs);
  }
  const safe = (p, q) => {
    const L = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const nS = Math.max(4, Math.ceil(L / 0.02));
    for (let k = 1; k < nS; k++) {
      const t = k / nS;
      if (!inOrOn([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t], A)) return false;
    }
    return true;
  };
  const chains = [];
  for (let i = 0; i < rows.length; i++) {
    for (const seg of rows[i]) {
      if (seg.used) continue;
      seg.used = true;
      const pts = [[seg.a, seg.y], [seg.b, seg.y]];
      for (let j = i + 1; link && j < rows.length; j++) {
        const end = pts[pts.length - 1];
        const near = (c) => Math.min(Math.abs(c.a - end[0]), Math.abs(c.b - end[0]));
        let linked = false;
        for (const c of rows[j].filter((c) => !c.used).sort((p, q) => near(p) - near(q))) {
          const nearB = Math.abs(c.b - end[0]) <= Math.abs(c.a - end[0]);
          const s0 = nearB ? [c.b, c.y] : [c.a, c.y];
          const s1 = nearB ? [c.a, c.y] : [c.b, c.y];
          if (safe(end, s0)) { c.used = true; pts.push(s0, s1); linked = true; break; }
        }
        if (!linked) break;
      }
      chains.push(sw(pts));
    }
  }
  return chains;
}


// ---- inside-out spiral for pockets with a closed end ----
// Rings: the tool-centre region's boundary (the wall lap) and its inward offsets
// a stepover apart, then 0.9 r apart until nothing is left, so the middle is
// always reached. The cut starts on the innermost ring and morphs out one ring
// per revolution (each point slides from the inner ring toward the outer one as
// it goes round, so there's no stepover move), then finishes with one full lap
// of the walls, dipping into the corner reliefs on the way. Every wall and
// end is finished by that one lap: no row ends against a wall, so no bumps.

// loop starting exactly at its nearest point to pos
function loopFrom(loop, pos) {
  const n = nearestOnLoop(loop, pos);
  const a = loop[n.i], b = loop[(n.i + 1) % loop.length];
  if (dist(n.p, a) < 1e-6) return loop.slice(n.i).concat(loop.slice(0, n.i));
  if (dist(n.p, b) < 1e-6) { const k = (n.i + 1) % loop.length; return loop.slice(k).concat(loop.slice(0, k)); }
  return [n.p, ...loop.slice(n.i + 1), ...loop.slice(0, n.i + 1)];
}
const perimeter = (loop) => loop.reduce((a, p, i) => a + dist(p, loop[(i + 1) % loop.length]), 0);
// point at normalised arc length u (0..1) on a closed loop that starts at loop[0]
function atU(loop, cum, total, u) {
  const t = u * total;
  let i = 0;
  while (i < loop.length - 1 && cum[i + 1] < t) i++;
  const a = loop[i], b = loop[(i + 1) % loop.length];
  const L = cum[i + 1] - cum[i] || 1e-12;
  const f = Math.max(0, Math.min(1, (t - cum[i]) / L));
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}
function cumOf(loop) {
  const cum = [0];
  for (let i = 0; i < loop.length; i++) cum.push(cum[i] + dist(loop[i], loop[(i + 1) % loop.length]));
  return cum;
}
// drop points that sit on the straight line between their neighbours
function simplify(pts, tol = 0.0005) {
  if (pts.length < 3) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    if (distToSeg(pts[i], out[out.length - 1], pts[i + 1]) > tol) out.push(pts[i]);
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// One lap of the tool-centre region's boundary (the walls and closed ends),
// starting at its nearest point to pos, taking each corner relief where the
// lap passes it. Returns [[x, y, tag]] from the start point round to it again.
function wallLapPath(R0, pos, plunges, inside) {
  const path = [];
  const push = (p, tag) => {
    const last = path[path.length - 1];
    if (!last || dist(last, p) > 1e-7 || tag === 'hop') path.push([p[0], p[1], tag]);
  };
  // the wall lap, with each corner relief taken where the lap passes it
  const W = loopFrom(R0, pos);
  push(W[0]);
  const stops = [];   // { i, t, moves }
  const cW = cumOf(W);
  const leftover = [];
  for (const q of plunges) {
    const target = q.approach ? q.approach[1] : q.c;
    const n = nearestOnLoop(W, target);
    const legOk = (a, b) => { for (let k = 0; k <= 20; k++) { const p = [a[0] + ((b[0] - a[0]) * k) / 20, a[1] + ((b[1] - a[1]) * k) / 20]; if (!inside(p) && dist(p, q.c) > q.slack + 0.015 && !(q.approach && distToSeg(p, q.approach[0], q.approach[1]) <= 0.015)) return false; } return true; };
    // straight in from the lap's corner when that's right there (no back-and-forth)
    const vi = [n.i, (n.i + 1) % W.length].find((i) => dist(W[i], n.p) < 0.05 && legOk(W[i], q.c));
    if (vi !== undefined) { stops.push({ s: cW[vi], p: W[vi], via: [q.c] }); continue; }
    const via = q.approach ? [q.approach[1], q.c, q.approach[1]] : [q.c];
    const seq = [n.p, ...via, n.p];
    if (seq.every((p, k) => k === 0 || legOk(seq[k - 1], p))) stops.push({ s: cW[n.i] + dist(W[n.i], n.p), p: n.p, via });
    else leftover.push(q);
  }
  stops.sort((a, b) => a.s - b.s);
  let si = 0;
  const emitStopsUpTo = (s) => {
    while (si < stops.length && stops[si].s <= s + 1e-9) {
      const st = stops[si++];
      push(st.p);
      for (const v of st.via) push(v, 'relief');
      push(st.p, 'relief');
    }
  };
  for (let i = 1; i <= W.length; i++) {
    emitStopsUpTo(cW[i] - 1e-9);
    push(W[i % W.length]);
  }
  emitStopsUpTo(Infinity);
  // reliefs the lap can't reach at depth: hop to them
  for (const q of leftover) { push(q.c, 'hop'); }
  return path;
}

// style: 'spiral' (morphs out one ring per revolution, then a wall lap) or
// 'rings' (the middle line once, then each ring lapped, inside out)
function spiralPlan(allowed, tool, plunges, climb, style = 'spiral', fromTip = 0) {
  const r = tool.dia / 2;
  const step = tool.dia * stepoverOf(tool);   // as typed in the tool library
  const keep = (ls) => ls.filter((l) => area([l]) > 1e-7);
  const inset = (d) => (d <= 0 ? keep(allowed) : keep(offset(allowed, -d, 'round')));
  // how deep the region goes (largest inset that leaves something)
  let lo = 0, hi = 0.05;
  while (inset(hi).length && hi < 100) { lo = hi; hi *= 2; }
  for (let k = 0; k < 14; k++) { const m = (lo + hi) / 2; if (inset(m).length) lo = m; else hi = m; }
  const dMax = lo;
  // rings evenly spaced from the wall lap in to the middle, no more than a
  // stepover apart; the middle itself is a thin loop round the centre line
  const n = Math.max(1, Math.ceil((dMax - 1e-3) / step));
  const sp = dMax / n;
  const ringsRaw = [];
  for (let k = 0; k < n; k++) ringsRaw.push(inset(k * sp));
  const mid = inset(Math.max(0, dMax - 0.004));
  if (!mid.length || mid.length !== 1 || ringsRaw.some((rg) => rg.length !== 1)) return null;  // islands: rows instead
  const R = ringsRaw.map((rg) => windFor(rg[0], rg, climb));
  const M = windFor(mid[0], mid, climb);
  const inside = (p) => inOrOn(p, allowed, 3e-3);
  const path = [];   // [x, y, tag]  tag: 'relief' | 'hop'
  const push = (p, tag) => {
    const last = path[path.length - 1];
    if (!last || dist(last, p) > 1e-7 || tag === 'hop') path.push([p[0], p[1], tag]);
  };
  // the middle line: from one tip to the other along one side of the thin loop
  let ia = 0, ib = 0, best = -1;
  for (let i = 0; i < M.length; i++) for (let j = i + 1; j < M.length; j++) {
    const d = dist(M[i], M[j]);
    if (d > best) { best = d; ia = i; ib = j; }
  }
  if (fromTip) [ia, ib] = [ib, ia];   // start from the other end
  const Mloop = loopFrom(M, M[ia]);
  const kb = (ib - ia + M.length) % M.length;
  const segLegOk = (a, b) => { for (let k = 0; k <= 20; k++) if (!inside([a[0] + ((b[0] - a[0]) * k) / 20, a[1] + ((b[1] - a[1]) * k) / 20])) return false; return true; };
  push(Mloop[0]);
  // one ring (most dados): the middle line, then the wall lap. A morph would
  // only add a revolution and bring the bit back to where it started.
  if (style === 'rings' || n === 1) {
    for (let i = 1; i <= kb; i++) push(Mloop[i]);
    for (let k = n - 1; k >= 0; k--) {
      const pos = path[path.length - 1];
      const L = loopFrom(R[k], pos);
      push(L[0], segLegOk(pos, L[0]) ? undefined : 'hop');
      if (k > 0) { for (let i = 1; i < L.length; i++) push(L[i]); push(L[0]); }
    }
  } else {
    // morph out: each point slides from the inner ring to the outer one over
    // one revolution, matched by share of the way round
    const morph = (Iin, Oin) => {
      const pos = path[path.length - 1];
      const I = loopFrom(Iin, pos), O = loopFrom(Oin, pos);
      const cI = cumOf(I), cO = cumOf(O), tI = cI[cI.length - 1], tO = cO[cO.length - 1];
      const N = Math.max(64, Math.ceil(Math.max(tI, tO) / 0.04));
      const rev = [];
      for (let j = 0; j <= N; j++) {
        const u = j / N;
        const a = atU(I, cI, tI, u), b = atU(O, cO, tO, u);
        const q = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
        if (!inside(q)) return false;
        rev.push(q);
      }
      for (const q of simplify(rev).slice(1)) push(q);
      return true;
    };
    let cur = M;
    for (let k = n - 1; k >= 0; k--) {
      if (!morph(cur, R[k])) {
        // too different to morph safely: lap this ring and step out
        const pos = path[path.length - 1];
        const I = loopFrom(cur, pos);
        for (let i = 1; i < I.length; i++) push(I[i]);
        push(I[0]);
        const O = loopFrom(R[k], I[0]);
        push(O[0], segLegOk(I[0], O[0]) ? undefined : 'hop');
      }
      cur = R[k];
    }
  }
  for (const q of wallLapPath(R[0], path[path.length - 1], plunges, inside)) push(q, q[2]);
  return { path, rings: n };
}

// ===================== pockets =====================
// Pockets on a part that touch (a dado running into the back groove, drawer
// end dados meeting the bottom groove) are one operation. It is cut a depth
// level at a time, shallowest first; at each level the area to clear is every
// floor that goes at least that deep. Each level is cleared first, then its
// finished edges are cut:
//   finished edge = a wall (or the step down to a deeper floor) - part material
//                   on the far side; open edge = the part's own edge (air)
//   clearing      = rows along each leg (never across it), farthest from the
//                   finished edges first and working toward them: a dado from
//                   the middle out, a rabbet from its open edge in to its wall
//   finishing     = one pass along the finished edges only, through the corner
//                   reliefs, carried half the bit past any open edge it runs to
// Rows that would run along a finished edge are left to the finishing pass, so
// nothing extra is cut. Round / odd shapes enclosed all round (hinge cups) are a
// morphed spiral from the middle, which ends with the finishing lap.

// Where the tool centre may go at one level: it only touches this floor or the
// air outside the part, and runs at most ext past an open edge, straight on.
// openExtra: areas inside the part the bit may also run into at this depth
// (already cleared at least this deep, or a deeper pocket cut later)
const FREE_CLOSE = 0.002;
function centreRegion(floorIn, g, r, ext, openExtra = [], avoid = []) {
  const partRegion = difference([g.outline], g.holes);
  // a modelled floor can run past the part's edge: only the part counts
  const floor = intersect(floorIn, partRegion).filter((l) => area([l]) > 1e-7);
  if (!floor.length) return { allowed: [], partRegion, floor };
  const isOpen = (p) => !inRegion(p, partRegion) || (openExtra.length > 0 && inRegion(p, openExtra));
  const fb = bbox(floor.flat());
  const pad = r + ext + 0.25;
  const zone = [[fb.x0 - pad, fb.y0 - pad], [fb.x1 + pad, fb.y0 - pad], [fb.x1 + pad, fb.y1 + pad], [fb.x0 - pad, fb.y1 + pad]];
  const outside = difference([zone], partRegion);
  // (clipper's own output: outers and holes already wound opposite ways)
  // (closed by a hair: a floor that ends on the part's edge can come out a few
  // millionths short of the outside, leaving a hairline gap that would stop the
  // run-out at the edge; growing then shrinking by the same amount closes it and
  // moves no edge)
  const free = offset(offset(union([...floor, ...outside, ...openExtra], [], 'nonzero'), FREE_CLOSE, 'miter'), -FREE_CLOSE, 'miter');
  // (half a thou short of the radius: a groove exactly the bit's width keeps a
  // centre line to cut along instead of vanishing; no wall moves measurably)
  const eroded = offset(free, -(r - BIT_FIT), 'round');
  // the band the centre uses inside the floor, pushed straight out (never
  // sideways) from each of its edges that lies on the part's edge
  const band = intersect(eroded, floor).filter((l) => area([l]) > 1e-7);
  const quads = [];
  for (const l of band.map(ensureCCW)) {
    for (let k = 0; k < l.length; k++) {
      const a = l[k], b = l[(k + 1) % l.length];
      const L = dist(a, b);
      if (L < 1e-6) continue;
      const n = [(b[1] - a[1]) / L, -(b[0] - a[0]) / L];
      const m = [(a[0] + b[0]) / 2 + n[0] * 0.01, (a[1] + b[1]) / 2 + n[1] * 0.01];
      const mi = [(a[0] + b[0]) / 2 - n[0] * 0.01, (a[1] + b[1]) / 2 - n[1] * 0.01];
      if (!isOpen(m) || isOpen(mi)) continue;   // only edges facing open space
      quads.push(ensureCCW([a, b, [b[0] + n[0] * ext, b[1] + n[1] * ext], [a[0] + n[0] * ext, a[1] + n[1] * ext]]));
    }
  }
  const reach = union([...band.map(ensureCCW), ...quads], [], 'nonzero');
  // never more than ext past the part's own edge (some modelled floors run past it)
  let allowed = intersect(intersect(eroded, reach), offset([g.outline], ext + 1e-3, 'miter')).filter((l) => area([l]) > 1e-6);
  // a run-out never reaches the next part (bit edge stays 0.03 clear of it)
  let clipped = false;
  if (avoid.length) {
    const before = area(allowed);
    allowed = difference(allowed, avoid).filter((l) => area([l]) > 1e-6);
    clipped = before - area(allowed) > 1e-5;
  }
  return { allowed, partRegion, floor, isOpen, clipped };
}

// Corner reliefs (round lobes drawn for a 1/4 bit) -> where the loaded bit cuts
// them: centre on the dado's end line, one radius in from the side wall.
// Only real reliefs: small round lobes (drawn for a bit up to RELIEF_MAX_R) whose
// removal leaves most of the floor. A curved pocket's arcs aren't reliefs: then
// the floor is kept whole and gets no relief plunges.
const RELIEF_MAX_R = 0.3;
function reliefsOf(floor, r, warnings, label, tool) {
  const split = splitLobes(floor);
  const real = split.lobes.length && split.lobes.every((lb) => lb.r <= RELIEF_MAX_R) && area(split.core) >= 0.5 * area(floor);
  const core = real ? split.core : floor;
  const lobes = real ? split.lobes : [];
  const plunges = [];
  for (const lb of lobes) {
    const corner = [lb.a, lb.b].filter((e) => isCornerOf(e, core));
    if (corner.length === 1) {
      const e = corner[0], o = e === lb.a ? lb.b : lb.a;
      const L = Math.hypot(o[0] - e[0], o[1] - e[1]) || 1;
      const c = [e[0] + ((o[0] - e[0]) / L) * r, e[1] + ((o[1] - e[1]) / L) * r];
      const into = [c[0] - lb.out[0] * (r + 0.01), c[1] - lb.out[1] * (r + 0.01)];
      plunges.push({ c, approach: [c, into], slack: 0 });
    } else if (lb.r >= r - 0.004) {
      plunges.push({ c: lb.c, slack: Math.max(0, lb.r - r) });
    } else {
      warnings.push(`${label}: couldn't place a corner relief (R${lb.r.toFixed(3)}) for the ${tool.dia}" dado tool — not cut`);
    }
  }
  return { core, plunges };
}

// floor boundary edges with part material on the far side
function finishedEdges(floor, isOpen) {
  const out = [];
  for (const l of floor) {
    for (let k = 0; k < l.length; k++) {
      const a = l[k], b = l[(k + 1) % l.length];
      const L = dist(a, b);
      if (L < 1e-6) continue;
      const n = [(b[1] - a[1]) / L, -(b[0] - a[0]) / L];
      // classify along the edge: one edge can be open in the middle and a wall
      // at its ends (a groove whose side opens into a notch)
      const ns = Math.max(1, Math.ceil(L / 0.05));
      const cls = [];
      for (let i = 0; i < ns; i++) {
        const m = [a[0] + ((b[0] - a[0]) * (i + 0.5)) / ns, a[1] + ((b[1] - a[1]) * (i + 0.5)) / ns];
        const s1 = [m[0] + n[0] * 0.01, m[1] + n[1] * 0.01], s2 = [m[0] - n[0] * 0.01, m[1] - n[1] * 0.01];
        cls.push(!isOpen(inRegion(s1, floor) ? s2 : s1));
      }
      let i0 = 0;
      for (let i = 1; i <= ns; i++) {
        if (i < ns && cls[i] === cls[i0]) continue;
        out.push({ a: [a[0] + ((b[0] - a[0]) * i0) / ns, a[1] + ((b[1] - a[1]) * i0) / ns], b: [a[0] + ((b[0] - a[0]) * i) / ns, a[1] + ((b[1] - a[1]) * i) / ns], finished: cls[i0] });
        i0 = i;
      }
    }
  }
  return out;
}

// The finishing passes: the parts of the centre region's boundary that run
// along finished edges, as chains; carried on past an open edge by up to ext.
// Wind a boundary loop of a region so the region is on its right (climb with a
// clockwise spindle: the wall is on the cutter's left) or on its left
// (conventional). Works for outer boundaries and islands alike.
function windFor(loop, region, climb) {
  let best = 0, bi = 0;
  for (let i = 0; i < loop.length; i++) { const d = dist(loop[i], loop[(i + 1) % loop.length]); if (d > best) { best = d; bi = i; } }
  const a = loop[bi], b = loop[(bi + 1) % loop.length], L = best || 1;
  const right = [(a[0] + b[0]) / 2 + ((b[1] - a[1]) / L) * 0.005, (a[1] + b[1]) / 2 - ((b[0] - a[0]) / L) * 0.005];
  const onRight = inRegion(right, region);
  return onRight === climb ? loop : loop.slice().reverse();
}

function finishChains(allowed, edges, isOpen, r, ext, climb) {
  const fin = edges.filter((e) => e.finished);
  const dTo = (p, list) => list.reduce((m, e) => Math.min(m, distToSeg(p, e.a, e.b)), Infinity);
  const chains = [];
  for (const raw of allowed) {
    const loop = windFor(raw, allowed, climb);
    // pieces of at most 0.05
    const pts = [];
    for (let k = 0; k < loop.length; k++) {
      const a = loop[k], b = loop[(k + 1) % loop.length];
      const n = Math.max(1, Math.ceil(dist(a, b) / 0.05));
      for (let i = 0; i < n; i++) pts.push([a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
    }
    const N = pts.length;
    const isFin = pts.map((p, i) => {
      const q = pts[(i + 1) % N], m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
      return dTo(m, fin) <= r + 0.012;
    });
    if (isFin.every(Boolean)) { chains.push({ pts: simplify(pts.concat([pts[0]])).slice(0, -1), closed: true }); continue; }
    if (!isFin.some(Boolean)) continue;
    // carry a run on past an open edge: following pieces outside the part,
    // straight on, up to ext
    const outsidePart = (i) => { const p = pts[i % N], q = pts[(i + 1) % N]; return isOpen([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]); };
    const dirOf = (i) => { const p = pts[(i + N) % N], q = pts[(i + 1 + N) % N]; const L = dist(p, q) || 1; return [(q[0] - p[0]) / L, (q[1] - p[1]) / L]; };
    const keep = isFin.slice();
    for (let i = 0; i < N; i++) {
      if (!isFin[i]) continue;
      if (!isFin[(i + 1) % N]) {           // run ends after piece i: carry forward
        const d0 = dirOf(i);
        let L = 0;
        for (let j = i + 1; j < i + N && L < ext + 0.01; j++) {
          const dj = dirOf(j);
          if (isFin[j % N] || !outsidePart(j) || d0[0] * dj[0] + d0[1] * dj[1] < 0.95) break;
          keep[j % N] = true; L += dist(pts[j % N], pts[(j + 1) % N]);
        }
      }
      if (!isFin[(i - 1 + N) % N]) {       // run starts at piece i: carry backward
        const d0 = dirOf(i);
        let L = 0;
        for (let j = i - 1; j > i - N && L < ext + 0.01; j--) {
          const dj = dirOf(j);
          if (isFin[(j + N) % N] || !outsidePart((j + N) % N) || d0[0] * dj[0] + d0[1] * dj[1] < 0.95) break;
          keep[(j + N) % N] = true; L += dist(pts[(j + N) % N], pts[(j + 1 + N) % N]);
        }
      }
    }
    // runs of kept pieces -> open chains
    let s0 = keep.findIndex((k, i) => k && !keep[(i - 1 + N) % N]);
    if (s0 < 0) { chains.push({ pts: simplify(pts.concat([pts[0]])).slice(0, -1), closed: true }); continue; }
    for (let c = 0, i = s0; c < N; ) {
      if (!keep[i % N]) { i++; c++; continue; }
      const run = [pts[i % N]];
      while (keep[i % N] && c < N) { run.push(pts[(i + 1) % N]); i++; c++; }
      chains.push({ pts: simplify(run), closed: false });
    }
  }
  return chains;
}

// a polyline's distance to a point
const distToPoly = (p, pts, closed) => {
  let d = Infinity;
  for (let i = 0; i + 1 < pts.length + (closed ? 1 : 0); i++) d = Math.min(d, distToSeg(p, pts[i], pts[(i + 1) % pts.length]));
  return d;
};

// Plan one group of touching pockets.
// a region's separate pieces, each outer boundary with the holes inside it
function componentsOf(reg) {
  const loops = reg.filter((l) => l.length > 2);
  if (loops.length < 2) return [loops];
  const big = loops.reduce((a, b) => (Math.abs(signedArea(b)) > Math.abs(signedArea(a)) ? b : a));
  const sgn = Math.sign(signedArea(big));
  const outers = loops.filter((l) => Math.sign(signedArea(l)) === sgn);
  if (outers.length < 2) return [loops];
  const comps = outers.map((o) => [o]);
  for (const h of loops.filter((l) => Math.sign(signedArea(l)) !== sgn)) {
    const k = outers.findIndex((o) => pointInPolygon(h[0], o));
    (comps[k >= 0 ? k : 0]).push(h);
  }
  return comps;
}

function planGroup(pockets, g, tool, warnings, label, opts) {
  const r = tool.dia / 2;
  const ext = opts.overtravel ?? r + 0.02;
  const legStep = tool.dia * stepoverOf(tool);   // as typed in the tool library
  const regions = pockets.map((p) => union(p.loops, []));
  const all = union(regions.flat(), [], 'nonzero');
  const fb = bbox(all.flat());
  const depths = [...new Set(pockets.map((p) => +p.depth.toFixed(5)))].sort((a, b) => a - b);
  const desc = `${fb.w.toFixed(3)}x${fb.h.toFixed(3)} d${depths.map((d) => d.toFixed(3)).join('/')}`;
  // depth levels: down to each floor depth in steps of at most the stepdown
  // shallowest first, each depth at its own stepdown. While a shallower floor is
  // cut, a deeper one it touches counts as open (it gets cut away later); a
  // floor already cut at least this deep is open too.
  // A depth's floors that don't touch (two dados that both run into one rabbet,
  // or a dado in each of two joined parts) are classes of their own: each is
  // taken down all the way before the bit moves to the next, instead of going
  // back and forth between them at every stepdown.
  const classes = depths.flatMap((d) => {
    const members = pockets.map((p, i) => ({ p, reg: regions[i] })).filter(({ p }) => Math.abs(p.depth - d) < 1e-5);
    const reg = members.length === 1 ? members[0].reg : union(members.flatMap((m) => m.reg), [], 'nonzero');
    const comps = componentsOf(reg);
    if (comps.length < 2) return [{ d, members, reg }];
    return comps.map((c) => ({ d, reg: c, members: members.filter((m) => area(intersect(m.reg, c)) > 1e-7) })).filter((c) => c.members.length);
  });
  const lv = [];
  let fromRecords = false;
  const prevZ = new Map();
  // Finish pass (a setting): the rows stop finishAllow short of every wall and
  // the wall passes run once, at the bottom depth, as a light skim. Without it
  // each leg is cut whole, its wall pass last (see the chain order in runGroup).
  const finishPass = !!opts.finishPass;
  const allow = finishPass ? Math.max(0, opts.finishAllow ?? 0.015) : 0;
  for (const [ci, cl] of classes.entries()) for (const [zi, z, zs] of levels(cl.d, tool.stepdown, tool.minStepdown).map((v, i, a) => [i, v, a])) {
    const lastZ = zi === zs.length - 1;
    const zTop = prevZ.get(ci) ?? 0;   // material top here: the last level of this depth, or the sheet top
    prevZ.set(ci, z);
    const members = cl.members;
    const floorRaw = cl.reg;
    const openExtra = classes.filter((o) => o !== cl && (o.d > cl.d || o.d >= -z - 1e-6)).flatMap((o) => o.reg);
    const { allowed, partRegion, floor, isOpen, clipped } = centreRegion(floorRaw, g, r, ext, openExtra, opts.avoid || []);
    if (clipped) opts.onClip?.();
    if (!allowed.length) {
      warnings.push(`${label}: pocket ${desc} is narrower than the ${tool.dia}" dado tool at depth ${(-z).toFixed(3)} — skipped`);
      continue;
    }
    const { core, plunges } = reliefsOf(floor, r, lv.length ? [] : warnings, label, tool);
    const walls = members.flatMap(({ p }) => p.walls || []);
    const rec = walls.length ? legsFromWalls(core, walls) : null;
    if (rec) fromRecords = true;
    // (no legs found - a curved pocket - is not a pocket of legs)
    const found = rec || legsOf(core);
    const legs = found && found.length ? found : null;
    const edges = finishedEdges(floor, isOpen);
    const chains = finishChains(allowed, edges, isOpen, r, ext, opts.finishClimb);
    // Chain order (legs, no finish pass): each wall pass is a straight row on the
    // wall line, cut as its leg's last row; it runs straight through where another
    // leg opens off the wall (a groove into a rabbet) instead of following the
    // edge into the mouth and back out. Only closed laps (a pocket walled all
    // round) stay as wall passes, so only they trim rows. Only for a pocket that
    // is plain rectangles (no reliefs, no notch or curve in a wall): any other
    // wall keeps its chain, which follows it exactly.
    let rowWalls = !!legs && !finishPass && !plunges.length;
    if (rowWalls) {
      const lu = intersect(union(legs.map((lg) => [[lg.x0, lg.y0], [lg.x1, lg.y0], [lg.x1, lg.y1], [lg.x0, lg.y1]]), [], 'nonzero'), partRegion);
      rowWalls = area(difference(floor, lu)) < 1e-4 && area(difference(lu, floor)) < 1e-4;
      // and every wall runs along a leg's side, and every leg runs out past the
      // part's edge at both ends (a closed end, or a stopped rabbet, keeps the
      // chain: rows alone leave the bit at the far end to lift back)
      const onSide = (e) => legs.some((lg) => (lg.alongX
        ? Math.abs(e.a[1] - e.b[1]) < 1e-4 && (Math.abs(e.a[1] - lg.y0) < 1e-3 || Math.abs(e.a[1] - lg.y1) < 1e-3)
        : Math.abs(e.a[0] - e.b[0]) < 1e-4 && (Math.abs(e.a[0] - lg.x0) < 1e-3 || Math.abs(e.a[0] - lg.x1) < 1e-3)));
      const runsOut = (lg, hi) => (hi ? lg.stopHi : lg.stopLo) || isOpen(lg.alongX ? [hi ? lg.x1 + 0.02 : lg.x0 - 0.02, (lg.y0 + lg.y1) / 2] : [(lg.x0 + lg.x1) / 2, hi ? lg.y1 + 0.02 : lg.y0 - 0.02]);
      if (rowWalls) rowWalls = edges.filter((e) => e.finished && dist(e.a, e.b) > 1e-3).every(onSide) && legs.every((lg) => runsOut(lg, false) && runsOut(lg, true));
    }
    const trimBy = rowWalls ? chains.filter((c) => c.closed) : chains;
    if (opts.finishEither) for (const c of chains) c.either = true;
    const inside = (p) => inOrOn(p, allowed, 3e-3);
    // fully enclosed, not square-sided: morphed spiral (ends with the wall lap)
    if (!legs && chains.length === allowed.length && chains.every((c) => c.closed)) {
      const sp = spiralPlan(allowed, tool, plunges, opts.finishClimb);
      const sp2 = sp && spiralPlan(allowed, tool, plunges, opts.finishClimb, 'spiral', 1);
      if (sp) { lv.push({ cls: ci, z, zTop, allowed, plunges, spiral: [sp.path, sp2?.path].filter(Boolean) }); continue; }
    }
    // clearing rows, per leg; the parts of rows that would run along a
    // finishing pass are left to it
    const fin = edges.filter((e) => e.finished);
    const reachPart = offset(floor, r - 0.005, 'round');   // rows only where they cut this floor
    const legPlans = [];
    const rowSets = [];
    // with a finish pass the rows keep the allowance off every wall
    // (only from walls: open edges and areas cut anyway keep their full run-out)
    const material = allow > 0 ? difference(partRegion, union([...floor, ...openExtra], [], 'nonzero')).filter((l) => area([l]) > 1e-7) : [];
    const rowsAllowed = allow > 0 && material.length ? difference(allowed, offset(material, r + allow - 1e-4, 'round')).filter((l) => area([l]) > 1e-6) : allowed;
    if (legs) {
      const rect = (lg, e) => [[lg.x0 - e, lg.y0 - e], [lg.x1 + e, lg.y0 - e], [lg.x1 + e, lg.y1 + e], [lg.x0 - e, lg.y1 + e]];
      // the leg grown by e, except at an end stopped inside the leg across it (no run-on there)
      const legRect = (lg, e) => {
        const s = 1e-3;
        const ax0 = lg.alongX && lg.stopLo ? s : e, ax1 = lg.alongX && lg.stopHi ? s : e;
        const ay0 = !lg.alongX && lg.stopLo ? s : e, ay1 = !lg.alongX && lg.stopHi ? s : e;
        return [[lg.x0 - ax0, lg.y0 - ay0], [lg.x1 + ax1, lg.y0 - ay0], [lg.x1 + ax1, lg.y1 + ay1], [lg.x0 - ax0, lg.y1 + ay1]];
      };
      for (const [legI, leg] of legs.entries()) {
        // the leg's area, run on past its open edges, but not into another leg
        // (a junction square lies in both legs: it stays in both here, and
        // leg.clip gives it to the longer one)
        const others = legs.filter((o) => o !== leg).map((o) => rect(o, 0));
        let region = intersect(rowsAllowed, [legRect(leg, ext + 1e-3)]).filter((l) => area([l]) > 1e-5);
        if (others.length) region = difference(region, difference(union(others, [], 'nonzero'), [rect(leg, 1e-3)]));
        const legClip = rowWalls ? leg.clipRun || leg.clip : leg.clip;
        const mine = legClip ? difference(region, legClip) : region;
        const use = mine.filter((l) => area([l]) > 1e-5);
        // rows spaced across the leg's own width (wall to wall), not across the
        // wider area where it opens into a rabbet or slot: a 3/4" dado with a 3/8"
        // bit is one middle row and its two wall passes, not two rows and the walls
        // (only a side that's a wall is held in; an open side runs out as before)
        const ub = use.length ? bbox(use.flat()) : null;
        const wallAt = (v) => fin.some((e) => (leg.alongX
          ? Math.abs(e.a[1] - v) < 1e-3 && Math.abs(e.b[1] - v) < 1e-3 && Math.min(Math.max(e.a[0], e.b[0]), leg.x1) - Math.max(Math.min(e.a[0], e.b[0]), leg.x0) > 0.05
          : Math.abs(e.a[0] - v) < 1e-3 && Math.abs(e.b[0] - v) < 1e-3 && Math.min(Math.max(e.a[1], e.b[1]), leg.y1) - Math.max(Math.min(e.a[1], e.b[1]), leg.y0) > 0.05));
        let range = null;
        if (ub) {
          const [c0, c1] = leg.alongX ? [leg.y0, leg.y1] : [leg.x0, leg.x1];
          const [u0, u1] = leg.alongX ? [ub.y0, ub.y1] : [ub.x0, ub.x1];
          const w0 = wallAt(c0), w1 = wallAt(c1);
          let lo = w0 ? c0 + r + allow : u0, hi = w1 ? c1 - r - allow : u1;
          if (hi < lo) lo = hi = (lo + hi) / 2;
          range = [lo, hi];
        }
        // (a row on a wall line is trimmed below to where the wall pass doesn't
        // already cut - beside a toe-kick notch, say - and any stub left dropped)
        if (use.length) {
          const rows = planRows(use, leg.alongX, legStep, false, range);
          // finish pass: a row on each wall line too, from the full region. It's
          // trimmed below wherever a wall pass runs, so it's only kept where the
          // wall pass doesn't reach (beside a toe-kick notch, say)
          if (allow > 0 && ub) {
            let full = intersect(allowed, [legRect(leg, ext + 1e-3)]).filter((l) => area([l]) > 1e-5);
            if (others.length) full = difference(full, difference(union(others, [], 'nonzero'), [rect(leg, 1e-3)]));
            if (leg.clip) full = difference(full, leg.clip);
            full = full.filter((l) => area([l]) > 1e-5);
            const [c0, c1] = leg.alongX ? [leg.y0, leg.y1] : [leg.x0, leg.x1];
            if (full.length) for (const [w, at] of [[wallAt(c0), c0 + r + 1e-4], [wallAt(c1), c1 - r - 1e-4]]) if (w) rows.push(...planRows(full, leg.alongX, legStep, false, [at, at]));
          }
          // (straight wall rows: the rows on a wall line are the wall's finish)
          const wallPos = rowWalls && range ? [wallAt(leg.alongX ? leg.y0 : leg.x0) ? range[0] : null, wallAt(leg.alongX ? leg.y1 : leg.x1) ? range[1] : null].filter((v) => v != null) : [];
          rowSets.push({ alongX: leg.alongX, leg: legI, rows, wallPos });
        }
      }
    } else {
      const cb = bbox(core.flat());
      const ax = cb.w >= cb.h;
      rowSets.push({ alongX: ax, rows: planRows(allowed, ax, legStep, false, null) });
    }
    for (const { alongX, rows, leg: legI, wallPos = [] } of rowSets) {
      const across = (p) => (alongX ? p[1] : p[0]);
      const segs = [];
      for (const row of rows) {
        const [a, b] = [row[0], row[row.length - 1]];
        const L = dist(a, b);
        const n = Math.max(2, Math.ceil(L / 0.02));
        let runStart = null;
        const pushRun = (t0, t1) => {
          if ((t1 - t0) * L < 0.02) return;
          const p0 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0], p1 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
          // a stub wholly in the air past an open edge (the bit can't reach the part) cuts nothing
          let touches = false;
          for (let k = 0; k <= 8 && !touches; k++) { const q = [p0[0] + ((p1[0] - p0[0]) * k) / 8, p0[1] + ((p1[1] - p0[1]) * k) / 8]; if (inRegion(q, reachPart)) touches = true; }
          if (!touches) return;
          const sg = [p0, p1];
          if ((t1 - t0) * L < L - 0.05) sg.cutShort = true;   // the rest of this row is cut by a finishing pass
          if (wallPos.some((w) => Math.abs(across(p0) - w) < 1e-3)) sg.onWall = true;
          segs.push(sg);
        };
        for (let k = 0; k <= n; k++) {
          const t = k / n;
          const q = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
          const covered = trimBy.some((c) => distToPoly(q, c.pts, c.closed) <= 0.01);
          if (!covered && runStart === null) runStart = t;
          if ((covered || k === n) && runStart !== null) { pushRun(runStart, covered ? Math.max(runStart, t - 1 / n) : t); runStart = null; }
        }
      }
      // a row whose whole cut the wall passes make anyway (and what a deeper
      // depth takes away later) isn't needed: left out, so it can't pin where
      // the depth has to start (a stub left where a slot meets a deeper rabbet)
      if (segs.length && trimBy.length) {
        const keepFloor = openExtra.length ? difference(floor, openExtra) : floor;
        const walls = union(trimBy.flatMap((c) => sweptOf(c.closed ? [...c.pts, c.pts[0]] : c.pts, r + 1e-3)), [], 'nonzero');
        for (let k = segs.length - 1; k >= 0; k--) {
          if (dist(segs[k][0], segs[k][1]) > 3 * tool.dia) continue;   // only stubs: a dado's middle row stays (walls last)
          const need = intersect(sweptOf(segs[k], r - 0.004), keepFloor);
          if (!need.length || area(difference(need, walls)) < 2e-4) segs.splice(k, 1);
        }
      }
      if (!segs.length) continue;
      // positions across the leg; start at the one farthest from the finished
      // edges, work out to one side, then the other (smaller side first)
      const posList = [...new Set(segs.map((sg) => +across(sg[0]).toFixed(4)))].sort((p, q) => p - q);
      const far = (pos) => Math.max(...segs.filter((sg) => Math.abs(across(sg[0]) - pos) < 1e-3).map((sg) => {
        const m = [(sg[0][0] + sg[1][0]) / 2, (sg[0][1] + sg[1][1]) / 2];
        return fin.length ? fin.reduce((mm, e) => Math.min(mm, distToSeg(m, e.a, e.b)), Infinity) : 0;
      }));
      let si = 0, best = -1;
      posList.forEach((p, k) => { const f = far(p); if (f > best + 1e-6) { best = f; si = k; } });
      const up = posList.slice(si + 1), down = posList.slice(0, si).reverse();
      const order = [posList[si], ...(up.length <= down.length ? [...up, ...down] : [...down, ...up])];
      const lp = order.map((pos) => segs.filter((sg) => Math.abs(across(sg[0]) - pos) < 1e-3));
      lp.alongX = alongX;
      lp.leg = legI;
      legPlans.push(lp);
    }
    // each relief goes with the finishing chain that passes nearest it
    for (const c of chains) c.reliefs = [];
    const loose = [];
    for (const q of plunges) {
      const target = q.approach ? q.approach[1] : q.c;
      let bc = null, bd = Infinity;
      for (const c of chains) { const d = distToPoly(target, c.pts, c.closed); if (d < bd) { bd = d; bc = c; } }
      if (bc && bd < r + 0.05) bc.reliefs.push(q); else loose.push(q);
    }
    let wallPcs = [];
    let runChains = chains;
    if (rowWalls) {
      runChains = chains.filter((c) => c.closed);
    } else if (legs && !finishPass) {
      const tolE = r + ext + 0.02;
      const inRect = (p, lg, e) => p[0] >= lg.x0 - e && p[0] <= lg.x1 + e && p[1] >= lg.y0 - e && p[1] <= lg.y1 + e;
      const rectD = (p, lg) => Math.hypot(Math.max(lg.x0 - p[0], 0, p[0] - lg.x1), Math.max(lg.y0 - p[1], 0, p[1] - lg.y1));
      const owner = (p) => {
        const cand = legs.map((lg, i) => i).filter((i) => inRect(p, legs[i], tolE));
        const own = cand.filter((i) => !(legs[i].clip && inRegion(p, legs[i].clip)));
        if (own.length) return own[0];
        if (cand.length) return cand[0];
        return legs.reduce((b, lg, i) => (rectD(p, lg) < rectD(p, legs[b]) ? i : b), 0);
      };
      for (const c of chains) {
        if (c.closed) continue;
        // pieces of at most 0.05 so a run changes leg where the chain crosses into the next
        const pts = [];
        for (let k = 0; k + 1 < c.pts.length; k++) {
          const a = c.pts[k], b = c.pts[k + 1], n = Math.max(1, Math.ceil(dist(a, b) / 0.05));
          for (let i = 0; i < n; i++) pts.push([a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);
        }
        pts.push(c.pts[c.pts.length - 1]);
        const who = pts.slice(0, -1).map((p, i) => owner([(p[0] + pts[i + 1][0]) / 2, (p[1] + pts[i + 1][1]) / 2]));
        // a run shorter than a bit width (the arc round a corner) goes with the run before it
        const runs = [];
        for (let i = 0; i < who.length; i++) {
          if (runs.length && runs[runs.length - 1].leg === who[i]) runs[runs.length - 1].to = i + 1;
          else runs.push({ leg: who[i], from: i, to: i + 1 });
        }
        const lenOf = (rn) => { let L = 0; for (let i = rn.from; i < rn.to; i++) L += dist(pts[i], pts[i + 1]); return L; };
        for (let i = 0; i < runs.length; i++) {
          if (runs.length > 1 && lenOf(runs[i]) < tool.dia) {
            const j = i > 0 ? i - 1 : i + 1;
            runs[j].from = Math.min(runs[j].from, runs[i].from); runs[j].to = Math.max(runs[j].to, runs[i].to);
            runs.splice(i, 1); i = -1;
          }
        }
        for (const rn of runs) wallPcs.push({ pts: simplify(pts.slice(rn.from, rn.to + 1), 1e-7), closed: false, either: true, leg: rn.leg, reliefs: [] });
      }
      runChains = chains.filter((c) => c.closed);
    } else if (finishPass && !lastZ) {
      runChains = [];
    }
    // each relief goes with the wall pass (or wall piece) that passes nearest it
    for (const c of runChains) c.reliefs = [];
    const loose2 = [];
    for (const q of plunges) {
      const target = q.approach ? q.approach[1] : q.c;
      let bc = null, bd = Infinity;
      for (const c of [...runChains, ...wallPcs]) { const d = distToPoly(target, c.pts, c.closed); if (d < bd) { bd = d; bc = c; } }
      if (bc && bd < r + 0.05) bc.reliefs.push(q); else loose2.push(q);
    }
    lv.push({ cls: ci, z, zTop, allowed, plunges, legPlans, chains: runChains, walls: wallPcs, loose: loose2, anyLink: !legs, chainOrder: !!legs, legsAlong: legs ? legs.map((lg) => lg.alongX) : [], legRects: legs ? legs.map((lg) => ({ x0: lg.x0, y0: lg.y0, x1: lg.x1, y1: lg.y1 })) : null });
  }
  if (!lv.length) return null;
  return { label, desc, depth: depths[depths.length - 1], levels: lv, fromRecords };
}

// ---- dados that carry on into the next part ----
// A dado or rabbet that runs out of one part's edge, with one in the part across
// the gap running out toward it (same depth, lined up or up to JOIN_JOG apart
// sideways), is cut as one pocket with a bridge through the gap between them.
// The gap is waste (the profiles cut it away), the bridge is kept clear of
// every other part and of the screws, and the bit can only go where it fits.
const JOIN_GAP = 1.0;   // inch: the widest gap a dado is carried across
const JOIN_JOG = 0.5;   // inch: how far apart sideways the two ends can be
function runOutEnds(floor, partRegion, outline, members) {
  const regs = members.map((p) => ({ p, reg: union(p.loops, []) }));
  const ends = [];
  for (const l of floor) for (let k = 0; k < l.length; k++) {
    const a = l[k], b = l[(k + 1) % l.length], L = dist(a, b);
    if (L < 0.05) continue;
    const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    if (distToPoly(a, outline, true) > 1e-3 || distToPoly(b, outline, true) > 1e-3 || distToPoly(m, outline, true) > 1e-3) continue;
    const t = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
    let n = [t[1], -t[0]];
    if (inRegion([m[0] + n[0] * 0.01, m[1] + n[1] * 0.01], partRegion)) n = [-n[0], -n[1]];
    if (inRegion([m[0] + n[0] * 0.01, m[1] + n[1] * 0.01], partRegion)) continue;
    const inside = [m[0] - n[0] * 0.01, m[1] - n[1] * 0.01];
    const hit = regs.find((rg) => inRegion(inside, rg.reg));
    if (hit) ends.push({ a, b, t, n, depth: hit.p.depth });
  }
  return ends;
}
export function joinAcross(groupsAll, geo, tool, keepOut = [], skip = new Set()) {
  const r = tool.dia / 2;
  const parts = geo.map((x) => difference([x.g.outline], x.g.holes));
  const info = groupsAll.map((gr) => {
    const x = geo[gr.pi];
    const floor = intersect(union(gr.members.flatMap((p) => p.loops), [], 'nonzero'), parts[gr.pi]).filter((l) => area([l]) > 1e-7);
    return { ...gr, ends: floor.length ? runOutEnds(floor, parts[gr.pi], x.g.outline, gr.members) : [] };
  });
  const parent = info.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const bridges = info.map(() => []);
  const rect = (o, t, n, s0, s1, d0, d1) => ensureCCW([[o[0] + t[0] * s0 + n[0] * d0, o[1] + t[1] * s0 + n[1] * d0], [o[0] + t[0] * s1 + n[0] * d0, o[1] + t[1] * s1 + n[1] * d0],
    [o[0] + t[0] * s1 + n[0] * d1, o[1] + t[1] * s1 + n[1] * d1], [o[0] + t[0] * s0 + n[0] * d1, o[1] + t[1] * s0 + n[1] * d1]]);
  for (let i = 0; i < info.length; i++) for (let j = i + 1; j < info.length; j++) {
    const A = info[i], B = info[j];
    if (A.pi === B.pi || !A.ends.length || !B.ends.length) continue;
    for (const ea of A.ends) for (const eb of B.ends) {
      if (Math.abs(ea.depth - eb.depth) > 1e-4) continue;
      if (ea.n[0] * eb.n[0] + ea.n[1] * eb.n[1] > -0.999) continue;          // facing each other
      const along = (p) => (p[0] - ea.a[0]) * ea.t[0] + (p[1] - ea.a[1]) * ea.t[1];
      const across = (p) => (p[0] - ea.a[0]) * ea.n[0] + (p[1] - ea.a[1]) * ea.n[1];
      const gap = across(eb.a);
      if (!(gap > 1e-3 && gap <= JOIN_GAP) || Math.abs(across(eb.b) - gap) > 1e-3) continue;
      const sa = [0, dist(ea.a, ea.b)], sb = [along(eb.a), along(eb.b)].sort((u, v) => u - v);
      if (Math.max(sa[0], sb[0]) - Math.min(sa[1], sb[1]) > JOIN_JOG) continue;   // too far apart sideways
      const s0 = Math.min(sa[0], sb[0]), s1 = Math.max(sa[1], sb[1]);
      // the bridge: only in the gap (no part's material) and clear of every other part and screw
      const core = rect(ea.a, ea.t, ea.n, s0, s1, 0.002, gap - 0.002);
      if (area(intersect([core], union([...parts[A.pi], ...parts[B.pi]], [], 'nonzero'))) > 1e-6) continue;
      const others = geo.filter((_, k) => k !== A.pi && k !== B.pi).map((o) => o.g.outline);
      const block = [...(others.length ? offset(others, r + 0.03, 'round') : []), ...keepOut];
      // Where both parts have material beside the dado's side wall, the gap
      // beside the bridge counts as part too ("solid"): the wall's finishing
      // pass runs straight on across the gap into the next part's wall instead
      // of wrapping round each part's corner and lifting.
      const m = r + 0.1;
      const solidAt = (sv, dir) => [[A, ea, 0.005], [B, eb, gap - 0.005]].every(([P, , d]) => {
        const q = [ea.a[0] + ea.t[0] * (sv + dir * 0.01) + ea.n[0] * (d < gap / 2 ? -0.005 : gap + 0.005), ea.a[1] + ea.t[1] * (sv + dir * 0.01) + ea.n[1] * (d < gap / 2 ? -0.005 : gap + 0.005)];
        return inRegion(q, parts[P.pi]);
      });
      const lo = solidAt(s0, -1) ? m : 0, hi = solidAt(s1, 1) ? m : 0;
      const span = rect(ea.a, ea.t, ea.n, s0 - r - lo, s1 + r + hi, -0.002, gap + 0.002);
      if (block.length && area(intersect([span], union(block, [], 'nonzero'))) > 1e-6) continue;
      if ((lo || hi) && area(intersect([rect(ea.a, ea.t, ea.n, s0 - lo, s1 + hi, 0.002, gap - 0.002)], union([...parts[A.pi], ...parts[B.pi]], [], 'nonzero'))) > 1e-6) continue;
      bridges[i].push({ loops: [rect(ea.a, ea.t, ea.n, s0, s1, -0.002, gap + 0.002)], depth: ea.depth, bridge: true,
        solid: [lo && rect(ea.a, ea.t, ea.n, s0 - lo, s0, -0.002, gap + 0.002), hi && rect(ea.a, ea.t, ea.n, s1, s1 + hi, -0.002, gap + 0.002)].filter(Boolean) });
      parent[find(i)] = find(j);
    }
  }
  const byRoot = new Map();
  info.forEach((gr, i) => { const k = find(i); if (!byRoot.has(k)) byRoot.set(k, []); byRoot.get(k).push(i); });
  const out = [];
  let n = -1;   // the joins, numbered in a fixed order (skip: the ones left out)
  for (const idx of byRoot.values()) {
    const pis = [...new Set(idx.map((i) => info[i].pi))];
    const alone = (skipped = false) => idx.forEach((i, k) => out.push({ pi: info[i].pi, pis: [info[i].pi], members: info[i].members, bridges: [], skipped: skipped && k === 0 }));
    if (pis.length < 2) { alone(); continue; }
    const br = idx.flatMap((i) => bridges[i]);
    // the parts and bridges as one outline (with any enclosed gaps as holes)
    const loops = union([...pis.map((k) => geo[k].g.outline), ...br.flatMap((b) => [b.loops[0], ...b.solid])], [], 'nonzero').sort((u, v) => Math.abs(signedArea(v)) - Math.abs(signedArea(u)));
    const outer = loops[0], sgn = Math.sign(signedArea(outer));
    if (loops.slice(1).some((l) => Math.sign(signedArea(l)) === sgn)) { alone(); continue; }   // didn't join up
    n++;
    if (skip.has(n)) { alone(true); continue; }
    const g = { outline: outer, holes: [...pis.flatMap((k) => geo[k].g.holes), ...loops.slice(1)], box: bbox(outer), pockets: [] };
    out.push({ pi: pis[0], pis, g, members: idx.flatMap((i) => info[i].members), bridges: br });
  }
  return out;
}

// the area a bit of radius r sweeps along a polyline
function sweptOf(pts, r) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    out.push(circlePoly(pts[i][0], pts[i][1], r, 20));
    if (i + 1 < pts.length) {
      const a = pts[i], b = pts[i + 1], L = dist(a, b);
      if (L < 1e-9) continue;
      const n = [-(b[1] - a[1]) / L * r, (b[0] - a[0]) / L * r];
      out.push(ensureCCW([[a[0] + n[0], a[1] + n[1]], [b[0] + n[0], b[1] + n[1]], [b[0] - n[0], b[1] - n[1]], [a[0] - n[0], a[1] - n[1]]]));
    }
  }
  return union(out, [], 'nonzero');
}

// A finishing chain as a path from the end (or point) nearest pos, taking its
// reliefs where it passes them. [[x, y, tag]]
function chainPath(chain, pos, inside) {
  if (chain.closed) return wallLapPath(chain.pts, pos, chain.reliefs, inside);
  // wound for the cutting direction; only reversed when either way is allowed
  let pts = chain.pts;
  if (chain.either && dist(pts[pts.length - 1], pos) < dist(pts[0], pos)) pts = pts.slice().reverse();
  // reuse the lap logic on the open run: stops are placed along it in order
  const path = [];
  const push = (p, tag) => { const last = path[path.length - 1]; if (!last || dist(last, p) > 1e-7 || tag === 'hop') path.push([p[0], p[1], tag]); };
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
  const stops = [], left = [];
  for (const q of chain.reliefs) {
    const target = q.approach ? q.approach[1] : q.c;
    let bi = 0, bp = pts[0], bd = Infinity;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-12;
      const t = Math.max(0, Math.min(1, ((target[0] - a[0]) * dx + (target[1] - a[1]) * dy) / L2));
      const p = [a[0] + t * dx, a[1] + t * dy];
      if (dist(p, target) < bd) { bd = dist(p, target); bi = i; bp = p; }
    }
    const legOk = (a, b) => { for (let k = 0; k <= 20; k++) { const p = [a[0] + ((b[0] - a[0]) * k) / 20, a[1] + ((b[1] - a[1]) * k) / 20]; if (!inside(p) && dist(p, q.c) > q.slack + 0.015 && !(q.approach && distToSeg(p, q.approach[0], q.approach[1]) <= 0.015)) return false; } return true; };
    const vi = [bi, bi + 1].find((i) => i < pts.length && dist(pts[i], bp) < 0.05 && legOk(pts[i], q.c));
    if (vi !== undefined) { stops.push({ s: cum[vi], p: pts[vi], via: [q.c] }); continue; }
    const via = q.approach ? [q.approach[1], q.c, q.approach[1]] : [q.c];
    const seq = [bp, ...via, bp];
    if (seq.every((p, k) => k === 0 || legOk(seq[k - 1], p))) stops.push({ s: cum[bi] + dist(pts[bi], bp), p: bp, via });
    else left.push(q);
  }
  stops.sort((a, b) => a.s - b.s);
  let si = 0;
  const upTo = (s) => { while (si < stops.length && stops[si].s <= s + 1e-9) { const st = stops[si++]; push(st.p); for (const v of st.via) push(v, 'relief'); push(st.p, 'relief'); } };
  push(pts[0]);
  for (let i = 1; i < pts.length; i++) { upTo(cum[i] - 1e-9); push(pts[i]); }
  upTo(Infinity);
  for (const q of left) push(q.c, 'hop');
  return path;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

// Closest point to pos on a closed loop: { d, i (edge from loop[i]), p }.
function nearestOnLoop(loop, pos) {
  let best = { d: Infinity, i: 0, p: loop[0] };
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-12;
    const t = Math.max(0, Math.min(1, ((pos[0] - a[0]) * dx + (pos[1] - a[1]) * dy) / L2));
    const p = [a[0] + t * dx, a[1] + t * dy];
    const d = dist(p, pos);
    if (d < best.d) best = { d, i, p };
  }
  return best;
}

// Rotate a closed loop so it starts where it is nearest pos (direction kept).
// onEdge: start part way along an edge if that's nearer than any corner (the
// start point is added as a vertex); otherwise at the nearest corner.
function startNearest(loop, pos, onEdge = false) {
  if (!pos) return loop;
  if (onEdge) {
    const n = nearestOnLoop(loop, pos);
    const a = loop[n.i], b = loop[(n.i + 1) % loop.length];
    if (dist(n.p, a) > 0.01 && dist(n.p, b) > 0.01) {
      return [n.p, ...loop.slice(n.i + 1), ...loop.slice(0, n.i + 1)];
    }
  }
  let k = 0, best = Infinity;
  loop.forEach(([x, y], i) => { const d = Math.hypot(x - pos[0], y - pos[1]); if (d < best) { best = d; k = i; } });
  return loop.slice(k).concat(loop.slice(0, k));
}
// travel to the nearest point on any of the loops
const nearestVertex = (loops, pos) => Math.min(...loops.map((l) => nearestOnLoop(l, pos).d));

// Order items to keep travel short. entry(item, pos) = travel to start the item
// from pos; exit(item, pos) = where the tool is left after it (entered from pos).
// Greedy nearest-neighbour, then 2-opt (reverse a run) and or-opt (move one item)
// judged on the real travel, entries and exits included, within a budget.
// The budget is work (travel evaluations), not clock time, so the same sheet
// always gets the same order on any computer; it is far more than the sheets
// seen need (they all settle well inside it). The clock limit (20x) is only a
// safety net for a pathological sheet.
const ORDER_EVALS_PER_MS = 2000;
function orderShortest(items, pos, entry, exit, budgetMs = 150) {
  if (items.length < 2) return items.slice();
  const left = items.slice();
  let seq = [];
  let cur = pos;
  while (left.length) {
    let bi = 0, bd = Infinity;
    left.forEach((it, i) => { const d = entry(it, cur); if (d < bd) { bd = d; bi = i; } });
    const it = left.splice(bi, 1)[0];
    seq.push(it);
    cur = exit(it, cur);
  }
  if (seq.length < 3) return seq;
  let nEval = 0;
  const cost = (q) => { nEval += q.length; let d = 0, c = pos; for (const it of q) { d += entry(it, c); c = exit(it, c); } return d; };
  let bestCost = cost(seq);
  const t0 = Date.now();
  const maxEval = budgetMs * ORDER_EVALS_PER_MS;
  // (the clock is only a guard for a slow machine; tests turn it off so the
  // order depends on the work done alone - globalThis.CABCAM_NO_CLOCK)
  const more = () => nEval < maxEval && (globalThis.CABCAM_NO_CLOCK || Date.now() - t0 < budgetMs * 20);
  let improved = true;
  while (improved && more()) {
    improved = false;
    for (let i = 0; i < seq.length - 1 && more(); i++) {
      for (let j = i + 1; j < seq.length; j++) {
        const cand = seq.slice(0, i).concat(seq.slice(i, j + 1).reverse(), seq.slice(j + 1));
        const cc = cost(cand);
        if (cc < bestCost - 1e-6) { seq = cand; bestCost = cc; improved = true; }
      }
    }
    for (let i = 0; i < seq.length && more(); i++) {
      for (let j = 0; j < seq.length; j++) {
        if (j === i) continue;
        const cand = seq.slice();
        const [it] = cand.splice(i, 1);
        cand.splice(j, 0, it);
        const cc = cost(cand);
        if (cc < bestCost - 1e-6) { seq = cand; bestCost = cc; improved = true; }
      }
    }
  }
  return seq;
}

// Where tabs go on a closed tool-centre loop, as [start, end] arc-length
// intervals: the flat top of each tab. Tabs sit centred on straight runs long
// enough to hold the tab and its ramps clear of corners; the count follows the
// spacing (at least opt.min), shared out by run length.
// The flat is the tab length + the tool diameter, so the top of the tab left in
// the material is the requested length; ramps (opt.ramp each side) widen its foot.
export function placeTabs(loop, opt, tool) {
  const lift = opt.length + tool.dia;
  const need = lift + 2 * (opt.ramp || 0) + tool.dia + 0.1;
  const edges = [];
  let s = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    edges.push({ s0: s, len, k: 0, cap: Math.floor(len / need) });
    s += len;
  }
  const usable = edges.filter((e) => e.cap > 0);
  if (!usable.length) return [];
  const want = Math.max(minTabsFor(opt, Math.abs(signedArea(loop))), Math.round(s / (opt.spacing || 18)));
  const room = usable.reduce((a, e) => a + e.cap, 0);
  for (let n = Math.min(want, room); n > 0; n--) {
    let best = null;
    for (const e of usable) if (e.k < e.cap && (!best || e.len / (e.k + 1) > best.len / (best.k + 1))) best = e;
    best.k++;
  }
  const out = [];
  for (const e of usable) {
    for (let i = 0; i < e.k; i++) {
      const c = e.s0 + (e.len * (i + 0.5)) / e.k;
      out.push([c - lift / 2, c + lift / 2]);
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// tabs: null, or { length, thickness, spacing, min, z } (z = tab top, negative)
// Tabs for a whole sheet. A tab only holds if there is material on the far side
// of the cut. Along each straight edge of a tabbed part, the strip just past the
// cutter is one of:
//   free   - sheet skeleton: an ordinary tab
//   open   - off the sheet (or less than 1/4" left before the sheet edge), or a
//            neighbour without tabs cuts it away: no tab
//   shared - another tabbed part's cut overlaps ours: one tab, lifted over by
//            both parts at the same place, bridges the two and counts for both
// Each part still gets its tab count (spacing, at least min); shared tabs count
// toward it, and a part keeps at least one tab to the skeleton when it has room.
//
// What actually holds: the waste left once every outline is cut falls into
// separate pieces. A piece is anchored if a hold-down screw is in it (with no
// screws on the sheet, the biggest piece: the skeleton that's lifted off the
// table). A tab into a piece that isn't anchored holds nothing ('loose'), so
// tabs go on edges facing anchored waste, nearest the screws, and every part
// must have a chain of tabs back to it: part -> anchored waste, or part ->
// shared bridge -> part -> ... -> anchored waste. Nothing falls out when the
// sheet comes off the machine. Long parts are held near both ends (a tab within
// the end fifth of the part, at least one tab-width in), not just in the middle.
// Sets x.tabs.spans = [[a, b], ...] (flat tops, tool-centre XY) on each item.
const MIN_LIGAMENT = 0.25; // inch
// a slot the bit's own width still fits it
const BIT_FIT = 0.0005;
// a thin strip of waste (less than MIN_LIGAMENT) is held this close to a screw in it
const SCREW_HOLD = 6;
// every outside corner of a part gets a tab this close (centre to corner), so no end lifts and chatters
const CORNER_REACH = 3;
// a part edge passing this close to a screw gets a tab at the point nearest it
const SCREW_TAB_REACH = 3;
// a tab into waste this close to a line it could share with a neighbour moves onto it (holds both parts)
const SLIDE_TO_BRIDGE = 2.5;
// Smaller parts get more tabs: Min per part at the Small parts size or bigger,
// one more each time the area halves below it, never more than Max per part.
// (Little weight or friction holds a small part; the bit pushes it just as hard.)
// opt.smallBelow 0 = off (Min per part for every part).
export function minTabsFor(opt, area) {
  const base = Math.max(1, opt.min || 1);
  const ref = opt.smallBelow ?? 300;
  const top = Math.max(base, opt.maxPer ?? 7);
  if (!(ref > 0) || !(area > 0) || area >= ref) return base;
  return Math.min(top, base + Math.ceil(Math.log2(ref / area) - 1e-9));
}
export function planSheetTabs(items, tool, sheet, warnings = [], screws = []) {
  const tabbed = items.filter((x) => x.tabs);
  if (!tabbed.length) return;
  const r = tool.dia / 2;
  const opt = tabbed[0].tabs;
  const lift = opt.length + tool.dia;
  const ramp = opt.ramp || 0;
  const need = lift + 2 * ramp + tool.dia + 0.1;   // edge length one tab takes, clear of corners
  // spacing between tabs is along the path: two tabs either side of a corner are
  // the two legs apart, not the straight line across (|dx| + |dy| on square parts)
  const pathGap = (A, B) => Math.abs(A[0] - B[0]) + Math.abs(A[1] - B[1]);
  const W = sheet.w ?? Infinity, H = sheet.h ?? Infinity;
  const info = items.map((x) => {
    const loop = x.loops[x.loops.length - 1];
    return { x, loop, bb: bbox(loop), ccw: signedArea(loop) > 0 };
  });
  // waste pieces once every outline is cut, and which of them are anchored
  const pieces = [];
  if (Number.isFinite(W) && Number.isFinite(H)) {
    try {
      const cut = [];
      for (const o of info) {
        let g = offset([o.loop], r, 'miter');
        if (area(g) < Math.abs(signedArea(o.loop))) g = offset([o.loop.slice().reverse()], r, 'miter');
        cut.push(...g);
      }
      const waste = difference([[[0, 0], [W, 0], [W, H], [0, H]]], union(cut, [], 'nonzero'));
      const big = waste.reduce((m, l) => (Math.abs(signedArea(l)) > Math.abs(signedArea(m)) ? l : m), waste[0]);
      const outerSign = big ? Math.sign(signedArea(big)) : 1;
      const outers = waste.filter((l) => Math.sign(signedArea(l)) === outerSign).map((l) => ({ outer: l, holes: [], bb: bbox(l), a: Math.abs(signedArea(l)) }));
      for (const h of waste.filter((l) => Math.sign(signedArea(l)) !== outerSign)) {
        const own = outers.filter((o) => pointInPolygon(h[0], o.outer)).sort((a, b) => a.a - b.a)[0];
        if (own) own.holes.push(h);
      }
      pieces.push(...outers);
    } catch { /* no clipper: every free edge counts as anchored, as before */ }
  }
  const pieceAt = (q) => pieces.findIndex((pc) => q[0] >= pc.bb.x0 && q[0] <= pc.bb.x1 && q[1] >= pc.bb.y0 && q[1] <= pc.bb.y1 && inRegion(q, [pc.outer, ...pc.holes]));
  const screwPts = (screws || []).map((q) => [q.x, q.y]);
  if (pieces.length) {
    if (screwPts.length) for (const q of screwPts) { const k = pieceAt(q); if (k >= 0) pieces[k].anchor = true; }
    else pieces.reduce((m, pc) => (pc.a > m.a ? pc : m)).anchor = true;
  }
  const anchoredAt = (q) => { if (!pieces.length) return true; const k = pieceAt(q); return k >= 0 && !!pieces[k].anchor; };
  const screwDist = (q) => (screwPts.length ? Math.min(...screwPts.map((s) => dist(s, q))) : 0);
  const nearLoop = (q, loop, lim) => {
    for (let i = 0; i < loop.length; i++) if (distToSeg(q, loop[i], loop[(i + 1) % loop.length]) < lim) return true;
    return false;
  };
  const classify = (me, p, n) => {
    let off = 0;
    // a tab needs MIN_LIGAMENT of material past the cut; the thin strip left
    // along the sheet edge by the trim margin doesn't count, except within
    // SCREW_HOLD of a screw in it: the screw holds that bit of strip down
    for (const d of [0.02, 0.1, MIN_LIGAMENT]) {
      const q = [p[0] + n[0] * (r + d), p[1] + n[1] * (r + d)];
      for (const o of info) {
        if (o === me || q[0] < o.bb.x0 - r || q[0] > o.bb.x1 + r || q[1] < o.bb.y0 - r || q[1] > o.bb.y1 + r) continue;
        if (inRegion(q, [o.x.g.outline]) || nearLoop(q, o.loop, r - 1e-4)) return o.x.tabs ? o.x.pi : 'open';
      }
      if (q[0] < 0 || q[1] < 0 || q[0] > W || q[1] > H) { off = d; break; }
    }
    if (off) {
      const q = [p[0] + n[0] * (r + 0.05), p[1] + n[1] * (r + 0.05)];
      return off > 0.1 && screwPts.length && screwDist(p) <= SCREW_HOLD && anchoredAt(q) ? 'free' : 'open';
    }
    // skeleton, but is that piece held down?
    return anchoredAt([p[0] + n[0] * (r + MIN_LIGAMENT), p[1] + n[1] * (r + MIN_LIGAMENT)]) ? 'free' : 'loose';
  };
  // runs of one kind along each edge
  for (const me of info) {
    if (!me.x.tabs) continue;
    const L = me.loop, runs = [];
    for (let i = 0; i < L.length; i++) {
      const a = L[i], b = L[(i + 1) % L.length];
      const len = dist(a, b);
      if (len < need) continue;
      const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
      const n = me.ccw ? [u[1], -u[0]] : [-u[1], u[0]];   // outward
      const step = 0.05, ns = Math.ceil(len / step);
      let cur = null;
      for (let k = 0; k <= ns; k++) {
        const t = Math.min(len, k * step);
        const cls = classify(me, [a[0] + u[0] * t, a[1] + u[1] * t], n);
        if (cur && cur.cls === cls) cur.t1 = t;
        else { if (cur) runs.push(cur); cur = { a, u, t0: t, t1: t, cls, edge: i, edgeLen: len }; }
      }
      if (cur) runs.push(cur);
    }
    me.runs = runs.filter((rn) => rn.t1 - rn.t0 >= need - 1e-9);
    me.spans = []; me.shared = 0; me.links = new Set(); me.used = new Map();
  }
  const at = (rn, t) => [rn.a[0] + rn.u[0] * t, rn.a[1] + rn.u[1] * t];
  const spanOn = (rn, c) => [at(rn, c - lift / 2), at(rn, c + lift / 2)];
  // tabs per straight edge: at most one per Spacing, rounded up (shared and
  // ordinary together), so a part with few free edges doesn't crowd one edge
  const sp = opt.spacing || 18;
  const budget = (len) => Math.max(1, Math.ceil(len / sp - 1e-6));
  const hasRoom = (o, rn, extra = 0) => (o.used.get(rn.edge) || 0) < budget(rn.edgeLen) + extra;
  // an end that has to be held may put up to two tabs past an edge's budget (both ends on one edge)
  const useOne = (o, rn) => o.used.set(rn.edge, (o.used.get(rn.edge) || 0) + 1);
  // a shared tab at c on my run rn: the same place on the neighbour's path, one
  // tab both parts lift over. force: past the edges' budgets (an end that has
  // to be held)
  const bridge = (me, rn, c, force, other = info.find((o) => o.x.pi === rn.cls), theirs = (other?.runs || []).filter((q) => q.cls === me.x.pi)) => {
    if (!other) return false;
    const P = at(rn, c);
    let fit = null;
    for (const q of theirs) {
      const tb = (P[0] - q.a[0]) * q.u[0] + (P[1] - q.a[1]) * q.u[1];
      if (tb - lift / 2 - ramp >= q.t0 - 1e-6 && tb + lift / 2 + ramp <= q.t1 + 1e-6) { fit = { q, tb }; break; }
    }
    if (!fit) return false;
    const ex = force === 'min' ? Infinity : force ? 2 : 0;
    if (!hasRoom(me, rn, ex) || !hasRoom(other, fit.q, ex)) return false;
    if (me.spans.some((sp2) => pathGap([(sp2[0][0] + sp2[1][0]) / 2, (sp2[0][1] + sp2[1][1]) / 2], P) < need)) return false;
    useOne(me, rn); useOne(other, fit.q);
    me.spans.push(spanOn(rn, c)); other.spans.push(spanOn(fit.q, fit.tb));
    me.shared++; other.shared++;
    me.links.add(other.x.pi); other.links.add(me.x.pi);
    return true;
  };
  // centre of a span, and where it sits along the part's long axis
  const mid = (sp2) => [(sp2[0][0] + sp2[1][0]) / 2, (sp2[0][1] + sp2[1][1]) / 2];
  // a tab's centre may go anywhere on a run from need/2 in from either end
  const slotRange = (rn) => [rn.t0 + need / 2, rn.t1 - need / 2];
  const clash = (me, P) => me.spans.some((sp2) => pathGap(mid(sp2), P) < need);
  // Tabs go in after the screws, in three steps (each adds a tab to held waste,
  // or a shared bridge that holds both parts):
  //  1. next to each screw: the waste is held hardest right there
  //  2. at every outside corner (within CORNER_REACH), so no end lifts and chatters
  //  3. the rest into the biggest gaps, part by part, the part furthest short first
  const usable = (rn) => rn.cls === 'free' || typeof rn.cls === 'number';
  const holdsBoth = (o, P) => !clash(o, P);
  // put a tab at t on run rn of part me (to held waste, or bridged to the neighbour); true if placed
  const place = (me, rn, t) => {
    const P = at(rn, t);
    if (clash(me, P)) return false;
    if (rn.cls === 'free') { const sp2 = spanOn(rn, t); sp2.free = rn; sp2.at = t; me.spans.push(sp2); useOne(me, rn); me.anch++; return true; }
    const other = info.find((o) => o.x.pi === rn.cls);
    if (!other || !holdsBoth(other, P)) return false;
    return bridge(me, rn, t, 'min', other);
  };
  // the slot on a run nearest a point (null if the run has no room for a tab)
  const nearestSlot = (rn, P) => {
    const [c0, c1] = slotRange(rn);
    if (c1 < c0 - 1e-9) return null;
    const t = (P[0] - rn.a[0]) * rn.u[0] + (P[1] - rn.a[1]) * rn.u[1];
    return Math.max(c0, Math.min(c1, t));
  };
  for (const me of info) if (me.runs) me.anch = 0;
  // 1. screws
  for (const S of screwPts) {
    for (const me of info) {
      if (!me.runs) continue;
      let best = null;
      for (const rn of me.runs) {
        if (!usable(rn)) continue;
        const t = nearestSlot(rn, S);
        if (t == null) continue;
        const d = dist(at(rn, t), S);
        if (d <= SCREW_TAB_REACH + r && (!best || d < best.d)) best = { rn, t, d };
      }
      if (best && !me.spans.some((sp2) => dist(mid(sp2), S) <= SCREW_TAB_REACH + r) && place(me, best.rn, best.t) && best.rn.cls === 'free') me.spans[me.spans.length - 1].screw = true;
    }
  }
  // 2. corners: each convex corner of the cut path with a straight run beside it
  for (const me of info) {
    if (!me.runs) continue;
    const L = me.loop, n = L.length;
    for (let i = 0; i < n; i++) {
      const A = L[(i - 1 + n) % n], C = L[i], B = L[(i + 1) % n];
      const cr = (C[0] - A[0]) * (B[1] - C[1]) - (C[1] - A[1]) * (B[0] - C[0]);
      if ((me.ccw ? cr : -cr) <= 1e-9) continue;   // not an outside corner
      if (dist(A, C) < need && dist(C, B) < need) continue;   // a little notch or tooth
      if (me.spans.some((sp2) => dist(mid(sp2), C) <= CORNER_REACH)) continue;
      let best = null;
      for (const rn of me.runs) {
        if (!usable(rn)) continue;
        const endsHere = rn.edge === (i - 1 + n) % n, startsHere = rn.edge === i;
        if (!endsHere && !startsHere) continue;
        const t = nearestSlot(rn, C);
        if (t == null) continue;
        const P = at(rn, t), d = dist(P, C);
        if (d > CORNER_REACH || clash(me, P)) continue;
        // held waste beats a bridge (which holds only if the neighbour is held), unless
        // the bridge also holds a corner of the neighbour that has no tab yet; then
        // nearest the corner, then a screw
        let both = 0;
        if (typeof rn.cls === 'number') {
          const o = info.find((q) => q.x.pi === rn.cls);
          if (o && o.loop.some((V) => dist(V, P) <= CORNER_REACH && !o.spans.some((sp2) => dist(mid(sp2), V) <= CORNER_REACH))) both = 2;
        }
        const score = d + (rn.cls === 'free' ? 0 : 1.5) - both + 0.05 * screwDist(P);
        if (!best || score < best.score) best = { rn, t, score };
      }
      if (best) place(me, best.rn, best.t);
    }
  }
  // 3. the rest: into the biggest gap
  const wantOf = (me) => {
    const perim = me.loop.reduce((acc, q, i) => acc + dist(q, me.loop[(i + 1) % me.loop.length]), 0);
    return Math.max(minTabsFor(opt, me.x.area), Math.round(perim / (opt.spacing || 18)));
  };
  const gapAt = (o, P) => (o.spans.length ? Math.min(...o.spans.map((sp2) => dist(mid(sp2), P))) : 1e3);
  const stuck = new Set();
  for (let guard = 0; guard < 2000; guard++) {
    let me = null, short = 0;
    for (const o of info) {
      if (!o.runs || stuck.has(o)) continue;
      const k = wantOf(o) - o.spans.length;
      if (k > short) { short = k; me = o; }
    }
    if (!me) break;
    let best = null;
    for (const rn of me.runs) {
      if (!usable(rn)) continue;
      const [c0, c1] = slotRange(rn);
      if (c1 < c0 - 1e-9) continue;
      const other = typeof rn.cls === 'number' ? info.find((o) => o.x.pi === rn.cls) : null;
      const n2 = Math.max(1, Math.ceil((c1 - c0) / 0.25));
      for (let i = 0; i <= n2; i++) {
        const t = c0 + ((c1 - c0) * i) / n2;
        const P = at(rn, t);
        if (clash(me, P) || (other && clash(other, P))) continue;
        // a bridge's gap counts on both parts; ties go to held waste
        const gap = other ? Math.min(gapAt(me, P), gapAt(other, P)) : gapAt(me, P);
        const score = gap + (rn.cls === 'free' ? 0.01 : 0);
        if (!best || score > best.score) best = { rn, t, score };
      }
    }
    if (!best || !place(me, best.rn, best.t)) stuck.add(me);
  }
  // a part with no tab to held waste still gets one if it has room (the chain check below needs it)
  for (const me of info) {
    if (!me.runs || me.anch) continue;
    let best = null;
    for (const rn of me.runs) {
      if (rn.cls !== 'free') continue;
      const [c0, c1] = slotRange(rn);
      if (c1 < c0 - 1e-9) continue;
      for (const t of [c0, (c0 + c1) / 2, c1]) { const P = at(rn, t); if (!clash(me, P) && (!best || screwDist(P) < best.sd)) best = { rn, t, sd: screwDist(P) }; }
    }
    if (best) place(me, best.rn, best.t);
  }
  // 4. a tab into waste with a shared line close by slides onto it (up to
  // SLIDE_TO_BRIDGE): there it holds both parts. Not a tab beside a screw, and a
  // part keeps at least one tab into held waste.
  for (const me of info) {
    if (!me.runs) continue;
    for (const sp2 of me.spans.slice()) {
      if (!sp2.free || sp2.screw || me.anch < 2) continue;
      const P = mid(sp2);
      let best = null;
      for (const rn of me.runs) {
        if (typeof rn.cls !== 'number') continue;
        const t = nearestSlot(rn, P);
        if (t == null) continue;
        const Q = at(rn, t), d = dist(P, Q);
        if (d > SLIDE_TO_BRIDGE || (best && d >= best.d)) continue;
        const other = info.find((o) => o.x.pi === rn.cls);
        if (!other || me.spans.some((o) => o !== sp2 && pathGap(mid(o), Q) < need) || clash(other, Q)) continue;
        best = { rn, t, d, other };
      }
      if (!best) continue;
      me.spans.splice(me.spans.indexOf(sp2), 1); me.anch--;
      if (!bridge(me, best.rn, best.t, 'min', best.other)) { me.spans.push(sp2); me.anch++; }
    }
  }
  for (const me of info) {
    if (!me.runs) continue;
    const minTabs = minTabsFor(opt, me.x.area);
    me.free = me.anch;
    if (me.spans.length && me.spans.length < minTabs) warnings.push(`${me.x.label}: room for ${me.spans.length} of ${minTabs} tabs — its edges are too short or face the sheet edge`);
    if (!me.spans.length) warnings.push(`${me.x.label}: no straight run with material past it long enough for a tab`);
  }
  // every part needs a chain of tabs back to anchored waste (a screwed-down
  // piece, or the skeleton): parts tabbed to anchored waste, then their shared
  // bridges outward
  const held = new Set(info.filter((o) => o.runs && o.anch > 0).map((o) => o.x.pi));
  for (let grew = true; grew;) {
    grew = false;
    for (const o of info) if (o.runs && !held.has(o.x.pi) && [...o.links].some((pi) => held.has(pi))) { held.add(o.x.pi); grew = true; }
  }
  const orphans = info.filter((o) => o.runs && !held.has(o.x.pi));
  if (orphans.length) {
    const names = orphans.map((o) => o.x.label);
    warnings.push(`${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}: no chain of tabs back to ${screwPts.length ? 'a screwed-down part of the sheet' : 'the sheet skeleton'} — ${screwPts.length ? 'add a screw in the waste next to them' : 'they would fall out when the sheet is lifted'}`);
  }
  for (const me of info) if (me.runs) me.x.tabs = { ...me.x.tabs, spans: me.spans };
}

// Hand-placed tabs: each spot goes on the nearest outline path (the bit's
// centre) within an inch, along the straight edge it lands on, kept clear of
// the edge's ends; on a line two parts share it holds both (a shared bridge).
// Parts without a hand-placed tab get none.
export const TAB_REACH = 1;
export function tabOnPaths(paths, q, tool, opt) {
  const r = tool.dia / 2, lift = opt.length + tool.dia, ramp = opt.ramp || 0;
  const hits = [];
  paths.forEach((L, pi) => {
    if (!L) return;
    for (let i = 0; i < L.length; i++) {
      const a = L[i], b = L[(i + 1) % L.length];
      const len = dist(a, b);
      if (len < 1e-9) continue;
      const u = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
      const t = Math.max(0, Math.min(len, (q[0] - a[0]) * u[0] + (q[1] - a[1]) * u[1]));
      const p = [a[0] + u[0] * t, a[1] + u[1] * t];
      const d = dist(p, q);
      if (d <= TAB_REACH) hits.push({ pi, a, u, len, t, d });
    }
  });
  if (!hits.length) return null;
  const best = hits.reduce((m, h) => (h.d < m.d ? h : m));
  const half = lift / 2 + ramp + r;
  if (best.len < 2 * half) return { short: true, pi: best.pi };
  const t = Math.max(half, Math.min(best.len - half, best.t));
  const c = [best.a[0] + best.u[0] * t, best.a[1] + best.u[1] * t];
  const at = (h, tt) => [h.a[0] + h.u[0] * tt, h.a[1] + h.u[1] * tt];
  // every path running along the same line here (shared cut lines)
  const on = hits.filter((h) => {
    const tt = (c[0] - h.a[0]) * h.u[0] + (c[1] - h.a[1]) * h.u[1];
    return tt >= lift / 2 + ramp - 1e-6 && tt <= h.len - lift / 2 - ramp + 1e-6 && dist(at(h, tt), c) < 0.004 && Math.abs(h.u[0] * best.u[1] - h.u[1] * best.u[0]) < 1e-3;
  }).map((h) => { const tt = (c[0] - h.a[0]) * h.u[0] + (c[1] - h.a[1]) * h.u[1]; return { pi: h.pi, span: [at(h, tt - lift / 2), at(h, tt + lift / 2)] }; });
  return { c, on: on.length ? on : [{ pi: best.pi, span: [at(best, t - lift / 2), at(best, t + lift / 2)] }] };
}
function placeManualTabs(items, tool, opt, list, warnings) {
  for (const x of items) x.tabs = null;
  if (!opt || !list.length) return;
  const paths = items.map((x) => x.loops[x.loops.length - 1]);
  let lost = 0, short = 0;
  for (const q of list) {
    const hit = tabOnPaths(paths, [q.x, q.y], tool, opt);
    if (!hit) { lost++; continue; }
    if (hit.short) { short++; continue; }
    for (const { pi, span } of hit.on) {
      const x = items[pi];
      if (!x.tabs) x.tabs = { ...opt, spans: [] };
      x.tabs.spans.push(span);
    }
  }
  if (lost) warnings.push(`${lost} hand-placed tab${lost === 1 ? ' isn\'t' : 's aren\'t'} near any part's outline any more — not cut`);
  if (short) warnings.push(`${short} hand-placed tab${short === 1 ? ' is' : 's are'} on an edge too short for a tab — not cut`);
}

// a sheet plan's tab spans as arc-length intervals on this (rotated) loop
// Tab spans (on a part's true path) moved onto its rough path (the same path
// grown by the finish allowance): each onto the nearest edge, square to it.
function projectSpans(spans, loop) {
  const onSeg = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy || 1e-12;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
    return [a[0] + t * dx, a[1] + t * dy];
  };
  return spans.map(([p, q]) => {
    const m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    let best = 0, bd = Infinity;
    for (let i = 0; i < loop.length; i++) { const d = distToSeg(m, loop[i], loop[(i + 1) % loop.length]); if (d < bd) { bd = d; best = i; } }
    const a = loop[best], b = loop[(best + 1) % loop.length];
    return [onSeg(p, a, b), onSeg(q, a, b)];
  });
}

function spansToIntervals(loop, spans) {
  const out = [];
  let s0 = 0;
  const edges = loop.map((a, i) => { const b = loop[(i + 1) % loop.length]; const e = { a, b, s0, len: dist(a, b) }; s0 += e.len; return e; });
  for (const [p, q] of spans) {
    const e = edges.find((e) => distToSeg(p, e.a, e.b) < 1e-6 && distToSeg(q, e.a, e.b) < 1e-6);
    if (!e) continue;
    const t0 = e.s0 + dist(e.a, p), t1 = e.s0 + dist(e.a, q);
    out.push([Math.min(t0, t1), Math.max(t0, t1)]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// Cut an open polyline at depth z, lifting over tabs (iv: [t0, t1] flat tops,
// arc length along pts), ramped when tabs.ramp > 0.
function walkRun(pb, pts, z, tool, tabs, iv) {
  if (!tabs || !iv.length || z >= tabs.z - 1e-9) {
    for (let i = 1; i < pts.length; i++) pb.feed(pts[i][0], pts[i][1], tool.feed);
    return;
  }
  const ramp = tabs.ramp || 0;
  const zAt = (t) => {
    for (const [t0, t1] of iv) {
      if (t >= t0 - 1e-9 && t <= t1 + 1e-9) return tabs.z;
      if (ramp > 0 && t > t0 - ramp && t < t0) return z + ((tabs.z - z) * (t - (t0 - ramp))) / ramp;
      if (ramp > 0 && t > t1 && t < t1 + ramp) return tabs.z + ((z - tabs.z) * (t - t1)) / ramp;
    }
    return z;
  };
  const marks = ramp > 0 ? iv.flatMap(([t0, t1]) => [t0 - ramp, t0, t1, t1 + ramp]) : iv.flatMap(([t0, t1]) => [t0, t1]);
  let s = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const stops = marks.filter((t) => t > s + 1e-9 && t < s + len - 1e-9).concat([s + len]);
    for (const t of stops) {
      const u = (t - s) / (len || 1);
      const x = a[0] + (b[0] - a[0]) * u, y = a[1] + (b[1] - a[1]) * u;
      const op = pb.op;
      if (ramp > 0) {
        const nz = zAt(t);
        const flat = Math.abs(nz - tabs.z) < 1e-9 && Math.abs(pb.z - tabs.z) < 1e-9;
        const sloped = Math.abs(nz - pb.z) > 1e-9;
        if (flat || sloped) pb.op = 'tab';
        pb.feed3(x, y, nz, tool.feed, sloped ? { ramp: true } : undefined);
      } else {
        // straight up at a tab's start, across at the tab top, straight down after
        const onTab = iv.some(([t0, t1]) => t > t0 + 1e-9 && t <= t1 + 1e-9);
        if (onTab) { pb.op = 'tab'; pb.feed(x, y, tool.feed); pb.op = op; if (iv.some(([, t1]) => Math.abs(t - t1) < 1e-9)) pb.plunge(z); }
        else { pb.feed(x, y, tool.feed); if (iv.some(([t0]) => Math.abs(t - t0) < 1e-9)) pb.lift(tabs.z, tool.feed); }
      }
      pb.op = op;
    }
    s += len;
  }
}

// Outline with some stretches already cut by a neighbour (shared cut lines):
// cut what's left as open runs. Each run goes back and forth a level at a time
// (no trip back to its start), the last level in the outline's own direction.
function contourRuns(pb, loop, zs, tool, tabs, low, skipSpans) {
  const iv0 = spansToIntervals(loop, skipSpans);
  if (!iv0.length) return contour(pb, loop, zs, tool, tabs, low);
  // start the loop where a skipped stretch ends, so no run wraps round
  const c0 = cumOf(loop), P0 = c0[c0.length - 1];
  const L = loopFrom(loop, atU(loop, c0, P0, iv0[0][1] / P0));
  const skip = spansToIntervals(L, skipSpans);
  const tabIv = !tabs ? [] : tabs.spans ? spansToIntervals(L, tabs.spans) : placeTabs(L, tabs, tool);
  const cum = cumOf(L), P = cum[cum.length - 1];
  const runs = [];
  let cur = 0;
  for (const [a, b] of skip.slice().sort((p, q) => p[0] - q[0])) { if (a - cur > 0.02) runs.push([cur, a]); cur = Math.max(cur, b); }
  if (P - cur > 0.02) runs.push([cur, P]);
  const ptsOf = ([a, b]) => {
    const out = [atU(L, cum, P, a / P)];
    for (let i = 1; i < L.length; i++) if (cum[i] > a + 1e-9 && cum[i] < b - 1e-9) out.push(L[i]);
    out.push(atU(L, cum, P, Math.min(b, P - 1e-9) / P));
    return out;
  };
  const left = runs.map((rn) => ({ rn, pts: ptsOf(rn), iv: tabIv.filter(([t0, t1]) => t0 >= rn[0] - 1e-6 && t1 <= rn[1] + 1e-6).map(([t0, t1]) => [t0 - rn[0], t1 - rn[0]]) }));
  const firstFwd = (zs.length - 1) % 2 === 0;   // last level goes forward
  while (left.length) {
    const here = pb.x == null ? [0, 0] : [pb.x, pb.y];
    let bi = 0, bd = Infinity;
    left.forEach((r, k) => { const st = firstFwd ? r.pts[0] : r.pts[r.pts.length - 1]; const d = dist(st, here); if (d < bd) { bd = d; bi = k; } });
    const { rn, pts, iv } = left.splice(bi, 1)[0];
    const len = rn[1] - rn[0];
    zs.forEach((z, k) => {
      const fwd = (zs.length - 1 - k) % 2 === 0;
      const path = fwd ? pts : pts.slice().reverse();
      const ivd = fwd ? iv : iv.map(([t0, t1]) => [len - t1, len - t0]).reverse();
      pb.startAt(path[0][0], path[0][1], z, low(path[0]));
      walkRun(pb, path, z, tool, tabs, ivd);
    });
  }
}

function contour(pb, loop, zs, tool, tabs, low = () => false) {
  // start on the nearest point of the edge (tabbed loops keep corner starts so
  // their straight runs stay whole for tab placement)
  loop = startNearest(loop, pb.x == null ? null : [pb.x, pb.y], !tabs);
  const start = loop[0];
  const iv = !tabs ? [] : tabs.spans ? spansToIntervals(loop, tabs.spans) : placeTabs(loop, tabs, tool);
  for (const z of zs) {
    pb.startAt(start[0], start[1], z, low(start));
    if (!iv.length || z >= tabs.z - 1e-9) {
      for (let i = 1; i < loop.length; i++) pb.feed(loop[i][0], loop[i][1], tool.feed);
      pb.feed(start[0], start[1], tool.feed);
      continue;
    }
    const ramp = tabs.ramp || 0;
    if (ramp > 0) {
      // ramp up onto each tab and back down off it while moving along the
      // edge, so the bit never stops against the part (no witness mark)
      const zAt = (t) => {
        for (const [t0, t1] of iv) {
          if (t >= t0 - 1e-9 && t <= t1 + 1e-9) return tabs.z;
          if (t > t0 - ramp && t < t0) return z + ((tabs.z - z) * (t - (t0 - ramp))) / ramp;
          if (t > t1 && t < t1 + ramp) return tabs.z + ((z - tabs.z) * (t - t1)) / ramp;
        }
        return z;
      };
      const marks = iv.flatMap(([t0, t1]) => [t0 - ramp, t0, t1, t1 + ramp]);
      let s = 0;
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i], b = loop[(i + 1) % loop.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const stops = marks.filter((t) => t > s + 1e-9 && t < s + len - 1e-9).concat([s + len]);
        for (const t of stops) {
          const u = (t - s) / (len || 1);
          const nz = zAt(t);
          const flat = Math.abs(nz - tabs.z) < 1e-9 && Math.abs(pb.z - tabs.z) < 1e-9;
          const sloped = Math.abs(nz - pb.z) > 1e-9;
          const op = pb.op;
          if (flat || sloped) pb.op = 'tab';
          pb.feed3(a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, nz, tool.feed, sloped ? { ramp: true } : undefined);
          pb.op = op;
        }
        s += len;
      }
      continue;
    }
    // walk the loop, lifting straight up to the tab top over each tab
    let s = 0, k = 0;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i], b = loop[(i + 1) % loop.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const at = (t) => [a[0] + ((b[0] - a[0]) * (t - s)) / len, a[1] + ((b[1] - a[1]) * (t - s)) / len];
      while (k < iv.length && iv[k][0] < s + len - 1e-9) {
        const [t0, t1] = iv[k];
        const p0 = at(Math.max(t0, s)), p1 = at(Math.min(t1, s + len));
        pb.feed(p0[0], p0[1], tool.feed);
        pb.lift(tabs.z, tool.feed);
        const op = pb.op;
        pb.op = 'tab';
        pb.feed(p1[0], p1[1], tool.feed);
        pb.op = op;
        pb.plunge(z);
        k++;
      }
      pb.feed(b[0], b[1], tool.feed);
      s += len;
    }
  }
}

/**
 * sheet: { placements } from nestParts
 * cfg: { thickness, safeZ, onionSkin, overcut, climb, tool, dadoTool }
 * returns { moves, warnings, stats }
 */
// Tool-centre lines that cut an offcut free: its outline offset by the tool
// radius, minus the sides that lie on the stock's edges. Returns
// [{ pts, closed }] (open lines end on the stock edge).
export function offcutCutLines(oc, W, H, r) {
  if (oc.rects?.length > 1) return shapeCutLines(oc.rects, W, H, r);
  const e = 1e-3;
  const x0 = oc.x - r, y0 = oc.y - r, x1 = oc.x + oc.w + r, y1 = oc.y + oc.h + r;
  const C = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  // edge k runs C[k] -> C[k+1]: bottom, right, top, left
  const onEdge = [oc.y < e, oc.x + oc.w > W - e, oc.y + oc.h > H - e, oc.x < e];
  if (!onEdge.some(Boolean)) return [{ pts: C, closed: true }];
  const lines = [];
  const k0 = onEdge.indexOf(true);
  let cur = null;
  for (let n = 1; n <= 4; n++) {
    const k = (k0 + n) % 4;
    if (onEdge[k]) { if (cur) { lines.push(cur); cur = null; } continue; }
    if (!cur) cur = [C[k]];
    cur.push(C[(k + 1) % 4]);
  }
  if (cur) lines.push(cur);
  // the ends stop on the stock edge: the cutter centred there already cuts
  // through it, and nothing goes off the stock (machine limits)
  const cl = ([x, y]) => [Math.min(W, Math.max(0, x)), Math.min(H, Math.max(0, y))];
  return lines.map((pts) => ({ pts: pts.map(cl), closed: false }));
}

// Outline of the union of rectangles (an L / T offcut or remnant).
export function rectsOutline(rects) {
  return union(rects.map((q) => [[q.x, q.y], [q.x + q.w, q.y], [q.x + q.w, q.y + q.h], [q.x, q.y + q.h]]), [])[0] || [];
}

// The same for an offcut of two rectangles (L / T): the outline of their
// union, square corners, offset by r; sides on the stock edge left out.
function shapeCutLines(rects, W, H, r) {
  const e = 1e-3;
  const rq = (q) => [[q.x, q.y], [q.x + q.w, q.y], [q.x + q.w, q.y + q.h], [q.x, q.y + q.h]];
  const outline = offset(union(rects.map(rq), []), r, 'miter')[0];
  if (!outline) return [];
  const n = outline.length;
  // a side on the stock edge: both ends out past it by r
  const off = ([x, y]) => [x < -r + e, x > W + r - e, y < -r + e, y > H + r - e];
  const onEdge = outline.map((p, k) => { const a = off(p), b = off(outline[(k + 1) % n]); return a.some((v, i) => v && b[i]); });
  if (!onEdge.some(Boolean)) return [{ pts: outline, closed: true }];
  const lines = [];
  const k0 = onEdge.indexOf(true);
  let cur = null;
  for (let m = 1; m <= n; m++) {
    const k = (k0 + m) % n;
    if (onEdge[k]) { if (cur) { lines.push(cur); cur = null; } continue; }
    if (!cur) cur = [outline[k]];
    cur.push(outline[(k + 1) % n]);
  }
  if (cur) lines.push(cur);
  const cl = ([x, y]) => [Math.min(W, Math.max(0, x)), Math.min(H, Math.max(0, y))];
  return lines.map((pts) => ({ pts: pts.map(cl), closed: false }));
}

// clearance radius kept around a screw centre: half the head plus the clearance
export const screwR = (S) => (S.head || 0.375) / 2 + (S.clear ?? 0.125);

// Check hold-down screw spots against the sheet and its toolpath (hand-placed
// ones above all). Per screw: { ok, why, inKeeper }. A spot is bad when it's
// off the stock, inside a part, or any cut (other than its own hole) brings
// the cutter edge inside the screw's clearance radius.
export function screwCheck(sheet, moves, cfg) {
  const S = cfg.screws || {};
  const R = screwR(S), hr = (S.head || 0.375) / 2;
  const W = sheet.w ?? cfg.sheet?.sheetW ?? 96, H = sheet.h ?? cfg.sheet?.sheetH ?? 48;
  const stock = sheet.remnant?.rects?.length > 1 ? sheet.remnant.rects : [{ x: 0, y: 0, w: W, h: H }];
  const outlines = sheet.placements.map((pl) => placedGeometry(pl).outline);
  const keepers = (sheet.offcuts || []).flatMap((oc) => (oc.rects?.length > 1 ? oc.rects : [oc]));
  // cutting segments with the radius of the bit making them
  const segs = [];
  let r = 0, px = null, py = null, pz = 1;
  for (const m of moves) {
    if (m.toolchange) { r = (m.tool?.dia || 0) / 2; continue; }
    if (m.x == null) continue;
    const z = m.z ?? pz;
    if (px != null && m.g === 1 && m.op !== 'screw' && (z < -1e-4 || pz < -1e-4)) segs.push([px, py, m.x, m.y, r]);
    px = m.x; py = m.y; pz = z;
  }
  return (sheet.screws || []).map((q) => {
    const p = [q.x, q.y];
    if (!stock.some((t) => q.x >= t.x + hr - 1e-6 && q.x <= t.x + t.w - hr + 1e-6 && q.y >= t.y + hr - 1e-6 && q.y <= t.y + t.h - hr + 1e-6)) return { ok: false, why: 'off the edge of the stock' };
    if (outlines.some((o) => pointInPolygon(p, o))) return { ok: false, why: 'inside a part' };
    for (const [x0, y0, x1, y1, rr] of segs) if (distToSeg(p, [x0, y0], [x1, y1]) < R + rr - 1e-3) return { ok: false, why: 'a cut comes inside its clearance' };
    return { ok: true, inKeeper: keepers.some((k) => q.x > k.x && q.x < k.x + k.w && q.y > k.y && q.y < k.y + k.h) };
  });
}

function circlePoly(cx, cy, r, n) {
  const out = [];
  for (let k = 0; k < n; k++) { const a = (2 * Math.PI * k) / n; out.push([cx + (r / Math.cos(Math.PI / n)) * Math.cos(a), cy + (r / Math.cos(Math.PI / n)) * Math.sin(a)]); }
  return out;
}

// A hole that runs down past a pocket's floor (a Blum Tandem hook hole at the
// back of a drawer side, drilled where the back dado's wall is) leaves a round
// bite in the floor face. The pocket is cut as if its floor ran straight through
// the hole (the hole is drilled deeper anyway), so its wall stays straight
// instead of the cutter going round the hole. Only the part of the hole the
// floor wraps round is filled: no wider than the hole, never past the wall.
export function fillHoleBites(pocket, circles) {
  let changed = false;
  let loops = pocket.loops;
  for (const c of circles) {
    if (c.depth < pocket.depth - 1e-3) continue;            // shallower: the pocket cuts it away
    const r = c.d / 2;
    if (c.cx + r < pocket.x0 - 0.01 || c.cx - r > pocket.x1 + 0.01 || c.cy + r < pocket.y0 - 0.01 || c.cy - r > pocket.y1 + 0.01) continue;
    const onArc = (q) => Math.abs(Math.hypot(q[0] - c.cx, q[1] - c.cy) - r) < 0.004;
    const next = [];
    for (const l of loops) {
      const n = l.length;
      const on = l.map(onArc);
      if (on.every(Boolean)) { changed = true; continue; }    // the hole inside the floor: floor is solid there
      if (on.filter(Boolean).length < 3) { next.push(l); continue; }
      // runs of points on the hole's edge; each is replaced by the floor's own
      // edges carried on until they meet (straight across for a hole on a wall,
      // to the corner for a hole in an inside corner)
      let s0 = on.findIndex((v, i) => !v && on[(i + 1) % n]);
      const out = [];
      let i = (s0 + 1) % n, guard = 0;
      out.push(l[s0]);
      while (guard++ < n) {
        if (!on[i]) { if (i === s0) break; out.push(l[i]); i = (i + 1) % n; continue; }
        const run = [];
        while (on[i] && run.length < n) { run.push(i); i = (i + 1) % n; }
        const first = l[run[0]], last = l[run[run.length - 1]];
        const before = out[out.length - 1], after = l[i];
        if (run.length < 3) { for (const k of run) out.push(l[k]); continue; }
        // where the edge before the run and the edge after it meet
        const d1 = [first[0] - before[0], first[1] - before[1]], d2 = [after[0] - last[0], after[1] - last[1]];
        const den = d1[0] * d2[1] - d1[1] * d2[0];
        const L1 = Math.hypot(...d1), L2 = Math.hypot(...d2);
        let keep = null;
        if (L1 > 1e-6 && L2 > 1e-6 && Math.abs(den) / (L1 * L2) < 1e-3) {
          // in line: the wall runs straight on
          const off = Math.abs((last[0] - first[0]) * d1[1] - (last[1] - first[1]) * d1[0]) / L1;
          if (off < 0.004) keep = [first, last];
        } else if (L1 > 1e-6 && L2 > 1e-6) {
          const t = ((last[0] - first[0]) * d2[1] - (last[1] - first[1]) * d2[0]) / den;
          const X = [first[0] + t * d1[0], first[1] + t * d1[1]];
          if (t > 0 && Math.hypot(X[0] - c.cx, X[1] - c.cy) <= r + 0.004) keep = [first, X, last];
        }
        if (keep) { out.push(...keep); changed = true; } else for (const k of run) out.push(l[k]);
      }
      next.push(out.filter((q, k) => k === 0 || Math.hypot(q[0] - out[k - 1][0], q[1] - out[k - 1][1]) > 1e-7));
    }
    loops = next;
  }
  if (!changed) return pocket;
  // the floor was bitten, never grown: what's added is only inside the hole
  return { ...pocket, loops: loops.map((l, i) => (i === 0 ? ensureCCW(l) : ensureCW(l))) };
}

// Dados joined across parts (joinAcross) usually save a lift and a trip, but
// not always (a part whose dados already flow in one pass can do worse joined),
// so the sheet is planned with every join, then with each join left out in
// turn, and the fastest is kept.
// The parts' profile paths and where their tabs go: shared by the toolpath and
// by sheetTabs (tab markers on a sheet that has no toolpaths yet).
function profileItems(sheet, cfg, geo, warnings, pocketsOf = () => []) {
  const tool = cfg.tool;
  const r = tool.dia / 2;
  const T = cfg.thickness;
  // Finish allowance (the bit's finishAllow): the roughing paths (roughLoops) run
  // that much further off every edge; the finish pass cuts the true paths (loops).
  // A cutout too small for the rough path is roughed on its finish path.
  const fin = finishAllowOf(tool);
  const loopsFor = ({ g, label }, extra = 0) => {
    const out = [];
    for (const h of g.holes) {
      const hb = bbox(h);
      if (Math.min(hb.w, hb.h) < tool.dia + 1e-3) { if (!extra) warnings.push(`${label}: cutout smaller than the profile tool — skipped`); continue; }
      let inner = extra && Math.min(hb.w, hb.h) >= tool.dia + 2 * extra + 1e-3 ? offset([h], -r - extra, 'miter') : [];
      if (inner.length !== 1) inner = offset([h], -r, 'miter');
      for (const l of inner) out.push(cfg.climb ? ensureCW(l) : ensureCCW(l));
    }
    const outers = offset([g.outline], r + extra, 'miter').sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
    out.push(cfg.climb ? ensureCCW(outers[0]) : ensureCW(outers[0]));
    return out;
  };
  // tabs: on parts under maxArea sq in (0 = every part); tab top = material left at the bottom
  // hand-placed tabs (sheet.tabsManual, a list of { x, y }) take the place of the
  // automatic ones on this sheet, and are cut even when the job holds parts another way
  const manualTabs = Array.isArray(sheet.tabsManual) ? sheet.tabsManual : null;
  const tabsOn = (usesTabs(cfg) || (manualTabs && manualTabs.length > 0)) && !!cfg.tabs;
  const tabCfg = tabsOn && cfg.tabs.length > 0 && cfg.tabs.thickness > 0 && cfg.tabs.thickness < T
    ? { ...cfg.tabs, z: -(T - cfg.tabs.thickness) } : null;
  if (tabsOn && !tabCfg) warnings.push('Tabs are on but need a length above zero and a thickness between 0 and the material thickness — no tabs cut');
  const items = geo.map((x, pi) => {
    const a = Math.abs(signedArea(x.g.outline));
    const tabs = tabCfg && (!(tabCfg.maxArea > 0) || a < tabCfg.maxArea) ? tabCfg : null;
    const loops = loopsFor(x);
    let roughLoops = fin > 0 ? loopsFor(x, fin) : loops;
    if (roughLoops.length !== loops.length) roughLoops = loops;   // (a cutout that splits when grown: rough it on its true path)
    return { ...x, pi, loops, roughLoops, area: a, tabs, center: [(x.g.box.x0 + x.g.box.x1) / 2, (x.g.box.y0 + x.g.box.y1) / 2],
             pockets: pocketsOf(pi) };
  });
  if (manualTabs) placeManualTabs(items, tool, tabCfg, manualTabs, warnings);
  else planSheetTabs(items, tool, sheet, warnings, (cfg.screws?.on || sheet.screwsManual) && sheet.screws?.length ? sheet.screws : []);
  // where the tabs are (centres on the bit's path), for the sheet view
  const tabMarks = [];
  for (const x of items) for (const [p, q] of x.tabs?.spans || []) {
    const c = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    if (!tabMarks.some((m) => Math.hypot(m.x - c[0], m.y - c[1]) < 0.05)) tabMarks.push({ x: +c[0].toFixed(4), y: +c[1].toFixed(4), a: Math.atan2(q[1] - p[1], q[0] - p[0]) });
  }
  const tabPaths = items.map((x) => x.loops[x.loops.length - 1]);
  return { items, tabMarks, tabPaths };
}

// Tab markers for a sheet before it has toolpaths: the same tabs the toolpath
// will cut (automatic or hand-placed), and the bit's paths they sit on.
export function sheetTabs(sheet, cfg) {
  const geo = sheet.placements.map((pl) => ({ pl, g: placedGeometry(pl), label: pl.label || pl.part.name }));
  const { tabMarks, tabPaths } = profileItems(sheet, cfg, geo, []);
  return { tabs: tabMarks, tabPaths };
}

export function sheetToolpaths(sheet, cfg) {
  if (cfg.joinDados === false) return sheetPlan(sheet, cfg, null);
  if (cfg.joinDados === 'all') return sheetPlan(sheet, cfg, new Set());   // every join, faster or not
  let best = sheetPlan(sheet, cfg, new Set());
  let skip = new Set();
  for (let k = 0; k < (best.joins || 0); k++) {
    const trial = new Set([...skip, k]);
    const r = sheetPlan(sheet, cfg, trial);
    if (r.stats.estMinutes < best.stats.estMinutes - 1e-4) { best = r; skip = trial; }
  }
  best.stats.joinedDados = (best.joins || 0) - skip.size;
  return best;
}

function sheetPlan(sheet, cfg, joinSkip) {
  const warnings = [];
  const pb = new PathBuilder(cfg.safeZ);
  pb.hopZ = cfg.hopZ ?? 0.1;
  const T = cfg.thickness;
  const geo = sheet.placements.map((pl) => ({ pl, g: placedGeometry(pl), label: pl.label || pl.part.name }));
  const dado = cfg.dadoSameTool || !cfg.dadoTool ? cfg.tool : cfg.dadoTool;
  // Short hops: the next op is on the part just cut (not yet cut free) and the
  // move stays over that part (its outline grown by the tool path) -> only lift
  // to hopZ. Anything else goes up to safe Z.
  const reachR = Math.max(cfg.tool.dia, dado.dia) / 2 + 0.05;
  const regionCache = new Map();
  const regionOf = (pi) => {
    if (!regionCache.has(pi)) regionCache.set(pi, offset([geo[pi].g.outline], reachR, 'miter'));
    return regionCache.get(pi);
  };
  let curPart = null;
  const lowTo = (pi) => (q) => {
    if (curPart !== pi || pb.x == null || cfg.hopZ === 0) return false;
    const a = [pb.x, pb.y], reg = regionOf(pi);
    const n = Math.max(2, Math.ceil(dist(a, q) / 0.25));
    for (let k = 0; k <= n; k++) if (!inOrOn([a[0] + ((q[0] - a[0]) * k) / n, a[1] + ((q[1] - a[1]) * k) / n], reg)) return false;
    return true;
  };
  const sameTool = dado === cfg.tool || (dado.dia === cfg.tool.dia && dado.name === cfg.tool.name);

  // ---- holes: round holes that match a drill (or a loaded bit) become drill ops ----
  const drills = (cfg.drills || []).filter((d) => d.dia > 0);
  const candidates = [dado, cfg.tool, ...drills].filter((t, i, arr) => arr.findIndex((u) => Math.abs(u.dia - t.dia) < 1e-6) === i);
  const matchTool = (d) => candidates.find((t) => Math.abs(t.dia - d) <= DRILL_TOL);
  const drillOps = [];
  const fullDepth = T + (cfg.overcut || 0);
  for (const x of geo) {
    const pockets = [], holes = [];
    const round = [];   // small round holes, drilled or not (see fillHoleBites)
    for (const p of x.g.pockets) {
      const c = p.loops.length === 1 && asCircle(p.loops[0]);
      const t = c && matchTool(c.d);
      if (c && (t || c.d < dado.dia - 1e-3)) round.push({ cx: c.cx, cy: c.cy, d: c.d, depth: p.depth });
      if (t) drillOps.push({ x: c.cx, y: c.cy, center: [c.cx, c.cy], d: c.d, depth: p.depth, tool: t, label: x.label, pi: geo.indexOf(x) });
      else if (c && c.d < dado.dia - 1e-3) warnings.push(`${x.label}: ${c.d.toFixed(3)}" hole has no matching drill — skipped`);
      else pockets.push(p); // bigger round holes (hinge cups) are milled as pockets
    }
    for (const h of x.g.holes) {
      const c = asCircle(h);
      const t = c && matchTool(c.d);
      if (c && (t || c.d < cfg.tool.dia + 1e-3)) round.push({ cx: c.cx, cy: c.cy, d: c.d, depth: Infinity });
      if (t) drillOps.push({ x: c.cx, y: c.cy, center: [c.cx, c.cy], d: c.d, depth: fullDepth, tool: t, label: x.label, through: true, pi: geo.indexOf(x) });
      else if (c && c.d < cfg.tool.dia + 1e-3) warnings.push(`${x.label}: ${c.d.toFixed(3)}" through hole has no matching drill — skipped`);
      else holes.push(h); // too big for a drill: inside contour, slug drops out
    }
    // holes drilled into a pocket's floor: the pocket goes straight across them
    const filled = round.length ? pockets.map((p) => fillHoleBites(p, round)) : pockets;
    x.g = { ...x.g, pockets: filled, holes };
    // a hole wholly inside a pocket starts at its floor (drilled after the dados,
    // so it's that much shallower); the deepest such pocket counts
    const pi = geo.indexOf(x);
    for (const o of drillOps) {
      if (o.pi !== pi) continue;
      let top = 0;
      for (const p of filled) {
        if (!(p.depth > -top) || !inRegion(o.center, p.loops)) continue;
        let clear = Infinity;
        for (const l of p.loops) for (let k = 0; k < l.length; k++) clear = Math.min(clear, distToSeg(o.center, l[k], l[(k + 1) % l.length]));
        if (clear >= o.d / 2 - 1e-3) top = -p.depth;
      }
      o.floorTop = top < o.depth * -1 + 1e-6 ? 0 : top;   // (never at or below the hole's own bottom)
    }
  }
  // Peck drilling: a hole deeper than peckOver from where it starts goes in
  // strokes of peckStep (or the bit's own Peck), lifting to peckRetract above the
  // top of the hole between them and rapiding back to just above the last stroke
  const PECK = { over: cfg.peckOver ?? 0.5, step: cfg.peckStep ?? 0.375, retract: cfg.peckRetract ?? 0.05 };
  const drillHole = (b, t, top, bottom) => {
    const deep = bottom + top;   // depth below where the hole starts (top <= 0)
    const step = deep > PECK.over + 1e-9 ? (t.peck > 0 ? t.peck : PECK.step) : 0;
    let z = top;
    while (z > -bottom + 1e-6) {
      const nz = step > 0 ? Math.max(-bottom, z - step) : -bottom;
      if (z < top - 1e-9) b.rapidZ(z + 0.02);   // back down to just above the last stroke
      b.plunge(nz, top);
      z = nz;
      if (z > -bottom + 1e-6) b.rapidZ(top + PECK.retract);   // clear the chips
    }
  };

  const home = [0, 0];
  const here = () => (pb.x == null ? home : [pb.x, pb.y]);
  let loaded = null;
  // Screw hold-downs: the first bit drills the screw holes before anything
  // else, goes to the park position and stops; the operator drives the screws
  // and continues. The nest left every spot clear of all cuts.
  // (hand-placed screws are drilled whether or not automatic screws are on)
  const SCR = (cfg.screws?.on || sheet.screwsManual) && sheet.screws?.length ? { head: 0.375, clear: 0.125, depth: 0.25, ...cfg.screws } : null;
  // screws.separate: the screw holes go in a file of their own (screwMoves),
  // drilled with the sheet's first bit and ending parked; the sheet's file then
  // starts straight in on the cutting, with no stop
  const sepScrews = !!(SCR && cfg.screws?.separate);
  let screwsDone = !SCR;
  let screwTool = null;
  const drillScrews = (t, b = pb, stop = true) => {
    const depth = SCR.depth > 0 ? SCR.depth : T + (cfg.overcut || 0);
    if (depth >= T && t.dia >= (SCR.head || 0.375) - 1e-6) warnings.push(`Screw holes go right through with the ${t.name || t.dia + 'in'} bit, which is as wide as the screw heads (${SCR.head}"): the heads will pull through. Set Hole depth to a counterbore (e.g. 0.25) or use washers.`);
    const prevOp = b.op;
    b.op = 'screw';
    b.comment(`Screw holes: ${sheet.screws.length} with ${t.name || t.dia + 'in'}, ${depth.toFixed(3)} deep`);
    for (const q of orderShortest(sheet.screws, home, (q, pos) => dist([q.x, q.y], pos), (q) => [q.x, q.y])) {
      b.rapidTo(q.x, q.y);
      b.rapidZ(0.05);
      drillHole(b, t, 0, depth);
      b.retract();
    }
    const park = cfg.park || { x: 0, y: 0 };
    b.rapidTo(park.x, park.y);
    if (stop) b.pause(`Drive a screw in each of the ${sheet.screws.length} holes just drilled, keep clear of the machine, then continue`);
    b.op = prevOp;
    curPart = null;
  };
  const load = (t, note) => {
    if (loaded === t) return;
    pb.toolchange(t, note || `${t.name || ''} ${t.dia}in`);
    loaded = t;
    curPart = null;
    if (!screwsDone) {
      screwsDone = true;
      if (sepScrews) {
        screwTool = t;
        pb.comment(`Hold-down screws: run the screw file for this sheet first (${sheet.screws.length} holes with this bit) and drive the screws before running this one`);
      } else drillScrews(t);
    }
  };
  // afterDados: the dados are already cut, so a hole inside one starts at its floor
  const drillWith = (t, afterDados = false, pi = null) => {
    const ops = drillOps.filter((o) => o.tool === t && !o.done && (pi == null || o.pi === pi));
    if (!ops.length) return;
    for (const o of ops) o.done = true;
    load(t);
    const prevOp = pb.op;
    pb.op = 'drill';
    pb.comment(`Drill ${ops.length} hole${ops.length === 1 ? '' : 's'} with ${t.name || t.dia + 'in'}`);
    // entry ipm for the first entryDepth into the sheet's face, then drill ipm
    // (handled by plunge); from a dado floor it rapids down to just above it
    for (const o of orderShortest(ops, pb.x == null ? home : [pb.x, pb.y], (o, pos) => dist(o.center, pos), (o) => o.center)) {
      pb.rapidTo(o.x, o.y, lowTo(o.pi)(o.center));
      curPart = o.pi;
      if (pb.z > 0.05) pb.rapidZ(0.05);
      drillHole(pb, t, afterDados ? o.floorTop || 0 : 0, o.depth);
    }
    pb.op = prevOp;
  };

  // ---- pockets ----
  // how far open-ended dados run past the part edge: half the bit (+0.02),
  // but the cutter stays clear of the next part
  const overtravel = () => {
    const want = dado.dia / 2 + 0.02;
    const gap = cfg.sheet?.spacing;
    if (gap == null || cfg.commonLine) return want;   // neighbours are kept clear of exactly (avoidFor)
    const room = gap - dado.dia / 2 - 0.03;
    if (room < want && !overtravel.warned) { overtravel.warned = true; warnings.push(`Part spacing ${gap}" only lets open dados run ${Math.max(0, room).toFixed(3)}" past the edge (half the bit is ${(dado.dia / 2).toFixed(3)}")`); }
    return Math.max(0.02, Math.min(want, room));
  };
  const plans = [];
  // other parts on the sheet, grown by the bit radius + 0.03: no tool centre in there
  const clippedParts = new Set();
  // screw spots: no cutter edge within the screw clearance radius
  const screwDiscs = SCR ? sheet.screws.map((q) => circlePoly(q.x, q.y, screwR(SCR) + dado.dia / 2, 24)) : [];
  const avoidFor = (pis) => {
    const others = geo.filter((_, k) => !pis.includes(k)).map((o) => o.g.outline);
    const grown = others.length ? offset(others, dado.dia / 2 + 0.03, 'round') : [];   // round: square corners would stop run-outs early near a corner
    return screwDiscs.length ? union([...grown, ...screwDiscs], []) : grown;
  };
  const groupsAll = [];   // { pi, members }: each part's pockets that touch, as one operation
  geo.forEach(({ g }, pi) => {
    // pockets that touch (floors overlap or share an edge) are one operation
    const regs = g.pockets.map((p) => union(p.loops, []));
    const grow = regs.map((rg) => offset(rg, 0.005, 'miter'));
    const parent = g.pockets.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < regs.length; i++) for (let j = i + 1; j < regs.length; j++) {
      const bi = bbox(grow[i].flat()), bj = bbox(regs[j].flat());
      if (bi.x1 < bj.x0 || bj.x1 < bi.x0 || bi.y1 < bj.y0 || bj.y1 < bi.y0) continue;
      if (area(intersect(grow[i], regs[j])) > 1e-6) parent[find(i)] = find(j);
    }
    const groups = new Map();
    g.pockets.forEach((p, i) => { const k = find(i); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); });
    for (const members of groups.values()) groupsAll.push({ pi, members });
  });
  // Dados and rabbets that run out of one part straight into one in the part
  // beside it (same depth, across the gap, lined up or a short jog apart)
  // become one operation: the bit carries on through the gap - waste, cut away
  // by the profiles anyway - instead of lifting, crossing and plunging again.
  const clusters = !joinSkip ? groupsAll.map((gr) => ({ ...gr, pis: [gr.pi], bridges: [] })) : joinAcross(groupsAll, geo, dado, screwDiscs, joinSkip);
  const joinCount = clusters.filter((c) => c.pis.length > 1 || c.skipped).length;
  for (const cl of clusters) {
    // wall passes: 'climb' (default), 'conventional', or 'either' (whichever is shorter)
    const fd = cfg.finishDir || 'climb';
    const joined = cl.pis.length > 1;
    const label = cl.pis.map((k) => geo[k].label).join(' + ');
    const g = joined ? cl.g : geo[cl.pi].g;
    const members = joined ? [...cl.members.map((p) => ({ ...p, walls: undefined })), ...cl.bridges] : cl.members;
    const plan = planGroup(members, g, dado, warnings, label, { finishClimb: fd !== 'conventional', finishEither: fd === 'either', finishPass: !!cfg.pocketFinish, finishAllow: cfg.finishAllow ?? 0.015, overtravel: overtravel(), avoid: avoidFor(cl.pis), onClip: () => clippedParts.add(label) });
    if (plan) plans.push({ ...plan, pi: cl.pis[0], pis: cl.pis, joined, hopReg: joined ? offset([g.outline], reachR, 'miter') : null, id: plans.length, center: [(g.box.x0 + g.box.x1) / 2, (g.box.y0 + g.box.y1) / 2] });
  }
  if (clippedParts.size) warnings.push(`${clippedParts.size} part${clippedParts.size === 1 ? '' : 's'} (${[...clippedParts].slice(0, 4).join(', ')}${clippedParts.size > 4 ? '…' : ''}): a dado runs out toward a part closer than a bit width plus 0.05", so it stops 0.03" short of that part instead of running half the bit past the edge`);
  // Tool order: drilling first, and each bit loaded once with everything it
  // does: drill-only bits (their holes) -> dado bit (holes, then dados) ->
  // profile bit (holes, then cutouts and outlines). When the dado bit is the
  // profile bit that's one load: holes, then each part's dados with its profile.
  // Dados before holes, so a hole in a dado starts at its floor (shallower):
  // dado bit (dados, then its own holes) -> drill-only bits -> profile bit.
  // Different dado and profile bits: no extra loads. One bit for both: when a
  // drill-only bit has holes in a dado, all the dados go first and the bit is
  // loaded again for the profiles (instead of each part's dados with its
  // profile); otherwise the holes go first as before, with no reload.
  // cfg.dadosFirst (default on): always dados first, even with one bit and no
  // hole in a dado (the price is that extra load). Off: only when it pays.
  const holesAfter = cfg.dadosFirst !== false || !sameTool || drillOps.some((o) => o.tool !== dado && o.floorTop < 0);
  if (!holesAfter) for (const t of candidates) if (t !== dado && t !== cfg.tool) drillWith(t);
  const usesDado = plans.length || drillOps.some((o) => o.tool === dado);
  // dados first: every dado on the sheet before any hole or outline, so no
  // outline weakens the sheet while dados are still to cut (costs rapid travel
  // with one bit). Only with it off does one bit cut each part's dados with its profile.
  const keepInterleave = sameTool && plans.length > 0 && !holesAfter;
  const holesPerPart = false;
  if (usesDado) {
    load(dado, `${sameTool ? 'Tool' : 'Dado tool'}: ${dado.name || ''} ${dado.dia}in`);
    if (!holesAfter) drillWith(dado);
  }
  // Keep the cutter down: a short safe move to the next row is fed at depth;
  // it lifts only when the next start is too far away or the straight move
  // would touch a wall or cut across uncut floor.
  const maxLink = dado.dia * 1.05;
  const maxCleared = cfg.stayDownMax ?? 3;   // inch of travel back over cleared floor before lifting instead
  const rD = dado.dia / 2;
  // where a group can start: its first level's starting rows (either end), or
  // its spiral starts, or its finishing passes
  const startsOfLevel = (L) => {
    if (L.spiral) return L.spiral.map((p) => p[0]);
    const firstRows = L.legPlans.flatMap((lp) => lp[0] || []).flatMap((sg) => [sg[0], sg[1]]);
    if (firstRows.length) return firstRows;
    // chain order with no rows (a dado one bit wide): its wall pieces' ends
    const wallEnds = (L.walls || []).flatMap((w) => [w.pts[0], w.pts[w.pts.length - 1]]);
    if (wallEnds.length) return wallEnds;
    return L.chains.flatMap((c) => (c.closed ? c.pts : c.either ? [c.pts[0], c.pts[c.pts.length - 1]] : [c.pts[0]]));
  };
  const startsOf = (pl) => [...new Set(pl.levels.map((L) => L.cls))].flatMap((ci) => startsOfLevel(pl.levels.find((L) => L.cls === ci)));
  // only: run just this depth class (a dry run to see where it ends);
  // starts: the start point chosen for each class
  const runGroup = (pl, P, real, only = null, starts = null, order = null) => {
    P.op = 'pocket';
    // a dado joined across parts: low hops only over those parts (and the gap between them)
    P.hopOk = pl.joined ? (a, b) => {
      const n = Math.max(2, Math.ceil(dist(a, b) / 0.25));
      for (let k = 0; k <= n; k++) if (!inOrOn([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n], pl.hopReg)) return false;
      return true;
    } : null;
    if (only == null) P.comment(`${pl.label} pocket ${pl.desc}${pl.fromRecords ? ' (cut records)' : ''}`);
    let first = true;
    let cutSegs = [], prevL = null, prevCut = [];
    const groupCut = [];   // every cut in this group so far, with its depth
    let sel = null;   // where the first pick of a class is made from (its chosen start)
    const posNow = () => (P.x == null ? home : [P.x, P.y]);
    const pickPos = () => { const p = sel || posNow(); sel = null; return p; };
    let lastCls = -1;
    const seq = order ? order.flatMap((ci) => pl.levels.filter((L) => L.cls === ci)) : pl.levels;
    for (const L of seq) {
      if (only != null && L.cls !== only) continue;
      if (L.cls !== lastCls) {
        lastCls = L.cls; sel = starts ? starts[L.cls] : null;
        // a shallower depth after a deeper one: come straight up first
        if (!first && P.z < L.z - 1e-9) { P.rapidZ(L.z); prevL = null; }
      }
      const okAt = (p) => inOrOn(p, L.allowed) || L.plunges.some((q) =>
        dist(p, q.c) <= q.slack + 0.015 || (q.approach && distToSeg(p, q.approach[0], q.approach[1]) <= 0.015));
      const clearedIn = (segsList, p) => segsList.some(([a, b]) => distToSeg(p, a, b) <= rD * 0.9);
      const stayDown = (a, b) => {
        const Ln = dist(a, b);
        const short = Ln <= maxLink;
        if (!short && Ln > maxCleared) return false;
        const n = Math.max(4, Math.ceil(Ln / 0.02));
        // a link that would cut across a dado or rabbet (more than the bit's
        // width across its leg, through floor not cut yet) lifts instead: the
        // leg is cut along its length, never across it
        if (L.legRects && Ln > 2.1 * rD) {
          const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
          const k = L.legRects.findIndex((g) => m[0] >= g.x0 - 0.05 && m[0] <= g.x1 + 0.05 && m[1] >= g.y0 - 0.05 && m[1] <= g.y1 + 0.05);
          if (k >= 0 && Math.abs(L.legsAlong[k] ? b[1] - a[1] : b[0] - a[0]) > 0.005) {
            for (let j = 0; j <= n; j++) {
              const p = [a[0] + ((b[0] - a[0]) * j) / n, a[1] + ((b[1] - a[1]) * j) / n];
              if (!clearedIn(cutSegs, p) && dist(p, a) > rD && dist(p, b) > rD) return false;
            }
          }
        }
        for (let k = 0; k <= n; k++) {
          const p = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
          if (!okAt(p)) return false;
          if (!short && !L.anyLink && !(L.chainOrder && Ln <= CHAIN_LINK) && !clearedIn(cutSegs, p) && dist(p, a) > rD && dist(p, b) > rD) return false;
        }
        return true;
      };
      const feedTo = (x, y) => { cutSegs.push([[P.x, P.y], [x, y]]); groupCut.push({ a: [P.x, P.y], b: [x, y], z: Math.max(P.z, L.z) }); P.feed(x, y, dado.feed); };
      // get to (x, y) at this level's depth
      // Ramp into the cut along the path about to be cut (ahead), at the ramp
      // angle, instead of plunging: start that far along it, come back down to
      // (x, y) while descending, then the path is cut at full depth from there.
      const rampAngle = Math.min(80, cfg.pocketRampAngle ?? 0);
      const rampTo = (x, y, ahead, mode) => {
        const zTop = mode === 'here' ? P.z : L.zTop;
        const dz = zTop - L.z;
        if (!(rampAngle > 0) || dz <= 1e-6 || !ahead.length) return false;
        const want = dz / Math.tan((rampAngle * Math.PI) / 180);
        const pts = [[x, y]];
        let got = 0;
        for (const q of ahead) {
          const a = pts[pts.length - 1], d = dist(a, q);
          if (got + d >= want) { const t = (want - got) / d; pts.push([a[0] + (q[0] - a[0]) * t, a[1] + (q[1] - a[1]) * t]); got = want; break; }
          pts.push([q[0], q[1]]); got += d;
        }
        if (got < 0.02 || dz / got > Math.tan((Math.min(80, rampAngle + 1) * Math.PI) / 180)) return false;   // no room for the ramp: plunge
        const R = pts[pts.length - 1];
        if (mode === 'start') { P.rapidTo(R[0], R[1], real ? lowTo(pl.pi)(R) : false); if (P.z > zTop + 0.05) P.rapidZ(zTop + 0.05); }
        else if (mode === 'hop') { const hh = P.hopOk && !P.hopOk([P.x, P.y], R) ? P.safeZ : P.hopHeight(); if (P.z < hh) P.rapidZ(hh); P.moves.push({ g: 0, x: R[0], y: R[1], z: P.z }); P.x = R[0]; P.y = R[1]; if (P.z > zTop + 0.05) P.rapidZ(zTop + 0.05); }
        else { for (let k = 1; k < pts.length; k++) P.feed(pts[k][0], pts[k][1], dado.feed); }   // 'here': along floor the last level cleared
        // down the ramp, never faster in Z than the bit's plunge rate
        const z0 = mode === 'here' ? P.z : zTop + 0.02;
        const f = Math.min(dado.feed, (dado.drillFeed || dado.feed) * got / Math.max(1e-6, z0 - L.z));
        let s = 0;
        for (let k = pts.length - 2; k >= 0; k--) {
          s += dist(pts[k], pts[k + 1]);
          P.feed3(pts[k][0], pts[k][1], z0 + ((L.z - z0) * s) / got, f, { ramp: true });
        }
        return true;
      };
      const goTo = (x, y, ahead = []) => {
        if (first) {
          if (!rampTo(x, y, ahead, 'start')) P.startAt(x, y, L.z, real ? lowTo(pl.pi)([x, y]) : false, L.zTop);
          first = false; if (real) curPart = pl.pi; return;
        }
        const here = posNow();
        if (dist(here, [x, y]) < 1e-6) { if (P.z > L.z + 1e-9 && !rampTo(x, y, ahead, 'here')) P.plunge(L.z, L.zTop); return; }
        if (P.z > L.z + 1e-9 && prevL) {
          // new, deeper level: back over the last level's cleared floor, then down
          const n = Math.max(4, Math.ceil(dist(here, [x, y]) / 0.02));
          let ok = dist(here, [x, y]) <= maxCleared;
          for (let k = 0; k <= n && ok; k++) { const p = [here[0] + ((x - here[0]) * k) / n, here[1] + ((y - here[1]) * k) / n]; ok = inOrOn(p, prevL.allowed) && (clearedIn(prevCut, p) || dist(p, here) <= rD || dist(p, [x, y]) <= rD); }
          if (ok) { P.feed(x, y, dado.feed); if (!rampTo(x, y, ahead, 'here')) P.plunge(L.z, L.zTop); return; }
          if (!rampTo(x, y, ahead, 'hop')) P.hopTo(x, y, L.z, L.zTop);
          return;
        }
        if (stayDown(here, [x, y])) feedTo(x, y);
        else if (!rampTo(x, y, ahead, 'hop')) {
          // landing where this depth is already cut all round the bit: straight
          // down to just above that floor, no slow entry from the top
          // (anything this group cut already, at any depth: a dado's floor where it
          // runs into a deeper rabbet counts too)
          const ring = [[x, y], ...[...Array(12)].map((_, k) => [x + Math.cos((k * Math.PI) / 6) * (rD - 0.005), y + Math.sin((k * Math.PI) / 6) * (rD - 0.005)])];
          const floorAt = (q) => groupCut.reduce((zz, c) => (c.z < zz && distToSeg(q, c.a, c.b) <= rD - 1e-4 ? c.z : zz), 0);
          const top = Math.max(L.z, Math.min(L.zTop, Math.max(...ring.map(floorAt))));
          P.hopTo(x, y, L.z, top);
        }
      };
      const runPath = (path, base) => {
        P.op = base;
        const ahead = [];
        for (let k = 1; k < path.length && path[k][2] !== 'hop'; k++) ahead.push(path[k]);
        goTo(path[0][0], path[0][1], ahead);
        for (let k = 1; k < path.length; k++) {
          const [x, y, tag] = path[k];
          if (tag === 'hop') { P.hopTo(x, y, L.z, L.zTop); continue; }
          P.op = tag === 'relief' ? 'relief' : base;
          feedTo(x, y);
        }
      };
      if (L.spiral) {
        P.op = 'pocket';
        const here = pickPos();
        runPath(L.spiral.reduce((b, p) => (dist(p[0], here) < dist(b[0], here) ? p : b)), 'pocket');
      } else {
        // clearing: in each leg the rows go in its order (farthest from the
        // finished edges first); across legs, the next row is the nearest one
        // the bit can reach without lifting, else the nearest
        P.op = 'pocket';
        const items = [];
        // a stub (a row no longer than 3 bit widths: the bit of a row left where
        // a dado crosses a groove, past the wall pass) isn't bound by the row
        // order: it's cut whenever the bit passes, instead of pulling it across
        // the part and back (a back dado's two corner stubs before its long row)
        const stubLen = cfg.stubsFree === false ? -1 : 3 * dado.dia + 1e-6;
        // the end piece of a row whose rest runs along a finishing pass (at the
        // corner of a U or L): free up to an inch, so it's cut from whichever
        // end the bit is at instead of waiting on a row that runs the part's length
        const shortLen = cfg.stubsFree === false ? -1 : 1.0 + 1e-6;
        L.legPlans.forEach((lp, k) => lp.forEach((group, rank) => group.forEach((sg) => {
          // the row's extent along the leg: it waits only for earlier rows beside it
          const ax = lp.alongX === false ? 1 : 0;
          items.push({ sg, onWall: !!sg.onWall, li: lp.leg ?? k, rank, free: dist(sg[0], sg[1]) <= (sg.cutShort ? Math.max(stubLen, shortLen) : stubLen), lo: Math.min(sg[0][ax], sg[1][ax]), hi: Math.max(sg[0][ax], sg[1][ax]) });
        })));
        // chain order: each leg's piece of the wall pass is its last row (either way)
        for (const w of L.walls || []) {
          const ax = L.legsAlong[w.leg] === false ? 1 : 0;
          const vs = w.pts.map((q) => q[ax]);
          items.push({ sg: [w.pts[0], w.pts[w.pts.length - 1]], wall: w, li: w.leg, rank: 1e6, free: false, lo: Math.min(...vs), hi: Math.max(...vs) });
        }
        // A leg's rows in places apart from each other (a groove's ends, where
        // it runs into a rabbet at each end of a drawer side) are kept in order
        // within each place, not across them: otherwise every rank goes to one
        // end and back to the other.
        {
          const segD = (s1, s2) => Math.min(distToSeg(s1[0], s2[0], s2[1]), distToSeg(s1[1], s2[0], s2[1]), distToSeg(s2[0], s1[0], s1[1]), distToSeg(s2[1], s1[0], s1[1]));
          const near = 2.5 * ((cfg.dadoTool || cfg.tool).dia);
          for (const li of new Set(items.map((it) => it.li))) {
            const mine = items.filter((it) => it.li === li);
            const parent = mine.map((_, i) => i);
            const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
            for (let i = 0; i < mine.length; i++) for (let j = i + 1; j < mine.length; j++) if (find(i) !== find(j) && segD(mine[i].sg, mine[j].sg) < near) parent[find(i)] = find(j);
            mine.forEach((it, i) => { it.li = `${li}.${find(i)}`; });
          }
        }
        for (const it of items) it.base = it.li;
        // Chain order: a leg that joins two others (the dado across the bottom of
        // a C) may hold back its last pass: when its pass count would leave the
        // bit at the wrong end, the far leg is cut first and the held pass brings
        // the bit back. The orders below try it both ways.
        if (L.chainOrder && L.legRects) {
          const touch = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > -1e-3 && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > -1e-3;
          const middle = new Set(L.legRects.map((a, i) => i).filter((i) => L.legRects.filter((b, j) => j !== i && touch(L.legRects[i], b)).length >= 2));
          for (const base of new Set(items.map((it) => it.base))) {
            if (!middle.has(+String(base).split('.')[0])) continue;
            const mine = items.filter((it) => it.base === base && !it.free);
            const top = Math.max(...mine.map((it) => it.rank));
            if (mine.some((it) => it.rank < top)) for (const it of mine) if (it.rank === top) it.li = `${base}~t`;
          }
        }
        // The rows' order. Nearest-next alone can strand a far leg (a drawer side:
        // one end's rabbet, across to the other, back for the groove, across
        // again), so whole orders are compared too: leg by leg in every order of
        // the legs (each leg's rows still farthest-from-the-walls first), ending
        // near where the finishing starts. Lifting counts extra.
        const LIFT = 2;   // inches of travel a lift-and-plunge is worth
        const downLink = L.chainOrder ? CHAIN_LINK : 0.5;   // links up to this long are fed at depth
        const ovTol = 0.02;
        const finStarts = L.chains.flatMap((c) => (c.closed ? c.pts : [c.pts[0], c.pts[c.pts.length - 1]]));
        const toFinish = (p) => (finStarts.length ? Math.min(...finStarts.map((q) => dist(p, q))) : 0);
        const legsOf = [...new Set(items.map((it) => it.li))];
        const greedySeq = (start, legOrder) => {
          const left = items.slice();
          const seq = [];
          let here = start, cost = 0, first = true;
          while (left.length) {
            // a row waits for the leg's earlier-ranked rows that lie beside it
            // (overlap along the leg), not for ones at the far end of the leg: the
            // two ends of a wall-side row the finishing pass cut short go with
            // whichever end the bit is at, not across the part and back
            const waits = (it) => !it.free && left.some((o) => o !== it && !o.free && o.base === it.base && o.rank < it.rank && Math.min(o.hi, it.hi) - Math.max(o.lo, it.lo) > ovTol);
            // leg by leg: only the first unfinished leg in legOrder
            const legNow = legOrder ? legOrder.find((li) => left.some((it) => it.li === li)) : null;
            let best = null;
            const pick = (anyLeg) => left.forEach((it, k) => {
              if (waits(it) || (!anyLeg && legNow != null && it.li !== legNow)) return;
              it.sg.forEach((e, ei) => {
                const d = dist(e, here);
                const sc = d + (first || d > downLink ? LIFT : 0);
                if (!best || sc < best.sc) best = { sc, k, ei };
              });
            });
            pick(false);
            if (!best) pick(true);   // (an order that can't be kept: nearest next)
            const it = left.splice(best.k, 1)[0];
            const [a, b] = best.ei === 0 ? it.sg : [it.sg[1], it.sg[0]];
            seq.push([a, b, it]);
            cost += best.sc + dist(a, b);
            here = b;
            first = false;
          }
          return { seq, cost: cost + toFinish(here) };
        };
        const start0 = pickPos();
        let plan = null;
        const consider = (r) => { if (!plan || r.cost < plan.cost - 1e-6) plan = r; };
        if (legsOf.length > 1 && legsOf.length <= 5) {
          const perm = (rest, acc) => {
            if (!rest.length) { consider(greedySeq(start0, acc)); return; }
            rest.forEach((li, i) => perm([...rest.slice(0, i), ...rest.slice(i + 1)], [...acc, li]));
          };
          perm(legsOf, []);
        }
        // nearest-next as it was: kept when it's no worse
        const greedy = greedySeq(start0, null);
        // (chain order: legs kept whole unless nearest-next is really better)
        if (!plan || (L.chainOrder ? greedy.cost < plan.cost - 0.5 : greedy.cost <= plan.cost + 1e-6)) plan = greedy;
        for (const [a, b, it] of plan.seq) {
          if (it && it.wall) { runPath(chainPath(it.wall, a, (p) => inOrOn(p, L.allowed, 3e-3)), 'finish'); continue; }
          P.op = 'pocket';
          goTo(a[0], a[1], [b]);
          P.op = it?.onWall ? 'finish' : 'pocket';
          feedTo(b[0], b[1]);
        }
        // finishing: every finished edge, nearest pass first
        const inside = (p) => inOrOn(p, L.allowed, 3e-3);
        // shortest tour through the finishing passes (each can run either way)
        const cEntry = (c, pos) => (c.closed ? nearestOnLoop(c.pts, pos).d : c.either ? Math.min(dist(c.pts[0], pos), dist(c.pts[c.pts.length - 1], pos)) : dist(c.pts[0], pos));
        const cExit = (c, pos) => (c.closed ? nearestOnLoop(c.pts, pos).p : c.either ? (dist(c.pts[0], pos) <= dist(c.pts[c.pts.length - 1], pos) ? c.pts[c.pts.length - 1] : c.pts[0]) : c.pts[c.pts.length - 1]);
        const from = pickPos();
        let first1 = true;
        for (const c of L.chains.length > 1 ? orderShortest(L.chains, from, cEntry, cExit, 20) : L.chains) {
          const here = first1 ? from : posNow();
          first1 = false;
          runPath(chainPath(c, here, inside), 'finish');
        }
        for (const q of L.loose) { P.op = 'relief'; goTo(q.c[0], q.c[1]); }
      }
      P.op = 'pocket';
      prevL = L; prevCut = cutSegs; cutSegs = [];
    }
  };
  // ordering: enter at the nearest start; where it ends is found by a dry run
  const pocketEntry = (pl, pos) => Math.min(...startsOf(pl).map((p) => dist(p, pos)));
  const exitMemo = new Map();
  const pocketExit = (pl, pos) => {
    const st = startsOf(pl);
    let k = 0;
    st.forEach((p, i) => { if (dist(p, pos) < dist(st[k], pos)) k = i; });
    const key = `${pl.id}|${k}`;
    if (!exitMemo.has(key)) {
      const dry = new PathBuilder(cfg.safeZ);
      dry.hopZ = cfg.hopZ ?? 0.1;
      dry.x = st[k][0]; dry.y = st[k][1];
      const keep = curPart;
      const po = planOrder(pl, st[k]);
      runGroup(pl, dry, false, null, po.starts, po.order);
      curPart = keep;
      exitMemo.set(key, [dry.x, dry.y]);
    }
    return exitMemo.get(key);
  };
  // class by class: start each where the trip in plus the trip on to the next
  // class is shortest (each candidate tried in a dry run)
  const jogIpm = cfg.machine?.maxXY ?? 240;
  // minutes, with the machine's real speeds and acceleration
  const movesTime = (moves, from) => machineTime(from ? [{ g: 0, ...from }, ...moves] : moves, cfg).total / 60;
  const classExit = new Map();
  const classTime = new Map();
  const exitOfClass = (pl, ci, start) => {
    const key = `${pl.id}|${ci}|${start[0].toFixed(3)},${start[1].toFixed(3)}`;
    if (!classExit.has(key)) {
      const dry = new PathBuilder(cfg.safeZ);
      dry.hopZ = cfg.hopZ ?? 0.1;
      dry.x = start[0]; dry.y = start[1];
      const keep = curPart;
      const st = []; st[ci] = start;
      runGroup(pl, dry, false, ci, st);
      curPart = keep;
      classExit.set(key, [dry.x, dry.y]);
      // each lift inside the pocket after the first entry counts 2 s more than the
      // estimate gives it (the cutter stays down wherever it safely can: on a near
      // tie, the start that keeps it down wins)
      // and a rapid inside it counts twice (on a near tie, the start that keeps
      // the cutter in the cut wins over one that saves the same travel outside)
      let lifts = 0, inRap = 0, zPrev = cfg.safeZ, pPrev = start;
      for (const m of dry.moves) {
        if (m.z == null) continue;
        if (m.g === 0 && zPrev < -1e-6 && m.z > zPrev + 1e-6) lifts++;
        if (m.g === 0 && m.x != null && lifts) inRap += dist(pPrev, [m.x, m.y]);
        zPrev = m.z;
        if (m.x != null) pPrev = [m.x, m.y];
      }
      classTime.set(key, movesTime(dry.moves, { x: start[0], y: start[1], z: cfg.safeZ }) + (lifts * 2) / 60 + inRap / jogIpm);
    }
    return classExit.get(key);
  };
  const timeOfClass = (pl, ci, start) => { exitOfClass(pl, ci, start); return classTime.get(`${pl.id}|${ci}|${start[0].toFixed(3)},${start[1].toFixed(3)}`); };
  // Which depth goes first (any order cuts the same shape: a depth not cut yet
  // counts as open either way) and where each starts: every order tried, each
  // depth's start picked by time to get there + time inside + time on to the next.
  const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
  const planOrder = (pl, from) => {
    const present = [...new Set(pl.levels.map((L) => L.cls))];
    let best = null;
    for (const order of (present.length <= 4 ? perms(present) : [present])) {
      const r = chooseStarts(pl, from, order);
      if (!best || r.cost < best.cost) best = { ...r, order };
    }
    return best;
  };
  const chooseStarts = (pl, from, order) => {
    const firstLevel = (ci) => pl.levels.find((L) => L.cls === ci);
    const starts = [];
    let pos = from, total = 0;
    for (let k = 0; k < order.length; k++) {
      const ci = order[k];
      const L = firstLevel(ci);
      if (!L) continue;
      const cands = startsOfLevel(L);
      const nextL = k + 1 < order.length ? firstLevel(order[k + 1]) : null;
      const nextStarts = nextL ? startsOfLevel(nextL) : null;
      // time to get there + time inside (lifts, travel) + time on to the next class
      let best = null;
      const uniq = cands.filter((c, i) => cands.findIndex((q) => dist(q, c) < 1e-6) === i);
      for (const c of uniq) {
        let cost = dist(pos, c) / jogIpm;
        if (best && cost > best.cost) continue;
        cost += timeOfClass(pl, ci, c);
        if (nextStarts) { const ex = exitOfClass(pl, ci, c); cost += Math.min(...nextStarts.map((q) => dist(ex, q))) / jogIpm; }
        if (!best || cost < best.cost) best = { cost, c };
      }
      starts[ci] = best.c;
      total += best.cost;
      pos = exitOfClass(pl, ci, best.c);
    }
    return { starts, cost: total };
  };
  const emitPocket = (pl) => { if (pl.done) return; pl.done = true; const po = planOrder(pl, pb.x == null ? home : [pb.x, pb.y]); runGroup(pl, pb, true, null, po.starts, po.order); pb.hopOk = null; };
  // same bit for dados and profiles: each part's dados go right before its profile
  const interleave = keepInterleave;
  if (plans.length && !interleave) {
    for (const pl of orderShortest(plans, here(), pocketEntry, pocketExit)) emitPocket(pl);
  }
  if (holesAfter && !interleave) {
    if (usesDado) drillWith(dado, true);
    for (const t of candidates) if (t !== dado && t !== cfg.tool) drillWith(t, true);
  }

  // ---- profiles ----
  pb.op = 'profile';
  const tool = cfg.tool;
  const r = tool.dia / 2;
  if (!(sameTool && loaded === dado)) load(tool, `${sameTool ? 'Tool' : 'Profile tool'}: ${tool.name || ''} ${tool.dia}in`);
  loaded = tool;
  if (tool !== dado) drillWith(tool, true);   // the dados are cut by now
  else if (!holesPerPart) drillWith(tool, true);   // one bit, no dados: its holes before the profiles
  pb.op = 'profile';
  const skin = usesSkin(cfg) ? Math.max(0, Math.min(cfg.onionSkin || 0, T - 0.01)) : 0;
  const full = T + (cfg.overcut || 0);
  // Finish allowance (the bit's finishAllow): the roughing passes run that far off
  // every edge and stop FIN_WEB short of through (the parts stay held), then one
  // pass at full depth on the true path cuts the edge and frees the part, with
  // almost nothing against the bit. It takes the onion skin pass's place.
  const fin = finishAllowOf(tool);
  const FIN_WEB = 0.02;
  const roughTarget = skin > 0 ? T - skin : (fin > 0 ? T - Math.min(FIN_WEB, T / 2) : full);

  const { items: finItems, tabMarks, tabPaths } = profileItems(sheet, cfg, geo, warnings, (pi) => (interleave ? plans.filter((pl) => pl.pis.includes(pi)) : []));
  // the roughing runs on the rough paths (with the tabs moved out onto them)
  const items = fin > 0 ? finItems.map((x) => ({ ...x, loops: x.roughLoops,
    tabs: x.tabs && x.tabs.spans ? { ...x.tabs, spans: projectSpans(x.tabs.spans, x.roughLoops[x.roughLoops.length - 1]) } : x.tabs })) : finItems;
  // Shared cut lines: where two parts' outline paths run along the same line
  // (the parts sit exactly the bit apart), that stretch is one cut. Each is
  // recorded on both parts; in each pass whichever part is cut first cuts it.
  let sharedTotal = 0;
  if (cfg.commonLine) {
    for (const x of items) x.shared = [];
    const outer = (x) => x.loops[x.loops.length - 1];
    const boxes = items.map((x) => bbox(outer(x)));
    for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
      const A = boxes[i], B = boxes[j];
      if (A.x0 > B.x1 + 0.01 || B.x0 > A.x1 + 0.01 || A.y0 > B.y1 + 0.01 || B.y0 > A.y1 + 0.01) continue;
      const la = outer(items[i]), lb = outer(items[j]);
      for (let ea = 0; ea < la.length; ea++) {
        const a0 = la[ea], a1 = la[(ea + 1) % la.length], La = dist(a0, a1);
        if (La < 0.05) continue;
        const ua = [(a1[0] - a0[0]) / La, (a1[1] - a0[1]) / La];
        for (let eb = 0; eb < lb.length; eb++) {
          const b0 = lb[eb], b1 = lb[(eb + 1) % lb.length], Lb = dist(b0, b1);
          if (Lb < 0.05) continue;
          const ub = [(b1[0] - b0[0]) / Lb, (b1[1] - b0[1]) / Lb];
          if (ua[0] * ub[0] + ua[1] * ub[1] > -0.9999) continue;          // runs the other way along the same line
          const off = (p) => Math.abs((p[0] - a0[0]) * ua[1] - (p[1] - a0[1]) * ua[0]);
          if (off(b0) > 0.004 || off(b1) > 0.004) continue;
          const t0 = (b0[0] - a0[0]) * ua[0] + (b0[1] - a0[1]) * ua[1], t1 = (b1[0] - a0[0]) * ua[0] + (b1[1] - a0[1]) * ua[1];
          const lo = Math.max(0, Math.min(t0, t1)), hi = Math.min(La, Math.max(t0, t1));
          if (hi - lo < 0.05) continue;
          const pA0 = [a0[0] + ua[0] * lo, a0[1] + ua[1] * lo], pA1 = [a0[0] + ua[0] * hi, a0[1] + ua[1] * hi];
          const onB = (p) => { const t = Math.max(0, Math.min(Lb, (p[0] - b0[0]) * ub[0] + (p[1] - b0[1]) * ub[1])); return [b0[0] + ub[0] * t, b0[1] + ub[1] * t]; };
          const id = `${i}|${j}|${ea}|${eb}`;
          items[i].shared.push({ id, pts: [pA0, pA1], other: j });
          items[j].shared.push({ id, pts: [onB(pA1), onB(pA0)], other: i });
          sharedTotal += hi - lo;
        }
      }
    }
  }
  // a part's dados still to cut (a joined one is cut with the first of its parts)
  const pk = (x) => x.pockets.filter((pl) => !pl.done);
  const holesDone = new Set();
  const runPart = (x, zs, note, withPockets = false, passDone = null) => {
    if (withPockets && pk(x).length) {
      // same bit: this part's dados right before its profile, no trip back across the sheet
      for (const pl of orderShortest(pk(x), here(), pocketEntry, pocketExit, 30)) emitPocket(pl);
      pb.op = 'profile';
    }
    // one bit, dados first: this part's holes right after its dados
    if (holesPerPart && !holesDone.has(x.pi)) { holesDone.add(x.pi); drillWith(dado, true, x.pi); pb.op = 'profile'; }
    pb.comment(note ? `${x.label} ${note}` : x.label);
    // cutouts first (nearest first), outline last
    const holes = x.loops.slice(0, -1);
    while (holes.length) {
      let bi = 0, bd = Infinity;
      holes.forEach((l, i) => { const d = nearestVertex([l], here()); if (d < bd) { bd = d; bi = i; } });
      contour(pb, holes.splice(bi, 1)[0], zs, tool, null, lowTo(x.pi));
      // a slug cut right through may be loose: don't skim over it
      curPart = zs[zs.length - 1] <= -T + 1e-6 ? null : x.pi;
    }
    // stretches a neighbour already cut in this pass are left out
    const skip = passDone && x.shared ? x.shared.filter((sp) => passDone.has(sp.other)).map((sp) => sp.pts) : [];
    if (skip.length) contourRuns(pb, x.loops[x.loops.length - 1], zs, tool, x.tabs, lowTo(x.pi), skip);
    else contour(pb, x.loops[x.loops.length - 1], zs, tool, x.tabs, lowTo(x.pi));
    if (passDone) passDone.add(x.pi);
    curPart = null; // the outline may have cut it free
  };
  // a part is entered at its nearest dado end (when interleaved) or contour
  // vertex, and left where its outline starts and ends
  const partEntry = (withPockets) => (x, pos) => Math.min(nearestVertex(x.loops, pos),
    ...(withPockets ? pk(x).map((pl) => pocketEntry(pl, pos)) : [Infinity]));
  const partExit = (x, pos) => startNearest(x.loops[x.loops.length - 1], pos, !x.tabs)[0];
  const byTravel = (list, withPockets = false) => orderShortest(list, here(), partEntry(withPockets), partExit);
  // Shared cut lines: where a part's cut ends depends on which neighbours were
  // cut before it, so the next part is chosen from where the bit really is:
  // the nearest start of what's left to cut.
  const remainingStarts = (x, done, withPockets) => {
    const pts = [];
    if (withPockets && pk(x).length) for (const pl of pk(x)) pts.push(...startsOf(pl));
    for (const l of x.loops.slice(0, -1)) pts.push(...l);
    const outer = x.loops[x.loops.length - 1];
    const skip = x.shared ? x.shared.filter((sp) => done.has(sp.other)) : [];
    if (!skip.length) pts.push(...outer);
    else for (const sp of skip) pts.push(sp.pts[0], sp.pts[1]);   // the leftover runs start and end at the shared stretches' ends
    return pts;
  };
  // Parts whose holes, dados and cutouts must all be done before a piece of
  // outline: the order that travels least from pos, through each part's work,
  // to where the piece starts (toEnd(pos) = that last distance). Every order is
  // tried for up to 6 parts, nearest-next beyond that.
  const workEntry = (x, pos, withPockets) => {
    const d = [];
    if (withPockets) for (const pl of pk(x)) d.push(pocketEntry(pl, pos));
    for (const l of x.loops.slice(0, -1)) d.push(nearestVertex([l], pos));
    return d.length ? Math.min(...d) : 0;
  };
  const workExit = (x, pos, withPockets) => {
    let cur = pos;
    if (withPockets && pk(x).length) for (const pl of orderShortest(pk(x), cur, pocketEntry, pocketExit, 30)) cur = pocketExit(pl, cur);
    const holes = x.loops.slice(0, -1);
    if (holes.length) cur = nearestOnLoop(holes[holes.length - 1], cur).p;
    return cur;
  };
  const orderWork = (list, pos, withPockets, toEnd) => {
    if (list.length < 2) return list;
    const cost = (seq) => {
      let d = 0, c = pos;
      for (const x of seq) { d += workEntry(x, c, withPockets); c = workExit(x, c, withPockets); }
      return d + toEnd(c);
    };
    if (list.length > 6) return orderShortest(list, pos, (x, p) => workEntry(x, p, withPockets), (x, p) => workExit(x, p, withPockets), 30);
    let best = null, bestCost = Infinity;
    const perm = (rest, seq) => {
      if (!rest.length) { const c = cost(seq); if (c < bestCost - 1e-9) { bestCost = c; best = seq.slice(); } return; }
      rest.forEach((x, i) => perm([...rest.slice(0, i), ...rest.slice(i + 1)], [...seq, x]));
    };
    perm(list, []);
    return best;
  };
  // Shared cut lines, one pass: every part's outline is pieces still to cut;
  // the nearest piece is cut next, whichever part it belongs to, so the cut
  // flows from part to part along the lines. A part's dados and cutouts are
  // done before its first piece. Cutting a piece that runs along a shared line
  // marks it cut for the neighbour too.
  const newPass = () => {
    const st = new Map();   // pi -> { L, cum, P, cut: [[a, b]], started }
    for (const x of items) {
      const L = x.loops[x.loops.length - 1];
      const cum = cumOf(L);
      st.set(x.pi, { L, cum, P: cum[cum.length - 1], cut: [], started: false });
    }
    return st;
  };
  const runPieces = (list, zs, note, withPockets, st) => {
    const mark = (pi, iv) => { const S = st.get(pi); S.cut.push(iv); };
    const leftOf = (x) => {
      const S = st.get(x.pi);
      if (!S.cut.length) return [{ closed: true }];
      // merge cut intervals; what's left between them (wrapping round the start)
      const c = S.cut.slice().sort((a, b) => a[0] - b[0]);
      const m = [];
      for (const iv of c) { if (m.length && iv[0] <= m[m.length - 1][1] + 0.02) m[m.length - 1][1] = Math.max(m[m.length - 1][1], iv[1]); else m.push([...iv]); }
      const out = [];
      for (let k = 0; k < m.length; k++) {
        const a = m[k][1], b = k + 1 < m.length ? m[k + 1][0] : m[0][0] + S.P;
        if (b - a > 0.02) out.push({ a, b });
      }
      return out;
    };
    const ptAt = (S, s) => { const u = (((s % S.P) + S.P) % S.P) / S.P; return atU(S.L, S.cum, S.P, u); };
    const piecePts = (S, a, b) => {
      const out = [ptAt(S, a)];
      for (let lap = 0; lap < 2; lap++) for (let i = 0; i < S.L.length; i++) { const t = S.cum[i] + lap * S.P; if (t > a + 1e-9 && t < b - 1e-9) out.push(S.L[i]); }
      out.push(ptAt(S, b));
      return out;
    };
    const firstFwd = (zs.length - 1) % 2 === 0;
    const left = new Set(list.map((x) => x.pi));
    const startPart = (x) => {
      const S = st.get(x.pi);
      if (S.started) return;
      S.started = true;
      if (withPockets && pk(x).length) {
        for (const pl of orderShortest(pk(x), here(), pocketEntry, pocketExit, 30)) emitPocket(pl);
        pb.op = 'profile';
      }
      if (holesPerPart && !holesDone.has(x.pi)) { holesDone.add(x.pi); drillWith(dado, true, x.pi); pb.op = 'profile'; }
      pb.comment(note ? `${x.label} ${note}` : x.label);
      const holes = x.loops.slice(0, -1);
      while (holes.length) {
        let bi = 0, bd = Infinity;
        holes.forEach((l, i) => { const d = nearestVertex([l], here()); if (d < bd) { bd = d; bi = i; } });
        contour(pb, holes.splice(bi, 1)[0], zs, tool, null, lowTo(x.pi));
        curPart = zs[zs.length - 1] <= -T + 1e-6 ? null : x.pi;
      }
    };
    // after cutting [a, b] of x's outline: shared stretches inside it are cut for the neighbour too
    const markShared = (x, a, b) => {
      const S = st.get(x.pi);
      for (const sp of x.shared || []) {
        const iv = spansToIntervals(S.L, [sp.pts])[0];
        if (!iv) continue;
        const inside = (t) => (t >= a - 0.01 && t <= b + 0.01) || (t + S.P >= a - 0.01 && t + S.P <= b + 0.01);
        if (!inside(iv[0]) || !inside(iv[1])) continue;
        const o = items[sp.other], So = st.get(o.pi);
        const ivo = spansToIntervals(So.L, [[sp.pts[1], sp.pts[0]]])[0];
        if (ivo) mark(o.pi, ivo);
      }
    };
    // Long lines first (cfg.longFirst): a part whose end butts into a longer
    // line of a neighbour (a T) waits until that neighbour's outline is cut, so
    // the long line runs through in one pass and the short end finishes into it.
    const longer = new Map();   // pi -> neighbours whose edge along a shared line is longer
    if (cfg.longFirst) for (const x of list) {
      const ws = [];
      for (const sp of x.shared || []) {
        const o = items[sp.other];
        const Lo = o.loops[o.loops.length - 1];
        const mid = [(sp.pts[0][0] + sp.pts[1][0]) / 2, (sp.pts[0][1] + sp.pts[1][1]) / 2];
        let edge = 0;
        for (let i = 0; i < Lo.length; i++) {
          const a = Lo[i], b = Lo[(i + 1) % Lo.length], l = dist(a, b);
          if (l < 1e-6) continue;
          const t = ((mid[0] - a[0]) * (b[0] - a[0]) + (mid[1] - a[1]) * (b[1] - a[1])) / (l * l);
          const off = Math.abs((mid[0] - a[0]) * (b[1] - a[1]) - (mid[1] - a[1]) * (b[0] - a[0])) / l;
          if (t > 0 && t < 1 && off < 0.005) { edge = l; break; }
        }
        if (edge > dist(sp.pts[0], sp.pts[1]) + 0.25 && !ws.includes(o.pi)) ws.push(o.pi);
      }
      if (ws.length) longer.set(x.pi, ws);
    }
    const waits = (x) => (longer.get(x.pi) || []).some((o) => left.has(o) && !st.get(o).cut.length);
    while (left.size) {
      const h = here();
      let best = null, bestWait = null;
      for (const pi of left) {
        const x = items[pi];
        const w = waits(x);
        for (const pc of leftOf(x)) {
          const S = st.get(pi);
          const cands = pc.closed ? [nearestOnLoop(S.L, h).p] : [ptAt(S, firstFwd ? pc.a : pc.b)];
          for (const c of cands) {
            const d = dist(c, h);
            if (w) { if (!bestWait || d < bestWait.d) bestWait = { d, x, pc }; }
            else if (!best || d < best.d) best = { d, x, pc };
          }
        }
        if (!leftOf(x).length) { startPart(x); left.delete(pi); }
      }
      if (!best) best = bestWait;   // only parts that wait are left (a ring of them): nearest anyway
      if (!best) break;
      const { x, pc } = best;
      const S = st.get(x.pi);
      // perimeter last for the neighbour too: its holes, dados and cutouts
      // before this piece cuts the line it shares with it. This part's and
      // those neighbours' work is done in the order that travels least, ending
      // where the piece starts.
      {
        const a = pc.closed ? 0 : pc.a, b = pc.closed ? S.P : pc.b;
        const need = st.get(x.pi).started ? [] : [x];
        for (const sp of x.shared || []) {
          const o = items[sp.other];
          if (st.get(o.pi).started || need.includes(o)) continue;
          const iv = spansToIntervals(S.L, [sp.pts])[0];
          if (!iv) continue;
          const inside = (t) => (t >= a - 0.01 && t <= b + 0.01) || (t + S.P >= a - 0.01 && t + S.P <= b + 0.01);
          if (inside(iv[0]) && inside(iv[1])) need.push(o);
        }
        for (const o of orderWork(need, here(), withPockets, (pos) => (pc.closed ? nearestOnLoop(S.L, pos).d : dist(ptAt(S, firstFwd ? pc.a : pc.b), pos)))) startPart(o);
      }
      pb.op = 'profile';
      if (pc.closed) {
        contour(pb, S.L, zs, tool, x.tabs, lowTo(x.pi));
        S.cut.push([0, S.P]);
        markShared(x, 0, S.P);
      } else {
        const pts = piecePts(S, pc.a, pc.b);
        const len = pc.b - pc.a;
        const tabIv = !x.tabs ? [] : x.tabs.spans ? spansToIntervals(S.L, x.tabs.spans) : placeTabs(S.L, x.tabs, tool);
        const iv = tabIv.flatMap(([t0, t1]) => [[t0, t1], [t0 + S.P, t1 + S.P]]).filter(([t0, t1]) => t0 >= pc.a - 1e-6 && t1 <= pc.b + 1e-6).map(([t0, t1]) => [t0 - pc.a, t1 - pc.a]);
        zs.forEach((z, k) => {
          const fwd = (zs.length - 1 - k) % 2 === 0;
          const path = fwd ? pts : pts.slice().reverse();
          const ivd = fwd ? iv : iv.map(([t0, t1]) => [len - t1, len - t0]).reverse();
          pb.startAt(path[0][0], path[0][1], z, lowTo(x.pi)(path[0]));
          walkRun(pb, path, z, tool, x.tabs, ivd);
        });
        S.cut.push([pc.a, pc.b]);
        markShared(x, pc.a, pc.b);
      }
      curPart = leftOf(x).length ? x.pi : null;   // cut free once its whole outline is cut
      if (!leftOf(x).length) left.delete(x.pi);
    }
  };
  const runList = (list, zs, note, withPockets, done, st) => {
    if (st) { runPieces(list, zs, note, withPockets, st); return; }
    for (const x of byTravel(list, withPockets)) runPart(x, zs, note, withPockets, done);
  };
  // pass that frees the parts: small parts first (they lose hold-down soonest),
  // shortest travel within each group. Each group is its own trip across the
  // sheet, so keep the threshold to genuinely small parts (0 = one trip).
  const SMALL = cfg.smallPartArea ?? 50; // sq in
  const freeing = (zs, note, withPockets = false, list = items) => {
    // tabbed parts stay put, so only untabbed small parts need a trip of their own
    const early = (x) => x.area < SMALL && !x.tabs;
    const done = new Set();
    const st = cfg.commonLine && list.some((x) => x.shared?.length) ? newPass() : null;   // one record per pass, across both groups
    for (const bucket of [list.filter(early), list.filter((x) => !early(x))]) {
      runList(bucket, zs, note, withPockets, done, st);
    }
  };

  const roughZs = levels(roughTarget, tool.stepdown, tool.minStepdown);
  if (fin > 0) {
    pb.comment(`Profiles roughed to ${roughTarget.toFixed(3)}, ${fin.toFixed(3)} off the line${interleave ? ', each part\'s dados first' : ''}`);
    runList(items, roughZs, null, interleave, new Set(), cfg.commonLine && items.some((x) => x.shared?.length) ? newPass() : null);
    pb.comment(`Finish passes: full depth on the line (${fin.toFixed(3)} left on each edge)`);
    freeing([-full], 'finish', false, finItems);
  } else if (skin > 0) {
    pb.comment(`Profiles to ${roughTarget.toFixed(3)} (onion skin ${skin.toFixed(3)})${interleave ? ', each part\'s dados first' : ''}`);
    runList(items, roughZs, null, interleave, new Set(), cfg.commonLine && items.some((x) => x.shared?.length) ? newPass() : null);
    pb.comment('Onion skin passes');
    freeing([-full], 'skin');
  } else {
    pb.comment(`Profiles full depth${interleave ? ', each part\'s dados first' : ''}`);
    freeing(roughZs, null, interleave);
  }
  // Offcuts kept as remnants: cut free along their inside edges (the edges on
  // the stock's own edges are left as they are), last, full depth.
  if (cfg.remnants?.cutFree && sheet.offcuts?.length && sheet.w && sheet.h) {
    const fullZs = levels(full, tool.stepdown, tool.minStepdown);
    for (const oc of sheet.offcuts) {
      for (const line of offcutCutLines(oc, sheet.w, sheet.h, r)) {
        pb.comment(`Cut offcut free ${oc.w.toFixed(2)} x ${oc.h.toFixed(2)} (keep as a remnant)`);
        let pts = line.pts;
        if (dist(pts[pts.length - 1], here()) < dist(pts[0], here())) pts = pts.slice().reverse();
        fullZs.forEach((z, i) => {
          if (i === 0) pb.startAt(pts[0][0], pts[0][1], z);
          else if (line.closed) pb.plunge(z);
          else { pts = pts.slice().reverse(); pb.plunge(z); }   // open line: back and forth, staying down
          for (let k = 1; k < pts.length; k++) pb.feed(pts[k][0], pts[k][1], tool.feed);
          if (line.closed) pb.feed(pts[0][0], pts[0][1], tool.feed);
        });
        pb.retract();
      }
    }
  }
  if (pb.z < pb.safeZ) pb.retract();

  // stats
  let rapidLen = 0, cutLen = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, minZ = 0;
  let prev = null;
  for (const m of pb.moves) {
    if (m.x == null) continue;
    if (prev && m.g === 1) cutLen += Math.hypot(m.x - prev.x, m.y - prev.y, m.z - prev.z);
    if (prev && m.g === 0) rapidLen += Math.hypot(m.x - prev.x, m.y - prev.y);
    minX = Math.min(minX, m.x); minY = Math.min(minY, m.y); maxX = Math.max(maxX, m.x); maxY = Math.max(maxY, m.y);
    minZ = Math.min(minZ, m.z);
    prev = m;
  }
  const mt = machineTime(pb.moves, cfg);
  // the screw file: the same first bit, the holes, then park (no stop: the program ends)
  let screwMoves = null;
  if (sepScrews && screwTool) {
    const sb = new PathBuilder(cfg.safeZ);
    sb.hopZ = pb.hopZ;
    sb.toolchange(screwTool, `${screwTool.name || ''} ${screwTool.dia}in`);
    drillScrews(screwTool, sb, false);
    screwMoves = sb.moves;
  }
  // Compression bits: a routed cut whose first pass from the top is shallower
  // than the bit's min stepdown leaves the top to the upcut part (fuzz). Warned,
  // never changed, so the file can still be cut. Drilling isn't checked.
  {
    const shallow = (t, depth) => t?.minStepdown > 0 && depth < t.minStepdown - 1e-6;
    const fmt = (v) => v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
    const pk = [];
    for (const pl of plans) {
      const seen = new Set();
      for (const L of pl.levels) {
        if (seen.has(L.cls)) continue;
        seen.add(L.cls);
        const d = (L.zTop || 0) - L.z;
        if (Math.abs(L.zTop || 0) < 1e-6 && shallow(dado, d)) pk.push({ label: pl.label, d });
      }
    }
    if (pk.length) {
      const min = Math.min(...pk.map((q) => q.d));
      const names = [...new Set(pk.map((q) => q.label))];
      warnings.push(`Min stepdown: ${pk.length} dado / rabbet pass${pk.length === 1 ? '' : 'es'} start${pk.length === 1 ? 's' : ''} shallower than ${dado.name}'s ${fmt(dado.minStepdown)}" (shallowest ${fmt(min)}") on ${names.slice(0, 4).join(', ')}${names.length > 4 ? '…' : ''} — the top edge may fuzz`);
    }
    // min stepdown deeper than the stepdown: the first pass goes to the min stepdown
    for (const t of [...new Set([dado, tool])]) {
      if (t?.minStepdown > 0 && t.stepdown > 0 && t.minStepdown > t.stepdown + 1e-6)
        warnings.push(`Min stepdown: ${t.name}'s min stepdown (${fmt(t.minStepdown)}") is deeper than its stepdown (${fmt(t.stepdown)}") — first passes go ${fmt(t.minStepdown)}" deep`);
    }
    const firstProfile = roughZs.length ? -roughZs[0] : 0;
    if (items.length && shallow(tool, firstProfile)) warnings.push(`Min stepdown: the profiles' first pass is ${fmt(firstProfile)}" deep, shallower than ${tool.name}'s ${fmt(tool.minStepdown)}" — the top edge may fuzz (raise the bit's stepdown so the passes come out deeper)`);
  }
  return { joins: joinCount, moves: pb.moves, screwMoves, warnings, tabs: tabMarks, tabPaths, stats: { sharedLength: sharedTotal, cutLength: cutLen, rapidLength: rapidLen, estMinutes: mt.total / 60, time: mt, minX, minY, maxX, maxY, minZ } };
}
