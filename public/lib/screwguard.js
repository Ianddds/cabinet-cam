// Screw guard: the last check before any file is written. A hold-down screw is
// driven through the waste into the spoilboard; a bit that touches its head
// wrecks the bit, the screw and maybe the part. So this doesn't trust the app's
// state: it reads back the files that are about to be written - the sheet's
// file and its screw-hole file - the way the controller will, and checks every
// move that goes below the top of the sheet against every screw.
//
// The screws checked are all of them: the sheet's screws as the app has them
// now AND every screw hole the written files drill (a screw file from an older
// layout, or a sheet file that drills its own holes). A screw it finds is hit
// when any cutting move, rapid or plunge below the sheet top comes within the
// screw's clearance (head radius + clearance) plus the radius of the bit making
// the move. Also refused: a screw on a part, or off the stock.
import { parseProgram } from './gcodesim.js';
import { placedGeometry } from './nest.js';

const EPS = 1e-3;
export const screwClear = (S = {}) => (S.head || 0.375) / 2 + (S.clear ?? 0.125);
// How far beside a screw spot a cut can reach: the widest bit that cuts round or
// out of parts, plus overcut and a little to spare. The nest keeps screw spots
// at least this far from parts (more than the part spacing when that's set
// below the bit's width). s: settings, t: resolved tools.
export const screwGap = (s, t) => Math.max(t.tool?.dia || 0, t.dadoTool?.dia || 0) + (s.overcut || 0) + 0.005;

