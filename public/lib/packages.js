// Settings packages: the cutting settings and the bits for one kind of work
// (usually one material), saved by name and loaded as a job's settings when
// picked. Machine settings (post, machine profile, park, ShopBot codes, labels,
// remnant rules) stay with the computer and are not in a package.
//
// A package keeps its own copy of each bit it uses (feeds, stepdown, ...), so a
// stepdown set for one material doesn't follow the library around. With each
// copy it keeps the library's version of that bit as it was when the package
// was saved (libBase): when the library has changed since, picking the package
// lists what changed and asks, bit by bit, whether to take the library's new
// values. Nothing in a package changes without being asked.
//
// A job keeps "slots": '*' for the job's default settings, and one per material
// that has its own (job.slots[material] = { pkgId, pkgStamp, settings, tools }).
// The '*' slot's settings are job.settings itself.

import { TOOL_FIELDS } from './tools.js';

// settings a package holds (everything that is about how a sheet is cut)
export const PACKAGE_KEYS = [
  'sheet', 'respectGrain', 'shapeStep', 'shapeFlip',
  'profileToolId', 'dadoToolId', 'holeToolIds',
  'commonLine', 'finishDir', 'pocketRampAngle', 'holdDown', 'onionSkin', 'tabs', 'overcut',
  'stayDownMax', 'pocketFinish', 'finishAllow', 'dadosFirst', 'peckOver', 'peckStep', 'peckRetract',
  'smallPartArea', 'climb', 'screws',
];
// the bit fields that are compared and copied (name / type too)
export const BIT_KEYS = ['name', 'type', ...TOOL_FIELDS.map(([k]) => k), 'notes'];

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export const stripBit = (t) => { const o = { id: t.id }; for (const k of BIT_KEYS) if (t[k] !== undefined) o[k] = t[k]; return o; };

// the package part of a settings object
export function pickSettings(s) {
  const o = {};
  for (const k of PACKAGE_KEYS) if (s[k] !== undefined) o[k] = clone(s[k]);
  return o;
}

// the bit ids a settings object uses
export function bitIds(s) {
  const ids = [s.profileToolId];
  if (s.dadoToolId && s.dadoToolId !== 'same') ids.push(s.dadoToolId);
  for (const id of s.holeToolIds || []) ids.push(id);
  return [...new Set(ids.filter(Boolean))];
}

// The library a slot cuts with: its own bit copies in place of the library's.
export function slotLibrary(library, slotTools) {
  const own = new Map((slotTools || []).map((t) => [t.id, t]));
  const out = library.map((t) => (own.has(t.id) ? { ...t, ...stripBit(own.get(t.id)) } : t));
  for (const t of slotTools || []) if (!library.some((x) => x.id === t.id)) out.push(stripBit(t));
  return out;
}

// Bit copies for settings s: the slot's own copy where it has one, else the library's.
export function bitCopies(s, library, slotTools = []) {
  return bitIds(s).map((id) => slotTools.find((t) => t.id === id) || library.find((t) => t.id === id)).filter(Boolean).map(stripBit);
}

export function newPackageId(list) {
  let id;
  do id = 'pkg-' + Math.random().toString(36).slice(2, 8); while (list.some((p) => p.id === id));
  return id;
}

// A package from a slot's settings and bits; libBase = the library's version of each bit now.
export function makePackage({ id, name, notes = '', settings, tools, library }) {
  const s = pickSettings(settings);
  return {
    id, name, notes, settings: s,
    tools: bitCopies(s, library, tools).map((t) => {
      const lib = library.find((x) => x.id === t.id);
      return { ...t, libBase: lib ? stripBit(lib) : null };
    }),
    updated: new Date().toISOString(),
  };
}

// What changed in the library since the package was saved, bit by bit:
//   [{ id, name, kind: 'changed', changes: [{ key, was, now, pkg }] }]   (was = library then, now = library now, pkg = the package's value)
//   [{ id, name, kind: 'missing' }]                                         (no longer in the library)
export function libraryDrift(pkg, library) {
  const out = [];
  for (const t of pkg.tools || []) {
    const lib = library.find((x) => x.id === t.id);
    if (!lib) { out.push({ id: t.id, name: t.name, kind: 'missing' }); continue; }
    const base = t.libBase || {};
    const changes = [];
    for (const k of BIT_KEYS) {
      if (k === 'notes') continue;
      if (!same(base[k], lib[k])) changes.push({ key: k, was: base[k], now: lib[k], pkg: t[k] });
    }
    if (changes.length) out.push({ id: t.id, name: lib.name || t.name, kind: 'changed', changes });
  }
  return out;
}

// The package after the drift was reviewed: take[id] true = the library's new
// values go into the package's copy (only the fields that changed in the
// library); false = the package keeps its own. Either way libBase becomes the
// library's version now, so the same change isn't asked about again.
export function applyDrift(pkg, library, take = {}) {
  const p = clone(pkg);
  let took = false;
  for (const t of p.tools) {
    const lib = library.find((x) => x.id === t.id);
    if (!lib) continue;
    if (take[t.id]) {
      for (const k of BIT_KEYS) {
        if (!same((t.libBase || {})[k], lib[k]) && !same(t[k], lib[k])) { t[k] = clone(lib[k]); took = true; }
      }
    }
    t.libBase = stripBit(lib);
  }
  // (only a change to what it cuts with counts as the package being updated)
  if (took) p.updated = new Date().toISOString();
  return p;
}

// Does a slot (its package settings and bits) differ from its package?
// Returns the list of what differs (empty = the same).
export function slotChanges(slotSettings, slotTools, pkg, library) {
  if (!pkg) return [];
  const out = [];
  const s = pickSettings(slotSettings);
  for (const k of PACKAGE_KEYS) if (!same(s[k], pkg.settings[k])) out.push(k);
  const mine = bitCopies(s, library, slotTools);
  for (const t of mine) {
    const p = (pkg.tools || []).find((x) => x.id === t.id);
    if (!p) { out.push(`bit ${t.name}`); continue; }
    if (BIT_KEYS.some((k) => k !== 'notes' && !same(t[k], p[k]))) out.push(`bit ${t.name}`);
  }
  return out;
}

// The bits a package brings, as slot copies (no libBase).
export const packageTools = (pkg) => (pkg.tools || []).map(stripBit);

// The packages file (data/packages.json): { packages: [...], links: { material: pkgId }, defaultId }
export function normalizeStore(db) {
  const d = db && typeof db === 'object' ? db : {};
  return {
    packages: Array.isArray(d.packages) ? d.packages.filter((p) => p && p.id && p.name && p.settings) : [],
    links: d.links && typeof d.links === 'object' ? { ...d.links } : {},
    defaultId: d.defaultId || null,
  };
}
