// Hold-down screw sweep: every kind of sheet and setting we can think of, and
// the edits that can leave a screw where a cut goes (parts moved after the
// screws were placed, a re-nest with the old screws, screws placed by hand,
// a screw file from an older layout). For each sheet:
//   1. automatic screws: nothing the machine does (read back from the posted
//      file) comes inside any screw's clearance
//   2. any screws: whenever the posted file hits a screw, the app's screw check
//      (the red marks) says so too, and the guard refuses the files
// Used by test/run.js (a quick pass) and on its own for a long run:
//   node test/screw-sweep.js [rounds]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import './clipper-node.js';
import { sampleKitchen } from './synthetic.js';
import { normalizeAll } from '../lib/parts.js';
import { nestParts, placedGeometry } from '../public/lib/nest.js';
import { sheetToolpaths, screwR, screwCheck } from '../public/lib/toolpath.js';
import { postWithWarnings } from '../public/lib/post.js';
import { parsePP } from '../public/lib/vpp.js';
import { DEFAULT_SETTINGS, groupParts, mergeSettings } from '../public/lib/settings.js';
import { DEFAULT_LIBRARY, resolveTools, sharedGap } from '../public/lib/tools.js';
import { guardFiles, moveSegs, screwHits, screwGap, planWithScrews } from '../public/lib/screwguard.js';
import { applyMoves, moveKey } from '../public/lib/moveparts.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// small deterministic random numbers
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = Math.imul(s ^ (s >>> 15), 2246822507) ^ Math.imul(s ^ (s >>> 13), 3266489909)), ((s ^= s >>> 16) >>> 0) / 4294967296);
}
const pick = (r, list) => list[Math.floor(r() * list.length)];

// parts to nest: the sample kitchen (x1 and x3), plus the real jobs and
// fixtures kept in test/fixtures
function partPools() {
  const pools = [];
  const kit = normalizeAll(sampleKitchen()).parts;
  kit.forEach((p) => { p.include = p.cnc !== false; });
  for (const g of groupParts(kit.filter((p) => p.include))) pools.push({ name: `kitchen ${g.key}`, parts: g.parts, thickness: g.thickness });
  const kit3 = structuredClone(kit).map((p) => ({ ...p, qty: (p.qty || 1) * 3 }));
  for (const g of groupParts(kit3.filter((p) => p.include))) pools.push({ name: `kitchen x3 ${g.key}`, parts: g.parts, thickness: g.thickness });
  for (const f of ['drawer-side-groove.json', 'curved-pocket.json']) {
    const fp = path.join(__dirname, 'fixtures', f);
    if (!fs.existsSync(fp)) continue;
    const fx = JSON.parse(fs.readFileSync(fp, 'utf8'));
    const ps = Array.from({ length: 6 }, (_, k) => ({ ...structuredClone(fx.part), id: `${fx.part.id || f}-${k}`, name: `${fx.part.name}-${k}`, qty: 1 }));
    pools.push({ name: f, parts: ps, thickness: fx.part.thickness });
  }
  for (const f of fs.readdirSync(path.join(__dirname, 'fixtures')).filter((n) => n.endsWith('.cabcam'))) {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8')).job;
    const inc = (j.parts || []).filter((p) => p.include !== false && p.cnc !== false && p.thickness > 0.1 && p.thickness < 2);
    for (const g of groupParts(inc)) if (g.parts.length) pools.push({ name: `${f} ${g.key}`, parts: g.parts, thickness: g.thickness });
  }
  return pools;
}

// one set of settings from the knobs that change where cuts and screws go
function variant(r, toolLib) {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.commonLine = r() < 0.5;
  s.holdDown = pick(r, ['skin', 'tabs', 'both', 'none']);
  s.tabs = { ...s.tabs, on: s.holdDown === 'tabs' || s.holdDown === 'both' };
  s.onionSkin = pick(r, [0.02, 0.01, 0.03]);
  s.climb = r() < 0.5;
  s.finishDir = pick(r, ['climb', 'conventional', 'either']);
  s.pocketRampAngle = pick(r, [0, 0, 5]);
  s.smallPartArea = pick(r, [0, 50, 150]);
  s.stayDownMax = pick(r, [0, 3, 6]);
  s.dadosFirst = r() < 0.7;
  s.pocketFinish = r() < 0.3;
  s.overcut = pick(r, [0, 0.01, 0.03]);
  s.sheet = { ...s.sheet, sheetW: pick(r, [96, 96, 97, 60, 120]), sheetH: pick(r, [48, 48, 49, 30, 60]), trim: pick(r, [0.5, 0.25, 0, 1]), spacing: pick(r, [0.45, 0.3, 0.6]) };
  s.sheet.endTrim = pick(r, [null, null, 0, 1.5]);
  s.screws = { on: true, head: pick(r, [0.375, 0.5, 0.3125]), clear: pick(r, [0.125, 0.0625, 0.25]), depth: 0.25, separate: r() < 0.5, dados: r() < 0.6 };
  s.zZero = pick(r, ['top', 'top', 'table']);
  s.post = pick(r, ['fluidnc', 'linuxcnc', 'sbp']);
  s.arcs = r() < 0.7;
  const profiles = toolLib.filter((t) => t.type !== 'drill' && t.dia >= 0.25 && t.dia <= 0.5);
  if (profiles.length) s.profileToolId = pick(r, profiles).id;
  s.dadoToolId = r() < 0.6 ? 'same' : (profiles.length ? pick(r, profiles).id : 'same');
  return s;
}