export function distToSeg(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L2 = dx * dx + dy * dy;
  const t = L2 > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function pointInPolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

// The bits a sheet's toolpaths load, in order (the first one too).
export function toolDias(moves, cfg) {
  const out = moves.filter((m) => m.toolchange).map((m) => m.tool?.dia || 0);
  if (!out.length) out.push(cfg?.tool?.dia || 0);
  return out;
}

// Segments below the sheet top from the app's own toolpath moves (screw-hole
// drilling left out): [ax, ay, bx, by, r]. Rapids count too - a hop that stays
// down in a pocket is still in the sheet - and before any bit change, the first
// bit's radius.
export function moveSegs(moves, cfg) {
  const segs = [];
  // the screw holes themselves: drilling straight down and back up at them
  const holes = moves.filter((m) => m.op === 'screw' && m.x != null).map((m) => [m.x, m.y]);
  const atHole = (x, y) => holes.some((h) => Math.abs(h[0] - x) < 1e-4 && Math.abs(h[1] - y) < 1e-4);
  let r = (toolDias(moves, cfg)[0] || 0) / 2, px = null, py = null, pz = 1;
  for (const m of moves) {
    if (m.toolchange) { r = (m.tool?.dia || 0) / 2; continue; }
    if (m.x == null && m.z == null) continue;
    const x = m.x ?? px, y = m.y ?? py, z = m.z ?? pz;
    const drillingHole = m.op === 'screw' || (px != null && Math.abs(x - px) < 1e-4 && Math.abs(y - py) < 1e-4 && atHole(x, y));
    if (px != null && x != null && !drillingHole && (z < -1e-4 || pz < -1e-4)) segs.push([px, py, x, y, r]);
    px = x; py = y; pz = z;
  }
  return segs;
}

// A written file read back: its moves below the sheet top as segments, and the
// screw holes it drills. kind 'screws' = a screw-hole file (every plunge is a
// screw hole); 'sheet' = a sheet file, whose screw holes - when it drills them
// (drills) - all come before its first operator stop. dias: the bits in load order.
export function fileSegs(text, { kind = 'sheet', format = 'gcode', cfg, dias, drills = false }) {
  const prog = parseProgram(text, format);
  const zTop = cfg?.zZero === 'table' ? cfg.thickness || 0 : 0;
  // a sheet that drills its own screw holes drills them first, then stops for
  // the screws to be driven: the first stop of any kind (a post with no
  // operator-stop block uses a bit change) after the first move into the sheet
  const firstIn = prog.moves.findIndex((mv) => Math.min(mv.a[2], mv.b[2]) - zTop < -1e-4);
  const firstStop = firstIn < 0 ? null : prog.stops.find((s) => s.before > firstIn && s.kind !== 'dwell');
  // a screw stop written as a bit change (same bit) isn't one of the bit loads
  const screwStopIsTool = drills && firstStop?.kind === 'tool';
  const toolStops = prog.stops.filter((s) => s.kind === 'tool').length - (screwStopIsTool ? 1 : 0);
  const maxR = Math.max(...dias, 0) / 2;
  // the bit for a move: load-order index, or (when the stops can't be matched up
  // with the bits) the biggest bit, to be safe
  const rOf = (t) => {
    if (toolStops === dias.length) return (dias[Math.max(0, t - 1)] ?? maxR * 2) / 2;   // every bit loaded with a stop
    if (toolStops === dias.length - 1) return (dias[t] ?? maxR * 2) / 2;               // the first bit in place at the start
    return maxR;
  };
  const segs = [], holes = [];
  prog.moves.forEach((mv, i) => {
    const za = mv.a[2] - zTop, zb = mv.b[2] - zTop;
    if (za >= -1e-4 && zb >= -1e-4) return;
    const isHole = kind === 'screws' || (drills && firstStop && i < firstStop.before);
    // where screw holes are drilled, a straight plunge into the sheet is one;
    // everything else there (and any plunge or retract elsewhere) is checked
    // like a cut. A hole that isn't one of the layout's screws is refused below.
    const vertical = Math.hypot(mv.b[0] - mv.a[0], mv.b[1] - mv.a[1]) < 1e-4;
    if (isHole && vertical) { if (zb < za) holes.push({ x: mv.b[0], y: mv.b[1] }); return; }
    segs.push([mv.a[0], mv.a[1], mv.b[0], mv.b[1], rOf(screwStopIsTool && i >= firstStop.before ? mv.tool - 1 : mv.tool)]);
  });
  // holes drilled in pecks: one per spot
  const uniq = [];
  for (const h of holes) if (!uniq.some((q) => Math.hypot(q.x - h.x, q.y - h.y) < 0.01)) uniq.push(h);
  return { segs, holes: uniq };
}

// Every screw against everything: [{ x, y, ok, why }]. screws: the spots to
// check; segs: cutting segments (moveSegs / fileSegs).
export function screwHits(sheet, cfg, screws, segs) {
  const S = cfg.screws || {};
  const R = screwClear(S), hr = (S.head || 0.375) / 2;
  const W = sheet.w ?? cfg.sheet?.sheetW ?? 96, H = sheet.h ?? cfg.sheet?.sheetH ?? 48;
  const stock = sheet.remnant?.rects?.length > 1 ? sheet.remnant.rects : [{ x: 0, y: 0, w: W, h: H }];
  const outlines = (sheet.placements || []).map((pl) => placedGeometry(pl).outline);
  return screws.map((q) => {
    const p = [q.x, q.y];
    if (!stock.some((t) => q.x >= t.x + hr - 1e-6 && q.x <= t.x + t.w - hr + 1e-6 && q.y >= t.y + hr - 1e-6 && q.y <= t.y + t.h - hr + 1e-6)) return { x: q.x, y: q.y, ok: false, why: 'off the edge of the stock' };
    if (outlines.some((o) => pointInPolygon(p, o))) return { x: q.x, y: q.y, ok: false, why: 'inside a part' };
    let worst = null;
    for (const [x0, y0, x1, y1, rr] of segs) {
      const d = distToSeg(p, [x0, y0], [x1, y1]);
      if (d < R + rr - EPS && (!worst || d - rr < worst.gap)) worst = { gap: d - rr, at: [x0, y0, x1, y1] };
    }
    if (worst) return { x: q.x, y: q.y, ok: false, why: `a cut comes ${Math.max(0, worst.gap).toFixed(3)}" from it (needs ${R.toFixed(3)}")` };
    return { x: q.x, y: q.y, ok: true };
  });
}

const merge = (lists) => {
  const out = [];
  for (const q of lists.flat()) if (!out.some((p) => Math.hypot(p.x - q.x, p.y - q.y) < 0.01)) out.push({ x: q.x, y: q.y });
  return out;
};

// The guard. files: [{ name, text, kind: 'sheet' | 'screws' }] exactly as they
// will be written; format 'gcode' | 'sbp'. Returns { ok, hits: [{ x, y, why, file }] }.
export function guardFiles({ sheet, cfg, moves, files, format = 'gcode' }) {
  const dias = toolDias(moves || [], cfg);
  const drills = (moves || []).some((m) => m.op === 'screw');
  const read = files.map((f) => ({ f, r: fileSegs(f.text, { kind: f.kind, format, cfg, dias, drills }) }));
  const screws = merge([sheet.screws || [], ...read.map((x) => x.r.holes)]);
  const hits = [];
  if (!screws.length) return { ok: true, hits, screws };
  for (const { f, r } of read) {
    for (const h of screwHits(sheet, cfg, screws, r.segs)) if (!h.ok && !hits.some((q) => q.why === h.why && Math.hypot(q.x - h.x, q.y - h.y) < 0.01)) hits.push({ ...h, file: f.name });
  }
  // the screw file and the sheet must agree: a hole the sheet doesn't know about
  // (an old screw file) or a screw the files never drill
  const sheetSet = sheet.screws || [];
  const drilled = merge(read.map((x) => x.r.holes));
  if (sheetSet.length || drilled.length) {
    for (const q of drilled) if (!sheetSet.some((p) => Math.hypot(p.x - q.x, p.y - q.y) < 0.01)) hits.push({ x: q.x, y: q.y, ok: false, why: 'a screw hole in the files that this layout doesn\'t have', file: read.find((x) => x.r.holes.some((h) => Math.hypot(h.x - q.x, h.y - q.y) < 0.01))?.f.name });
  }
  return { ok: !hits.length, hits, screws };
}

// Automatic screws that a cut reaches (the nest's idea of where a cut goes can
// differ from the toolpath's, e.g. the lines that cut a kept offcut free): each
// is moved to the nearest spot within 12" that is clear of every cut, every
// part, the stock edge and the other screws - scrap first, an offcut being
// kept only if there's nothing else - or dropped if there's none. Hand-placed
// screws are never moved. Returns { screws, notes } or null when none is hit.
export function repairScrews(sheet, cfg, moves) {
  if (sheet.screwsManual || !(sheet.screws || []).length) return null;
  const segs = moveSegs(moves, cfg);
  const hits = screwHits(sheet, cfg, sheet.screws, segs);
  if (hits.every((h) => h.ok)) return null;
  const S = cfg.screws || {};
  const R = screwClear(S);
  const keepers = (sheet.offcuts || []).flatMap((oc) => (oc.rects?.length > 1 ? oc.rects : [oc]));
  const inKeeper = (x, y) => keepers.some((k) => x > k.x - R && x < k.x + k.w + R && y > k.y - R && y < k.y + k.h + R);
  const screws = sheet.screws.map((q) => ({ ...q }));
  const notes = [];
  const keep = [];
  hits.forEach((h, i) => {
    if (h.ok) { keep.push(screws[i]); return; }
    const q = screws[i];
    const others = () => [...keep, ...screws.slice(i + 1).filter((_, k) => hits[i + 1 + k].ok)];
    const near = segs.filter((s) => Math.min(s[0], s[2]) - s[4] < q.x + 13 && Math.max(s[0], s[2]) + s[4] > q.x - 13 && Math.min(s[1], s[3]) - s[4] < q.y + 13 && Math.max(s[1], s[3]) + s[4] > q.y - 13);
    const cands = [];
    for (let dx = -12; dx <= 12; dx += 0.25) for (let dy = -12; dy <= 12; dy += 0.25) {
      const d = Math.hypot(dx, dy);
      if (d <= 12) cands.push([q.x + dx, q.y + dy, d]);
    }
    cands.sort((a, b) => a[2] - b[2]);
    let found = null, foundKeeper = null;
    for (const [x, y, d] of cands) {
      if (others().some((o) => Math.hypot(o.x - x, o.y - y) < 2 * R)) continue;
      const k = inKeeper(x, y);
      if (k && foundKeeper) continue;
      const [c] = screwHits(sheet, cfg, [{ x, y }], near);
      if (!c.ok) continue;
      if (!k) { found = { x, y, d }; break; }
      foundKeeper = { x, y, d };
    }
    const to = found || foundKeeper;
    if (to) {
      keep.push({ ...q, x: to.x, y: to.y });
      notes.push(`a hold-down screw at X${q.x.toFixed(2)} Y${q.y.toFixed(2)} was on a cut (${h.why}): moved ${to.d.toFixed(2)}" to X${to.x.toFixed(2)} Y${to.y.toFixed(2)}${found ? '' : ', in the offcut being kept'}`);
    } else {
      notes.push(`a hold-down screw at X${q.x.toFixed(2)} Y${q.y.toFixed(2)} was on a cut (${h.why}) and there's no clear spot within 12": left out - hold that part of the sheet another way`);
    }
  });
  return { screws: keep, notes };
}

// A sheet's toolpaths with its automatic screws checked against them: any
// screw a cut reaches is moved (repairScrews) and the sheet planned again, up
// to three times. toolpaths: sheetToolpaths; check: screwCheck (toolpath.js).
// Returns { tp, chk, screws (null if unchanged), notes }.
export function planWithScrews(sheet, cfg, { toolpaths, check, checkScrews }) {
  let sh = sheet;
  let tp = toolpaths(sh, cfg);
  const notes = [];
  if (checkScrews) {
    for (let round = 0; round < 3; round++) {
      const fix = repairScrews(sh, cfg, tp.moves);
      if (!fix) break;
      notes.push(...fix.notes);
      sh = { ...sh, screws: fix.screws, screwsMissing: (sh.screwsMissing || 0) + (sh.screws.length - fix.screws.length) };
      tp = toolpaths(sh, cfg);
    }
  }
  return { tp, chk: checkScrews ? check(sh, tp.moves, cfg) : [], screws: sh === sheet ? null : sh.screws, notes };
}
