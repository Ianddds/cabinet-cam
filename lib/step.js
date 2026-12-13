// STEP (ISO 10303-21) import: every solid body in the file, read into the same
// "raw part" shape lib/extract.fs returns from Onshape, so normalizeAll turns
// them into flat CNC parts exactly as it does parts fetched over the API.
//
// For each body: the largest planar face sets the part's thickness direction
// (z = its outward normal, material at z < 0); x runs along that face's longest
// straight edge. Every planar face parallel to it comes back with its edges
// sampled into polylines (outline, through holes, pocket floors, blind holes),
// and the side walls of dados / rabbets / grooves come back as "cuts", paired
// into one cut per dado from the geometry (Onshape's own tags don't survive a
// STEP export).
//
// Bodies that aren't flat stock (hinges, screws, anything shaped) are skipped
// and listed. All lengths are returned in meters, like extract.fs.

import { chainLoops, signedArea } from '../public/lib/geometry.js';

// ---------- the file: entities, lazily parsed ----------

function splitData(text) {
  const start = text.search(/\bDATA\s*;/);
  if (start < 0) throw new Error('Not a STEP file (no DATA section)');
  const ents = new Map();
  let i = text.indexOf(';', start) + 1;
  const n = text.length;
  let stmt = '';
  let segStart = i;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 39) {                                   // ' string ('' is an escaped quote)
      i++;
      while (i < n) {
        if (text.charCodeAt(i) === 39) { if (text.charCodeAt(i + 1) === 39) { i += 2; continue; } break; }
        i++;
      }
      i++;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {   // /* comment */
      stmt += text.slice(segStart, i);
      const e = text.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      segStart = i;
      continue;
    }
    if (c === 59) {                                   // ;
      stmt += text.slice(segStart, i);
      const s = stmt.trim();
      stmt = '';
      segStart = i + 1;
      if (/^ENDSEC$/i.test(s)) break;
      const m = /^#(\d+)\s*=\s*([\s\S]*)$/.exec(s);
      if (m) ents.set(+m[1], m[2]);
    }
    i++;
  }
  return ents;
}

// Parameters: #12 -> { ref: 12 }, 'text' -> string, numbers, .ENUM. -> { e: 'ENUM' },
// $ / * -> null, ( ... ) -> array, TYPED(x) -> { t: 'TYPED', a: [...] }.
function parseArgs(s, pos = 0) {
  const out = [];
  let i = pos;
  const n = s.length;
  const ws = () => { while (i < n && /\s/.test(s[i])) i++; };
  const value = () => {
    ws();
    const c = s[i];
    if (c === '(') { i++; const r = list(); return r; }
    if (c === "'") {
      let j = i + 1, str = '';
      while (j < n) {
        if (s[j] === "'") { if (s[j + 1] === "'") { str += "'"; j += 2; continue; } break; }
        str += s[j++];
      }
      i = j + 1;
      return decodeStepString(str);
    }
    if (c === '#') { let j = i + 1; while (j < n && /\d/.test(s[j])) j++; const v = { ref: +s.slice(i + 1, j) }; i = j; return v; }
    if (c === '$' || c === '*') { i++; return null; }
    if (c === '.') { const j = s.indexOf('.', i + 1); const v = { e: s.slice(i + 1, j) }; i = j + 1; return v; }
    if (c === '"') { const j = s.indexOf('"', i + 1); const v = s.slice(i + 1, j); i = j + 1; return v; }
    if (/[A-Za-z_]/.test(c)) {
      let j = i; while (j < n && /[\w]/.test(s[j])) j++;
      const t = s.slice(i, j).toUpperCase(); i = j; ws();
      if (s[i] === '(') { i++; return { t, a: list() }; }
      return { t, a: [] };
    }
    let j = i; while (j < n && /[-+0-9.eE]/.test(s[j])) j++;
    const v = parseFloat(s.slice(i, j)); i = j; return v;
  };
  const list = () => {
    const arr = [];
    ws();
    if (s[i] === ')') { i++; return arr; }
    for (;;) {
      arr.push(value());
      ws();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === ')') { i++; return arr; }
      if (/[A-Za-z_]/.test(s[i] || '')) continue;   // complex entity: TYPE() TYPE() ... (no commas)
      throw new Error(`STEP: unexpected "${s.slice(i, i + 20)}"`);
    }
  };
  // a single value list at pos
  ws();
  if (s[i] === '(') { i++; return list(); }
  return out;
}

