// Filling the fuller sheets: after the cabinet nest and the custom shapes,
// rectangle parts that fit in the clear space on a fuller sheet are moved
// there (see fillEarlier), so with the sheets put fullest first the first
// sheets come out as full as they can and the waste gathers on the last ones
// (a sheet left empty is dropped).
//
// Only plain rectangle parts move: no dados / pockets (they rely on the screws
// the nest put by them) and no custom shapes. A moved part keeps its turn (so
// its grain), sits the full part spacing clear of everything (it never shares
// a cut line), clear of the hold-down screws, and keeps out of the kept offcuts
// when there's room elsewhere.
import { trimOffcuts, shapeSheetKeepers } from './shapes.js';

const EPS = 1e-6;

const boxOf = (pl) => {
  if (pl.box) return pl.box;
  const w = pl.rotated ? pl.part.height : pl.part.width, h = pl.rotated ? pl.part.width : pl.part.height;
  return { x0: pl.x, y0: pl.y, x1: pl.x + w, y1: pl.y + h };
};
const movable = (pl) => !pl.shape && !pl.xf && !(pl.part?.pockets?.length) && !(pl.part?.outline && pl.part.custom);
const overlapArea = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0)) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));

// the usable stock of a sheet: [{ x0, y0, x1, y1 }]
function stockOf(sheet, opts) {
  const t = sheet.trim ?? opts.trim ?? 0;
  const tx = sheet.trimX ?? (Number.isFinite(opts.endTrim) && opts.endTrim >= 0 ? opts.endTrim : t);
  if (sheet.remnant?.rects?.length > 1) return sheet.remnant.rects.map((r) => ({ x0: r.x + t, y0: r.y + t, x1: r.x + r.w - t, y1: r.y + r.h - t }));
  return [{ x0: tx, y0: t, x1: sheet.w - tx, y1: sheet.h - t }];
}

// The clear rectangles of a sheet (maximal ones), for judging what a spot costs.
function freeRects(stock, obs) {
  const minus = (a, b) => {
    if (b.x0 >= a.x1 - EPS || b.x1 <= a.x0 + EPS || b.y0 >= a.y1 - EPS || b.y1 <= a.y0 + EPS) return [a];
    const out = [];
    if (b.x0 > a.x0) out.push({ x0: a.x0, y0: a.y0, x1: b.x0, y1: a.y1 });
    if (b.x1 < a.x1) out.push({ x0: b.x1, y0: a.y0, x1: a.x1, y1: a.y1 });
    if (b.y0 > a.y0) out.push({ x0: a.x0, y0: a.y0, x1: a.x1, y1: b.y0 });
    if (b.y1 < a.y1) out.push({ x0: a.x0, y0: b.y1, x1: a.x1, y1: a.y1 });
    return out;
  };
  const inside = (a, b) => a.x0 >= b.x0 - EPS && a.y0 >= b.y0 - EPS && a.x1 <= b.x1 + EPS && a.y1 <= b.y1 + EPS;
  let free = stock.map((r) => ({ ...r }));
  for (const b of obs) {
    free = free.flatMap((r) => minus(r, b)).filter((r) => r.x1 - r.x0 > EPS && r.y1 - r.y0 > EPS);
    free = free.filter((r, k) => !free.some((q, m) => m !== k && inside(r, q) && (!inside(q, r) || m < k)));
  }
  return free;
}

// The biggest clear rectangle worth keeping (min side / area), by area.
function bestKeep(stock, obs, min) {
  let a = 0;
  for (const r of freeRects(stock, obs)) {
    const w = r.x1 - r.x0, h = r.y1 - r.y0;
    if (Math.min(w, h) >= min.side - EPS && w * h >= min.area - EPS) a = Math.max(a, w * h);
  }
  return a;
}