const ppText = (() => { try { return fs.readFileSync(path.join(__dirname, 'fixtures', 'vectric-shopbot-style.pp'), 'utf8'); } catch { return null; } })();

// the files as the app writes them, and the guard's verdict
function filesOf(sh, tp, cfg) {
  const meta = { title: 'sweep', material: 'm', sheetW: sh.w, sheetH: sh.h };
  const files = [];
  if (tp.screwMoves?.length) files.push({ name: 'a_screws', kind: 'screws', text: postWithWarnings(tp.screwMoves, cfg, meta).text });
  files.push({ name: 'b', kind: 'sheet', text: postWithWarnings(tp.moves, cfg, meta).text });
  const format = cfg.pp ? (/^\s*'|^\s*[JM][23XYZ],/m.test(files[files.length - 1].text) ? 'sbp' : 'gcode') : cfg.post === 'sbp' ? 'sbp' : 'gcode';
  return { files, format };
}

// Run the sweep. rounds: settings variants per pool. Returns a report.
export function runScrewSweep({ rounds = 2, seed = 1, perturb = 3, log = () => {} } = {}) {
  const r = rng(seed);
  const pools = partPools();
  const toolLib = DEFAULT_LIBRARY;
  const rep = { repaired: 0, repairNotes: [], sheets: 0, screws: 0, autoHits: [], disagree: [], guardMissed: [], fileVsState: [], perturbedHits: 0, cases: 0 };
  for (const pool of pools) {
    for (let k = 0; k < rounds; k++) {
      const s = variant(r, toolLib);
      if (ppText && r() < 0.15) { s.pp = parsePP(ppText, 'sweep.pp'); }
      const tl = resolveTools(s, toolLib, toolLib);
      const R = screwR(s.screws);
      const cfg = { ...s, ...tl, thickness: pool.thickness };
      const nOpts = { ...s.sheet, respectGrain: true, screws: { R, dados: s.screws.dados, gap: screwGap(s, tl) }, searchTries: 30, ...(s.commonLine ? { spacing: sharedGap(tl.tool), commonLine: true } : {}) };
      let nest;
      try { nest = nestParts(structuredClone(pool.parts), nOpts); } catch (e) { log(`nest failed ${pool.name}: ${e.message}`); continue; }
      const alt = (() => { try { return nestParts(structuredClone(pool.parts), { ...nOpts, searchTries: 7, seed: seed + k + 99 }); } catch { return null; } })();
      nest.sheets.forEach((sh0, si) => {
        // --- 1. automatic screws as the nest placed them
        const run = (sh, label, expectClean) => {
          rep.cases++;
          // planned the way the app plans it: automatic screws a cut reaches are moved
          let tp, planned;
          try { planned = planWithScrews(sh, cfg, { toolpaths: sheetToolpaths, check: screwCheck, checkScrews: true }); tp = planned.tp; } catch (e) { log(`toolpath failed ${label}: ${e.message}`); return; }
          if (planned.screws) { sh = { ...sh, screws: planned.screws }; rep.repaired++; rep.repairNotes.push(...planned.notes); }
          const { files, format } = filesOf(sh, tp, cfg);
          const g = guardFiles({ sheet: sh, cfg, moves: tp.moves, files, format });
          const state = screwHits(sh, cfg, sh.screws || [], moveSegs(tp.moves, cfg));
          const chk = screwCheck(sh, tp.moves, cfg);
          rep.sheets++;
          rep.screws += (sh.screws || []).length;
          const fileBad = g.hits.filter((h) => !/doesn't have/.test(h.why));
          if (expectClean && fileBad.length) { const h = { pool: pool.name, label, sheet: si, hits: fileBad.slice(0, 3), settings: brief(s) }; Object.defineProperty(h, 'case', { value: { sh, cfg, tp } }); rep.autoHits.push(h); }
          if (!expectClean && fileBad.length) rep.perturbedHits++;
          // the app's red marks must agree with what the file does
          (sh.screws || []).forEach((q, i) => {
            const inFile = g.hits.some((h) => Math.hypot(h.x - q.x, h.y - q.y) < 0.01);
            if (inFile && chk[i]?.ok) rep.disagree.push({ pool: pool.name, label, screw: q, file: g.hits.find((h) => Math.hypot(h.x - q.x, h.y - q.y) < 0.01).why, settings: brief(s) });
            if (inFile !== !state[i].ok) rep.fileVsState.push({ pool: pool.name, label, screw: q, file: inFile, state: state[i].why || 'ok', settings: brief(s) });
          });
          return { tp, files, format, g };
        };
        const base = run(sh0, 'auto', true);
        if (!base || !sh0.screws?.length) return;
        for (let p = 0; p < perturb; p++) {
          const kind = pick(r, ['move', 'manual', 'renest', 'oldfile']);
          if (kind === 'move' && sh0.placements.length) {
            // a part moved after the screws were placed (no snapping round them)
            const sh = { ...sh0, placements: sh0.placements.slice() };
            const i = Math.floor(r() * sh.placements.length), pl = sh.placements[i];
            const q = pick(r, sh0.screws);
            const gm = placedGeometry(pl).box;
            const dx = q.x - (gm.x0 + gm.x1) / 2 + (r() - 0.5) * 6, dy = q.y - (gm.y0 + gm.y1) / 2 + (r() - 0.5) * 6;
            sh.placements[i] = { ...pl, x: pl.x + dx, y: pl.y + dy, moved: true, box: pl.box && { ...pl.box, x0: pl.box.x0 + dx, x1: pl.box.x1 + dx, y0: pl.box.y0 + dy, y1: pl.box.y1 + dy } };
            run(sh, 'part moved onto a screw', false);
          } else if (kind === 'manual') {
            // screws placed by hand anywhere: near cuts, on parts, near edges
            const sh = { ...sh0, screws: Array.from({ length: 4 }, () => ({ x: r() * sh0.w, y: r() * sh0.h })), screwsManual: true };
            run(sh, 'hand-placed screws', false);
          } else if (kind === 'renest' && alt?.sheets[si]) {
            // a new layout with the old screws still on it
            const sh = { ...alt.sheets[si], screws: sh0.screws, screwsManual: true };
            run(sh, 're-nested, old screws kept', false);
          } else if (kind === 'oldfile' && alt?.sheets[si]?.screws?.length) {
            // the new layout's sheet file with the OLD layout's screw file
            const sh1 = alt.sheets[si];
            let tp1;
            try { tp1 = sheetToolpaths(sh1, { ...cfg, screws: { ...cfg.screws, separate: true } }); } catch { continue; }
            const oldScrew = sheetToolpaths(sh0, { ...cfg, screws: { ...cfg.screws, separate: true } });
            const meta = { title: 'sweep', sheetW: sh1.w, sheetH: sh1.h };
            const files = [{ name: 'old_screws', kind: 'screws', text: postWithWarnings(oldScrew.screwMoves, cfg, meta).text }, { name: 'b', kind: 'sheet', text: postWithWarnings(tp1.moves, cfg, meta).text }];
            const g = guardFiles({ sheet: sh1, cfg, moves: tp1.moves, files, format: cfg.post === 'sbp' && !cfg.pp ? 'sbp' : (cfg.pp && /^\s*[JM][23XYZ],/m.test(files[1].text) ? 'sbp' : 'gcode') });
            const same = sh0.screws.every((q) => sh1.screws.some((p) => Math.hypot(p.x - q.x, p.y - q.y) < 0.01));
            rep.cases++;
            if (!same && g.ok) rep.guardMissed.push({ pool: pool.name, label: 'old screw file with a new layout', settings: brief(s) });
          }
        }
      });
    }
  }
  return rep;
}

const brief = (s) => ({ sp: s.sheet.spacing, over: s.overcut, cl: s.commonLine, hold: s.holdDown, sep: s.screws.separate, dados: s.screws.dados, head: s.screws.head, clear: s.screws.clear, sheet: `${s.sheet.sheetW}x${s.sheet.sheetH} t${s.sheet.trim}/${s.sheet.endTrim}`, tool: s.profileToolId, dado: s.dadoToolId, post: s.pp ? 'pp' : s.post, z: s.zZero });

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const rounds = +process.argv[2] || 4;
  const t0 = Date.now();
  const rep = runScrewSweep({ rounds, seed: +process.argv[3] || 7, log: (m) => console.log(m) });
  console.log(`cases ${rep.cases}, sheets ${rep.sheets}, screws ${rep.screws}, perturbed sheets that hit a screw ${rep.perturbedHits}, sheets whose automatic screws were moved ${rep.repaired}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  if (rep.repairNotes.length) console.log('moved:', rep.repairNotes.slice(0, 6).join('\n  '));
  console.log('auto screws hit:', rep.autoHits.length, JSON.stringify(rep.autoHits.slice(0, 6), null, 1));
  console.log('screw check said ok but the file hits:', rep.disagree.length, JSON.stringify(rep.disagree.slice(0, 6), null, 1));
  console.log('file vs app state differ:', rep.fileVsState.length, JSON.stringify(rep.fileVsState.slice(0, 4), null, 1));
  console.log('guard missed an old screw file:', rep.guardMissed.length);
}
