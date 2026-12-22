// Filling the earlier sheets: after the cabinet nest and the custom shapes,
// rectangle parts on later sheets that fit in the clear space on an earlier
// sheet are moved there - the earliest sheets first, the parts taken from the
// last sheets first - so the first sheets come out as full as they can and the
// waste gathers on the last sheets (a sheet left empty is dropped).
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

// where a w x h box can go on this sheet (its lower-left corner), or null.
// c: clearance to other parts; R: screw radius (screws are squares 2R across).
function spotFor(sheet, w, h, opts, c, R) {
  const stock = stockOf(sheet, opts);
  const obs = sheet.placements.map(boxOf).map((b) => ({ x0: b.x0 - c, y0: b.y0 - c, x1: b.x1 + c, y1: b.y1 + c }));
  for (const q of sheet.screws || []) if (R > 0) obs.push({ x0: q.x - R - c, y0: q.y - R - c, x1: q.x + R + c, y1: q.y + R + c });
  const keep = (sheet.offcuts || []).flatMap((o) => (o.rects?.length > 1 ? o.rects : [o])).map((r) => ({ x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h }));
  const xs = new Set(), ys = new Set();
  for (const s of stock) { xs.add(s.x0); xs.add(s.x1 - w); ys.add(s.y0); ys.add(s.y1 - h); }
  for (const o of obs) { xs.add(o.x1); xs.add(o.x0 - w); ys.add(o.y1); ys.add(o.y0 - h); }
  let best = null;
  for (const x of xs) for (const y of ys) {
    const b = { x0: x, y0: y, x1: x + w, y1: y + h };
    if (!stock.some((s) => b.x0 >= s.x0 - EPS && b.y0 >= s.y0 - EPS && b.x1 <= s.x1 + EPS && b.y1 <= s.y1 + EPS)) continue;
    if (obs.some((o) => b.x0 < o.x1 - EPS && o.x0 < b.x1 - EPS && b.y0 < o.y1 - EPS && o.y0 < b.y1 - EPS)) continue;
    // out of the kept offcut where it can be, then toward the far corner (the
    // offcut holds the zero corner), then a fixed tie-break
    const inKeep = keep.reduce((a, k) => a + overlapArea(b, k), 0);
    const score = [Math.round(inKeep * 100), -Math.round((x + y) * 1000), -Math.round(x * 1000)];
    if (!best || score[0] < best.score[0] || (score[0] === best.score[0] && (score[1] < best.score[1] || (score[1] === best.score[1] && score[2] < best.score[2])))) best = { x, y, score };
  }
  return best;
}

export function fillEarlier(nest, opts) {
  if (!nest?.sheets?.length || nest.sheets.length < 2) return nest;
  const sp = Math.max(opts.shapeSpacing ?? opts.spacing ?? 0, opts.spacing || 0);
  const pad = opts.commonLine ? opts.exitPad || 0 : 0;
  const c = sp + 2 * pad;
  const R = opts.screws?.R || 0;
  const min = opts.remnantMin || { side: 8, area: 288 };
  const sheets = nest.sheets.map((s) => ({ ...s, placements: [...s.placements] }));
  const moved = sheets.map(() => []);      // boxes moved onto each sheet
  const lost = sheets.map(() => false);    // sheets that gave parts away
  let any = false;
  for (let i = 0; i < sheets.length; i++) {
    const dest = sheets[i];
    for (let j = sheets.length - 1; j > i; j--) {
      const src = sheets[j];
      // biggest first, so the space goes to the parts that are hardest to place
      const cand = src.placements.filter(movable).sort((a, b) => {
        const A = boxOf(a), B = boxOf(b);
        return (B.x1 - B.x0) * (B.y1 - B.y0) - (A.x1 - A.x0) * (A.y1 - A.y0);
      });
      for (const pl of cand) {
        const b = boxOf(pl);
        const w = b.x1 - b.x0, h = b.y1 - b.y0;
        const spot = spotFor(dest, w, h, opts, c, R);
        if (!spot) continue;
        const npl = { ...pl, x: pl.x + (spot.x - b.x0), y: pl.y + (spot.y - b.y0) };
        if (pl.box) npl.box = { x0: spot.x, y0: spot.y, x1: spot.x + w, y1: spot.y + h };
        dest.placements.push(npl);
        src.placements = src.placements.filter((q) => q !== pl);
        moved[i].push({ x: spot.x - sp, y: spot.y - sp, w: w + 2 * sp, h: h + 2 * sp });
        // the kept offcut loses what the part took (straight away: the next part looks at it)
        dest.offcuts = trimOffcuts(dest.offcuts || [], [moved[i][moved[i].length - 1]], min);
        dest.offcut = dest.offcuts[0] || null;
        lost[j] = true;
        any = true;
      }
    }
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