// where a w x h box can go on this sheet (its lower-left corner) and what it
// costs there, or null. The cost: how much it takes out of the sheet's biggest
// clear rectangle worth keeping - a part goes where it spoils the least usable
// space (a corner left over by a shape rather than a long clean strip).
// c: clearance to other parts; R: screw radius (screws are squares 2R across).
function spotFor(sheet, w, h, opts, c, R, min) {
  const stock = stockOf(sheet, opts);
  const obs = sheet.placements.map(boxOf).map((b) => ({ x0: b.x0 - c, y0: b.y0 - c, x1: b.x1 + c, y1: b.y1 + c }));
  for (const q of sheet.screws || []) if (R > 0) obs.push({ x0: q.x - R - c, y0: q.y - R - c, x1: q.x + R + c, y1: q.y + R + c });
  const keep = (sheet.offcuts || []).flatMap((o) => (o.rects?.length > 1 ? o.rects : [o])).map((r) => ({ x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h }));
  const xs = new Set(), ys = new Set();
  for (const s of stock) { xs.add(s.x0); xs.add(s.x1 - w); ys.add(s.y0); ys.add(s.y1 - h); }
  for (const o of obs) { xs.add(o.x1); xs.add(o.x0 - w); ys.add(o.y1); ys.add(o.y0 - h); }
  const before = bestKeep(stock, obs, min);
  let best = null;
  for (const x of xs) for (const y of ys) {
    const b = { x0: x, y0: y, x1: x + w, y1: y + h };
    if (!stock.some((s) => b.x0 >= s.x0 - EPS && b.y0 >= s.y0 - EPS && b.x1 <= s.x1 + EPS && b.y1 <= s.y1 + EPS)) continue;
    if (obs.some((o) => b.x0 < o.x1 - EPS && o.x0 < b.x1 - EPS && b.y0 < o.y1 - EPS && o.y0 < b.y1 - EPS)) continue;
    const grown = { x0: b.x0 - c, y0: b.y0 - c, x1: b.x1 + c, y1: b.y1 + c };
    const lost = before - bestKeep(stock, [...obs, grown], min);
    // then out of the kept offcut, then toward the far corner (the offcut holds
    // the zero corner), then a fixed tie-break
    const inKeep = keep.reduce((a, k) => a + overlapArea(b, k), 0);
    const score = [Math.round(lost), Math.round(inKeep * 100), -Math.round((x + y) * 1000), -Math.round(x * 1000)];
    if (!best || less(score, best.score)) best = { x, y, score, lost };
  }
  return best;
}
const less = (a, b) => { for (let k = 0; k < a.length; k++) { if (a[k] < b[k]) return true; if (a[k] > b[k]) return false; } return false; };
const fillOf = (sh) => {
  const a = sh.placements.reduce((s, pl) => s + (pl.shape && pl.part.outline ? polyArea(pl.part.outline) : pl.part.width * pl.part.height), 0);
  return sh.w * sh.h > 0 ? a / (sh.w * sh.h) : 0;
};
const polyArea = (pts) => Math.abs(pts.reduce((a, p, k) => { const q = pts[(k + 1) % pts.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;

// Parts only ever go to a sheet that is fuller than the one they leave (so
// every move gathers the parts and it can't go round in circles), and of the
// sheets they fit on, to the one where they spoil the least usable space, the
// fuller sheet on a tie. The emptiest sheets give theirs up first.
export function fillEarlier(nest, opts) {
  if (!nest?.sheets?.length || nest.sheets.length < 2) return nest;
  const sp = Math.max(opts.shapeSpacing ?? opts.spacing ?? 0, opts.spacing || 0);
  const pad = opts.commonLine ? opts.exitPad || 0 : 0;
  const c = sp + 2 * pad;
  const R = opts.screws?.R || 0;
  const min = opts.remnantMin || { side: 8, area: 288 };
  const sheets = nest.sheets.map((s) => ({ ...s, placements: [...s.placements] }));
  const lost = sheets.map(() => false);    // sheets that gave parts away
  let any = false;
  for (let guard = 0; guard < 400; guard++) {
    const fill = sheets.map(fillOf);
    const srcs = sheets.map((_, k) => k).filter((k) => sheets[k].placements.some(movable)).sort((p, q) => fill[p] - fill[q] || q - p);
    let done = false;
    for (const j of srcs) {
      const cand = sheets[j].placements.filter(movable).sort((a, b) => {
        const A = boxOf(a), B = boxOf(b);
        return (B.x1 - B.x0) * (B.y1 - B.y0) - (A.x1 - A.x0) * (A.y1 - A.y0);
      });
      for (const pl of cand) {
        const b = boxOf(pl);
        const w = b.x1 - b.x0, h = b.y1 - b.y0;
        let pick = null;
        for (let i = 0; i < sheets.length; i++) {
          if (i === j || fill[i] <= fill[j] + 1e-9) continue;
          const spot = spotFor(sheets[i], w, h, opts, c, R, min);
          if (!spot) continue;
          if (!pick || spot.lost < pick.spot.lost - 0.5 || (Math.abs(spot.lost - pick.spot.lost) <= 0.5 && fill[i] > fill[pick.i])) pick = { i, spot };
        }
        if (!pick) continue;
        const dest = sheets[pick.i], { spot } = pick;
        const npl = { ...pl, x: pl.x + (spot.x - b.x0), y: pl.y + (spot.y - b.y0) };
        if (pl.box) npl.box = { x0: spot.x, y0: spot.y, x1: spot.x + w, y1: spot.y + h };
        dest.placements.push(npl);
        sheets[j].placements = sheets[j].placements.filter((q) => q !== pl);
        // the kept offcut loses what the part took
        dest.offcuts = trimOffcuts(dest.offcuts || [], [{ x: spot.x - sp, y: spot.y - sp, w: w + 2 * sp, h: h + 2 * sp }], min);
        dest.offcut = dest.offcuts[0] || null;
        lost[j] = true;
        any = done = true;
        break;
      }
      if (done) break;
    }
    if (!done) break;
  }
  if (!any) return nest;
  // sheets that gave parts away: a bigger offcut on the zero corner if the space
  // they freed makes one (else the old offcuts, still clear)
  const ocArea = (list) => list.reduce((a, o) => a + (o.rects?.length > 1 ? o.rects : [o]).reduce((s, r) => s + r.w * r.h, 0), 0);
  for (let k = 0; k < sheets.length; k++) {
    const sh = sheets[k];
    if (!lost[k] || !sh.placements.length || sh.remnant) continue;
    const boxes = sh.placements.map(boxOf).map((bb) => ({ x: bb.x0 - sp, y: bb.y0 - sp, w: bb.x1 - bb.x0 + 2 * sp, h: bb.y1 - bb.y0 + 2 * sp }));
    const fresh = shapeSheetKeepers(sh, boxes, min);
    if (ocArea(fresh) > ocArea(sh.offcuts || []) + EPS) { sh.offcuts = fresh; sh.offcut = fresh[0] || null; }
  }
  const kept = sheets.filter((s) => s.placements.length);
  return { ...nest, sheets: kept, fullSheets: kept.filter((s) => !s.remnant).length, filled: true };
}