function decodeStepString(str) {
  // \X2\00E9\X0\ (UTF-16 hex) and \X\E9 (ISO 8859-1) escapes
  return str
    .replace(/\\X2\\([0-9A-Fa-f]+)\\X0\\/g, (_, h) => h.match(/.{4}/g).map((c) => String.fromCharCode(parseInt(c, 16))).join(''))
    .replace(/\\X\\([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\\\/g, '\\');
}

class StepFile {
  constructor(text) {
    this.raw = splitData(text);
    this.cache = new Map();
    const fn = /FILE_NAME\s*\(\s*'((?:[^']|'')*)'/.exec(text.slice(0, 5000));
    this.fileName = fn ? decodeStepString(fn[1].replace(/''/g, "'")) : '';
    const os = /FILE_NAME\s*\([\s\S]*?\)\s*;/.exec(text.slice(0, 5000));
    this.system = os ? (os[0].match(/'[^']*'/g) || []).slice(-2, -1)[0]?.replace(/'/g, '') || '' : '';
  }
  // { type, a } for a simple entity; { type: 'COMPLEX', parts: { TYPE: args } } for (A() B() ...)
  get(id) {
    if (id && typeof id === 'object') id = id.ref;
    let e = this.cache.get(id);
    if (e) return e;
    const s = this.raw.get(id);
    if (s == null) return null;
    const t = s.trimStart();
    if (t[0] === '(') {
      const parts = {};
      const inner = parseArgs(t);   // list of typed values
      for (const v of inner) if (v && v.t) parts[v.t] = v.a;
      e = { type: 'COMPLEX', parts };
    } else {
      const m = /^([A-Za-z_][\w]*)\s*\(/.exec(t);
      e = { type: m[1].toUpperCase(), a: parseArgs(t, m[0].length - 1) };
    }
    this.cache.set(id, e);
    return e;
  }
  *ofType(type) {
    for (const [id, s] of this.raw) {
      if (s.startsWith(type) && /^[A-Z_0-9]+/.exec(s)[0] === type) yield id;
    }
  }
}

// ---------- vectors ----------
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// ---------- geometry ----------

function lengthScale(f) {
  // meters per file unit, from the first LENGTH_UNIT found
  for (const [id, s] of f.raw) {
    if (!/LENGTH_UNIT/.test(s) || s.trimStart()[0] !== '(') continue;
    const e = f.get(id);
    const p = e.parts || {};
    if (p.SI_UNIT) {
      const pre = p.SI_UNIT[0]?.e;
      return { MILLI: 1e-3, CENTI: 1e-2, DECI: 0.1, KILO: 1e3, MICRO: 1e-6 }[pre] ?? 1;
    }
    if (p.CONVERSION_BASED_UNIT) {
      const name = String(p.CONVERSION_BASED_UNIT[0] || '').toUpperCase();
      if (/INCH/.test(name)) return 0.0254;
      if (/FOOT|FEET/.test(name)) return 0.3048;
      if (/MILLI/.test(name)) return 1e-3;
      const mwu = f.get(p.CONVERSION_BASED_UNIT[1]);
      if (mwu && typeof mwu.a?.[0]?.a?.[0] === 'number') return mwu.a[0].a[0] * 1e-3;   // e.g. 25.4 mm
    }
  }
  return 1e-3;
}

function makeGeom(f, scale) {
  const pt = (r) => f.get(r).a[1].map((v) => v * scale);
  const dir = (r) => unit(f.get(r).a[1]);
  const axis2 = (r) => {
    const a = f.get(r).a;
    const o = pt(a[1]);
    const z = a[2] ? dir(a[2]) : [0, 0, 1];
    let x = a[3] ? dir(a[3]) : (Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
    x = unit(sub(x, mul(z, dot(x, z))));
    return { o, z, x, y: cross(z, x) };
  };
  return { pt, dir, axis2 };
}

// B-spline (optionally rational) evaluated by de Boor
function bspline(deg, ctrl, knots, weights) {
  const n = ctrl.length;
  return (u) => {
    let k = deg;
    while (k < n - 1 && u >= knots[k + 1]) k++;
    const d = [], w = [];
    for (let j = 0; j <= deg; j++) {
      const i = k - deg + j;
      const wi = weights ? weights[i] : 1;
      d.push(mul(ctrl[i], wi)); w.push(wi);
    }
    for (let r = 1; r <= deg; r++) {
      for (let j = deg; j >= r; j--) {
        const i = k - deg + j;
        const den = knots[i + deg - r + 1] - knots[i];
        const al = den ? (u - knots[i]) / den : 0;
        d[j] = add(mul(d[j - 1], 1 - al), mul(d[j], al));
        w[j] = w[j - 1] * (1 - al) + w[j] * al;
      }
    }
    return mul(d[deg], 1 / (w[deg] || 1));
  };
}
const expandKnots = (mults, knots) => mults.flatMap((m, i) => Array(m).fill(knots[i]));

// Points along an edge from its start vertex to its end vertex (3D, meters).
// Curves other than lines get 16 segments, as extract.fs samples them.
function edgePoints(f, g, edgeId, warn) {
  const ec = f.get(edgeId);
  const [, v1, v2, curveRef, sameSense] = ec.a;
  const p1 = g.pt(f.get(v1).a[1]), p2 = g.pt(f.get(v2).a[1]);
  const curve = f.get(curveRef);
  const fwd = sameSense?.e !== 'F';
  const N = 16;
  const type = curve.type === 'COMPLEX' ? (curve.parts.B_SPLINE_CURVE ? 'BSPLINE_COMPLEX' : 'COMPLEX') : curve.type;
  if (type === 'LINE') return [p1, p2];
  if (type === 'CIRCLE' || type === 'ELLIPSE') {
    const ax = g.axis2(curve.a[1]);
    const r1 = curve.a[2] * g.scale, r2 = type === 'ELLIPSE' ? curve.a[3] * g.scale : r1;
    const ang = (p) => { const d = sub(p, ax.o); return Math.atan2(dot(d, ax.y) / r2, dot(d, ax.x) / r1); };
    let a1 = ang(p1), a2 = ang(p2);
    let sweep = a2 - a1;
    if (fwd) { while (sweep <= 1e-9) sweep += 2 * Math.PI; } else { while (sweep >= -1e-9) sweep -= 2 * Math.PI; }
    const pts = [];
    for (let i = 0; i <= N; i++) {
      const t = a1 + (sweep * i) / N;
      pts.push(add(ax.o, add(mul(ax.x, r1 * Math.cos(t)), mul(ax.y, r2 * Math.sin(t)))));
    }
    pts[0] = p1; pts[N] = p2;
    return pts;
  }
  let ev = null;
  if (type === 'B_SPLINE_CURVE_WITH_KNOTS') {
    const a = curve.a;
    ev = { deg: a[1], ctrl: a[2].map((r) => g.pt(r)), knots: expandKnots(a[6], a[7]) };
  } else if (type === 'BSPLINE_COMPLEX') {
    const b = curve.parts.B_SPLINE_CURVE, k = curve.parts.B_SPLINE_CURVE_WITH_KNOTS;
    const w = curve.parts.RATIONAL_B_SPLINE_CURVE;
    if (b && k) ev = { deg: b[0], ctrl: b[1].map((r) => g.pt(r)), knots: expandKnots(k[0], k[1]), weights: w ? w[0] : null };
  }
  if (ev) {
    const fn = bspline(ev.deg, ev.ctrl, ev.knots, ev.weights);
    const u0 = ev.knots[ev.deg], u1 = ev.knots[ev.knots.length - ev.deg - 1];
    const pts = [];
    for (let i = 0; i <= N; i++) pts.push(fn(u0 + ((u1 - u0) * i) / N));
    // the edge may run either way along the curve, and may use only part of it
    if (len(sub(pts[0], p1)) > len(sub(pts[0], p2))) pts.reverse();
    pts[0] = p1; pts[N] = p2;
    return pts;
  }
  warn(`an edge on a ${type} curve was read as a straight line`);
  return [p1, p2];
}

// ---------- bodies ----------

const TIE_DIRECTION = unit([0.31, 0.57, 0.76]);

function readBody(f, g, brepId, name, warnings) {
  const brep = f.get(brepId);
  const shellRefs = brep.type === 'BREP_WITH_VOIDS' ? [brep.a[1], ...(brep.a[2] || [])] : [brep.a[1]];
  const faceIds = shellRefs.flatMap((s) => f.get(s).a[1].map((r) => r.ref));
  const note = new Set();
  const warn = (m) => note.add(m);

  const faces = [];
  for (const fid of faceIds) {
    const face = f.get(fid);
    if (face.type !== 'ADVANCED_FACE' && face.type !== 'FACE_SURFACE') continue;
    const [, boundRefs, surfRef, sense] = face.a;
    const surf = f.get(surfRef);
    const stype = surf.type === 'COMPLEX' ? 'COMPLEX' : surf.type;
    const bounds = boundRefs.map((br) => {
      const b = f.get(br);
      const loop = f.get(b.a[1]);
      const outer = b.type === 'FACE_OUTER_BOUND';
      if (loop.type === 'VERTEX_LOOP') return { outer, edges: [], pts: [g.pt(f.get(loop.a[1]).a[1])] };
      // edges in loop order, each walked in its loop direction
      const edges = loop.a[1].map((oe) => {
        const o = f.get(oe);
        const pts = edgePoints(f, g, o.a[3], warn);
        const ec = f.get(o.a[3]);
        return { id: o.a[3].ref, line: f.get(ec.a[3]).type === 'LINE', pts: o.a[4]?.e === 'F' ? pts.slice().reverse() : pts };
      });
      return { outer, edges };
    });
    const rec = { id: fid, stype, sense: sense?.e !== 'F', bounds };
    if (stype === 'PLANE') {
      const ax = g.axis2(surf.a[1]);
      rec.plane = { o: ax.o, n: rec.sense ? ax.z : mul(ax.z, -1) };
    } else if (stype === 'CYLINDRICAL_SURFACE') {
      const ax = g.axis2(surf.a[1]);
      rec.cyl = { o: ax.o, axis: ax.z, r: surf.a[2] * g.scale };
    }
    faces.push(rec);
  }
  const planes = faces.filter((x) => x.plane);
  if (!planes.length) return { skip: 'no flat faces' };

  // area of a planar face from its loops (outer minus holes), in its own plane
  const faceArea = (fc) => {
    const n = fc.plane.n;
    const u = unit(Math.abs(n[0]) < 0.9 ? cross(n, [1, 0, 0]) : cross(n, [0, 1, 0])), v = cross(n, u);
    let A = 0;
    for (const b of fc.bounds) {
      const poly = b.edges.flatMap((e) => e.pts.slice(0, -1)).map((p) => [dot(p, u), dot(p, v)]);
      let s = 0;
      for (let i = 0; i < poly.length; i++) { const p = poly[i], q = poly[(i + 1) % poly.length]; s += p[0] * q[1] - q[0] * p[1]; }
      A += Math.abs(s / 2) * (b.outer ? 1 : -1);
    }
    if (!fc.bounds.some((b) => b.outer) && fc.bounds.length > 1) {
      // no outer bound marked: the largest loop is the outer one
      const areas = fc.bounds.map((b) => {
        const poly = b.edges.flatMap((e) => e.pts.slice(0, -1)).map((p) => [dot(p, u), dot(p, v)]);
        let s = 0;
        for (let i = 0; i < poly.length; i++) { const p = poly[i], q = poly[(i + 1) % poly.length]; s += p[0] * q[1] - q[0] * p[1]; }
        return Math.abs(s / 2);
      }).sort((a, b) => b - a);
      A = areas[0] - areas.slice(1).reduce((a, b) => a + b, 0);
    }
    return Math.abs(A);
  };
  for (const p of planes) p.area = faceArea(p);

  // main face: largest; ties by which way it faces in the model (as extract.fs)
  let main = null;
  for (const p of planes) {
    const score = dot(p.plane.n, TIE_DIRECTION);
    if (!main || p.area > main.area * (1 + 1e-5) || (p.area >= main.area * (1 - 1e-5) && score > dot(main.plane.n, TIE_DIRECTION))) main = p;
  }
  const z = main.plane.n;
  // x along the main face's longest straight edge (so a part turned in the model
  // still gets its tight rectangle)
  let xdir = null, best = 0;
  for (const b of main.bounds) for (const e of b.edges) {
    if (!e.line) continue;
    const d = sub(e.pts[e.pts.length - 1], e.pts[0]);
    const l = len(d);
    if (l > best + 1e-9) { best = l; xdir = d; }
  }
  if (!xdir) xdir = Math.abs(z[0]) < 0.9 ? cross(z, [1, 0, 0]) : cross(z, [0, 1, 0]);
  const x = unit(sub(xdir, mul(z, dot(xdir, z))));
  const y = cross(z, x);
  const o = main.plane.o;
  const loc = (p) => { const d = sub(p, o); return [dot(d, x), dot(d, y), dot(d, z)]; };

  // tight box from every sampled point
  const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const fc of faces) for (const b of fc.bounds) for (const e of b.edges || []) for (const p of e.pts) {
    const q = loc(p);
    for (let k = 0; k < 3; k++) { if (q[k] < box[k]) box[k] = q[k]; if (q[k] > box[k + 3]) box[k + 3] = q[k]; }
  }
  const T = box[5] - box[2];
  const tol = 2e-5;

  // is it flat stock? planes square to the main face, cylinders along it
  // (holes, round corners); anything else is shaped
  let shaped = 0;
  for (const fc of faces) {
    if (fc.plane) {
      const d = Math.abs(dot(fc.plane.n, z));
      if (d > 1 - 1e-6 || d < 1e-6) continue;
      shaped++;
    } else if (fc.cyl) {
      if (Math.abs(Math.abs(dot(fc.cyl.axis, z)) - 1) < 1e-6) continue;
      shaped++;
    } else shaped++;
  }
  const hasBottom = planes.some((p) => dot(p.plane.n, z) < -1 + 1e-6 && Math.abs(loc(p.plane.o)[2] - box[2]) < tol);
  if (!hasBottom) return { skip: 'no flat face opposite its largest face' };
  const freeform = faces.filter((fc) => !fc.plane && !fc.cyl).length;   // b-spline, torus, cone... (hardware, mouldings)
  if (shaped > Math.max(2, faces.length * (freeform ? 0.25 : 0.5))) return { skip: `${shaped} of ${faces.length} faces aren't square to the part` };
  // left unticked: a shaped part, or one thicker than sheet stock
  let leaveOut = false;
  if (shaped) { warnings.push(`${shaped} face(s) not square to the part (a bevel or shaped edge) — they aren't cut; left unticked`); leaveOut = true; }
  if (T * 39.37 > 2.5) { warnings.push(`${(T * 39.37).toFixed(3)}" thick — thicker than sheet stock; left unticked`); leaveOut = true; }

  // planar faces parallel to the main face: their edges, sampled, in local xy
  const rawFaces = [];
  const walls = [];
  for (const p of planes) {
    const d = dot(p.plane.n, z);
    if (Math.abs(Math.abs(d) - 1) < 1e-6) {
      rawFaces.push({
        z: loc(p.plane.o)[2],
        dir: d > 0 ? 1 : -1,
        area: p.area,
        edges: p.bounds.flatMap((b) => b.edges.map((e) => e.pts.map((q) => { const l = loc(q); return [l[0], l[1]]; }))),
      });
    } else if (Math.abs(d) < 1e-6) {
      // a side wall; a dado / rabbet / groove wall if it starts at a face and
      // stops short of the other
      let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
      for (const b of p.bounds) for (const e of b.edges) for (const q of e.pts) {
        const l = loc(q);
        for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], l[k]); hi[k] = Math.max(hi[k], l[k]); }
      }
      const top = Math.abs(hi[2] - box[5]) < tol, bot = Math.abs(lo[2] - box[2]) < tol;
      if (top === bot) continue;        // through (or floating): not a pocket wall
      const n2 = [dot(p.plane.n, x), dot(p.plane.n, y)];
      const facesX = Math.abs(n2[0]) > 0.7;
      const xm = (lo[0] + hi[0]) / 2, ym = (lo[1] + hi[1]) / 2;
      walls.push({
        n2, facesX, top,
        at: facesX ? xm : ym,
        seg: facesX ? [[xm, lo[1]], [xm, hi[1]]] : [[lo[0], ym], [hi[0], ym]],
        z0: lo[2], z1: hi[2],
        square: Math.abs(n2[0]) > 1 - 1e-6 || Math.abs(n2[1]) > 1 - 1e-6,
      });
    }
  }

  // one cut per dado: the pieces of a wall in one plane belong together, and a
  // wall facing another across a floor at the same depth (a dado or groove's
  // two sides) is the same cut; a wall with none is a rabbet
  // which pocket floor each wall stands on (two pockets in line are two cuts;
  // pieces of one wall split by a crossing groove share the floor)
  const floors = rawFaces.map((fc, i) => ({ i, fc })).filter(({ fc }) => Math.abs(fc.z - box[2]) > tol && Math.abs(fc.z - box[5]) > tol);
  const dSeg = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-18;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2));
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
  };
  const floorOf = (w) => {
    const zf = w.top ? w.z0 : w.z1;
    const mid = [(w.seg[0][0] + w.seg[1][0]) / 2, (w.seg[0][1] + w.seg[1][1]) / 2];
    for (const { i, fc } of floors) {
      if (Math.abs(fc.z - zf) > tol) continue;
      for (const e of fc.edges) for (let k = 0; k + 1 < e.length; k++) if (dSeg(mid, e[k], e[k + 1]) < 1e-5) return i;
    }
    return -1;
  };
  const planesOf = new Map();
  for (const w of walls) {
    if (!w.square) continue;
    const fl = floorOf(w);
    const key = [fl, w.facesX ? 'x' : 'y', Math.sign(w.facesX ? w.n2[0] : w.n2[1]), w.at.toFixed(5), w.top ? (w.z0).toFixed(5) : (w.z1).toFixed(5), w.top ? 'T' : 'B'].join('|');
    if (!planesOf.has(key)) planesOf.set(key, { key, floor: fl, facesX: w.facesX, sgn: Math.sign(w.facesX ? w.n2[0] : w.n2[1]), at: w.at, depthZ: w.top ? w.z0 : w.z1, top: w.top, walls: [] });
    planesOf.get(key).walls.push(w);
  }
  const groups = [...planesOf.values()];
  const range = (gp) => { const a = gp.facesX ? 1 : 0; let l = Infinity, h = -Infinity; for (const w of gp.walls) for (const s of w.seg) { l = Math.min(l, s[a]); h = Math.max(h, s[a]); } return [l, h]; };
  const partner = new Map();
  for (const A of groups) {
    // A's normal points into the pocket: its partner lies that way, facing back
    let bestB = null, bestD = Infinity;
    const [al, ah] = range(A);
    for (const B of groups) {
      if (B === A || B.floor !== A.floor || B.facesX !== A.facesX || B.sgn !== -A.sgn || B.top !== A.top || Math.abs(B.depthZ - A.depthZ) > 1e-5) continue;
      const dist = (B.at - A.at) * A.sgn;
      if (dist <= 1e-5) continue;
      const [bl, bh] = range(B);
      if (Math.min(ah, bh) - Math.max(al, bl) < 1e-4) continue;
      if (dist < bestD) { bestD = dist; bestB = B; }
    }
    if (bestB) partner.set(A, bestB);
  }
  const mutual = (A) => { const B = partner.get(A); return B && partner.get(B) === A; };
  // a wall with no partner that closes the end of a dado (its ends on the
  // dado's two walls) is a stopped dado's stop, not a rabbet: no leg of its own
  const stops = new Set();
  for (const U of groups) {
    if (mutual(U)) continue;
    const [ul, uh] = range(U);
    for (const A of groups) {
      if (A.facesX === U.facesX || A.floor !== U.floor || !mutual(A)) continue;
      const B = partner.get(A);
      const lo = Math.min(A.at, B.at), hi = Math.max(A.at, B.at);
      if (Math.abs(ul - lo) < 1e-5 && Math.abs(uh - hi) < 1e-5 && Math.abs(A.depthZ - U.depthZ) < 1e-5) { stops.add(U); break; }
    }
  }
  const cutOf = new Map();
  let nextCut = 1;
  for (const A of groups) {
    if (cutOf.has(A) || stops.has(A)) continue;
    const B = partner.get(A);
    const mutual = B && partner.get(B) === A;
    const id = `s${nextCut++}`;
    cutOf.set(A, { id, kind: mutual ? 'dado' : 'rabbet' });
    if (mutual) cutOf.set(B, { id, kind: 'dado' });
  }
  const cuts = [];
  for (const gp of groups) {
    const c = cutOf.get(gp);
    if (!c) continue;
    for (const w of gp.walls) cuts.push({ cut: c.id, kind: c.kind, seg: w.seg, z0: w.z0, z1: w.z1 });
  }

  return {
    raw: {
      name,
      material: '',
      box,
      faces: rawFaces,
      cuts,
      place: { o, x, z },
    },
    notes: [...note],
    leaveOut,
  };
}

// The products (and how many of each) the file's assembly structure holds,
// and which product each solid body belongs to.
function bodiesWithCounts(f) {
  const bodies = [];
  for (const t of ['MANIFOLD_SOLID_BREP', 'BREP_WITH_VOIDS']) for (const id of f.ofType(t)) bodies.push(id);
  // representation -> bodies
  const repItems = new Map();
  for (const [id, s] of f.raw) {
    if (!/^(ADVANCED_BREP_SHAPE_REPRESENTATION|SHAPE_REPRESENTATION|MANIFOLD_SURFACE_SHAPE_REPRESENTATION)\s*\(/.test(s)) continue;
    const e = f.get(id);
    repItems.set(id, (e.a[1] || []).filter((r) => r && r.ref).map((r) => r.ref));
  }
  // shape rep relationships join reps that describe the same product
  const links = new Map();
  const link = (a, b) => { (links.get(a) || links.set(a, []).get(a)).push(b); (links.get(b) || links.set(b, []).get(b)).push(a); };
  for (const [id, s] of f.raw) {
    if (/^SHAPE_REPRESENTATION_RELATIONSHIP\s*\(/.test(s)) { const e = f.get(id); link(e.a[2].ref, e.a[3].ref); }
  }
  // product definition -> its reps
  const pdOfRep = new Map();
  for (const id of f.ofType('SHAPE_DEFINITION_REPRESENTATION')) {
    const e = f.get(id);
    const pds = f.get(e.a[0]);
    if (!pds || !pds.a[2]?.ref) continue;
    const pd = pds.a[2].ref;
    const sr = e.a[1].ref;
    const seen = new Set([sr]);
    const stack = [sr];
    while (stack.length) { const r = stack.pop(); pdOfRep.set(r, pd); for (const n of links.get(r) || []) if (!seen.has(n)) { seen.add(n); stack.push(n); } }
  }
  // instances of each product definition through the assembly tree
  const parents = new Map();
  for (const id of f.ofType('NEXT_ASSEMBLY_USAGE_OCCURRENCE')) {
    const e = f.get(id);
    const parent = e.a[3].ref, child = e.a[4].ref;
    (parents.get(child) || parents.set(child, []).get(child)).push(parent);
  }
  const memo = new Map();
  const count = (pd, depth = 0) => {
    if (memo.has(pd)) return memo.get(pd);
    const ps = parents.get(pd);
    const c = !ps || depth > 50 ? 1 : ps.reduce((a, p) => a + count(p, depth + 1), 0);
    memo.set(pd, c);
    return c;
  };
  const productName = (pd) => {
    const e = f.get(pd);
    const form = e && f.get(e.a[2]);
    const prod = form && f.get(form.a[2]);
    return prod ? String(prod.a[1] || prod.a[0] || '') : '';
  };
  const out = [];
  for (const b of bodies) {
    let rep = null;
    for (const [r, items] of repItems) if (items.includes(b)) { rep = r; break; }
    const pd = rep != null ? pdOfRep.get(rep) : null;
    out.push({ id: b, qty: pd != null ? count(pd) : 1, product: pd != null ? productName(pd) : '' });
  }
  return out;
}

// Cabinet build names its parts "<cabinet>-<ROLE>[-n]" (B62.25-DRAWER_SIDE-1L)
export function nameParts(name) {
  const m = /^([A-Za-z][\w.]*?)-([A-Z][A-Z0-9_]*[A-Z0-9])(?:-[\w.]+)?$/.exec(String(name || '').trim());
  return m ? { cabinet: m[1], role: m[2] } : { cabinet: '', role: '' };
}

// STEP text -> { raw: [raw part...], skipped: [{name, why}], notices, fileName }
export function readStep(text) {
  const f = new StepFile(text);
  const scale = lengthScale(f);
  const g = { ...makeGeom(f, scale), scale };
  const raw = [];
  const skipped = [];
  const notices = new Set();
  let n = 0;
  for (const b of bodiesWithCounts(f)) {
    const brep = f.get(b.id);
    const name = String(brep.a[0] || '') || b.product || `Body ${b.id}`;
    const warnings = [];
    let r;
    try {
      r = readBody(f, g, b.id, name, warnings);
    } catch (e) {
      skipped.push({ name, why: `could not be read (${e.message})` });
      continue;
    }
    if (r.skip) { skipped.push({ name, why: r.skip }); continue; }
    for (const m of r.notes) notices.add(m);
    const np = nameParts(name);
    const rectangle = isRectangle(r.raw);
    const attrs = { cabinetPart: true, label: name, cabinetCode: np.cabinet, role: np.role, custom: !rectangle, stepWarnings: warnings, ...(r.leaveOut ? { include: false } : {}) };
    for (let k = 0; k < b.qty; k++) {
      raw.push({ ...r.raw, id: `step${++n}`, attributes: [attrs] });
    }
  }
  return { raw, skipped, notices: [...notices], fileName: f.fileName, units: scale };
}

// the profile (the outline of the face at either side) is a plain rectangle
function isRectangle(r) {
  const tol = 2e-5;
  for (const fc of r.faces) {
    if (!(Math.abs(fc.z - r.box[5]) < tol || Math.abs(fc.z - r.box[2]) < tol)) continue;
    const loops = chainLoops(fc.edges, 1e-7);
    if (!loops.length) continue;
    const outer = loops.reduce((a, l) => (Math.abs(signedArea(l)) > Math.abs(signedArea(a)) ? l : a));
    const onBox = outer.every(([px, py]) => Math.abs(px - r.box[0]) < tol || Math.abs(px - r.box[3]) < tol || Math.abs(py - r.box[1]) < tol || Math.abs(py - r.box[4]) < tol);
    const full = Math.abs(Math.abs(signedArea(outer)) - (r.box[3] - r.box[0]) * (r.box[4] - r.box[1])) < 1e-8;
    if (onBox && full) return true;
  }
  return false;
}
