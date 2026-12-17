// Grain direction, decided in this order:
//   1. the part's own choice in the parts list (grainOverride)
//   2. what the cabinet builder tagged (modelGrain)
// (rules = per-part-type rules; the app no longer uses them)
// Values: 'length' (along the part's long side), 'width' (across it), and
// 'any' = rotate for the best fit. Grainless stock (modelled 'none') stays free
// unless the part itself is overridden.

export const GRAIN_CHOICES = [
  ['length', 'Along length'],
  ['width', 'Across width'],
  ['any', 'Any (best fit)'],
];
export const grainLabel = (g) => (g === 'none' ? 'No grain' : (GRAIN_CHOICES.find(([k]) => k === g) || [, g])[1]);
export const roleKey = (p) => p.role || '';

export function effectiveGrain(p, rules = {}) {
  if (p.grainOverride) return p.grainOverride;
  const model = p.modelGrain ?? p.grain ?? 'length';
  if (model === 'none') return 'none';
  return rules[roleKey(p)] || model;
}

// Parts as the nester wants them: grain is 'length' | 'width' | 'none' (= free).
export function applyGrain(parts, rules) {
  return parts.map((p) => {
    const g = effectiveGrain(p, rules);
    return { ...p, grain: g === 'any' ? 'none' : g, grainEffective: g };
  });
}

// One merged row -> one row per source part, so a single part can be changed.
export function splitPart(p) {
  const names = p.sourceNames || [p.name];
  if (p.qty <= 1 || names.length !== p.qty) return [p];
  return names.map((n, i) => ({
    ...p,
    name: n,
    qty: 1,
    cabinet: (p.sourceCabinets || [])[i] ?? p.cabinet,
    sourceNames: [n],
    sourceCabinets: [(p.sourceCabinets || [])[i] ?? p.cabinet],
    split: true,
  }));
}

// After re-fetching parts, carry each part's overrides across by name: the grain
// picked in the parts list and a move to / from the cut list. A merged row whose
// sources disagree is split so every part keeps its own setting.
const OVERRIDE_KEYS = ['grainOverride', 'cncSet'];
export function carryOverrides(oldParts, newParts) {
  const byName = new Map();
  for (const p of oldParts) {
    const ov = {};
    for (const k of OVERRIDE_KEYS) if (p[k]) ov[k] = p[k];
    if (!Object.keys(ov).length) continue;
    for (const n of p.sourceNames || [p.name]) byName.set(n, ov);
  }
  if (!byName.size) return newParts;
  const sig = (o) => OVERRIDE_KEYS.map((k) => o?.[k] || '').join('|');
  const out = [];
  for (const p of newParts) {
    const names = p.sourceNames || [p.name];
    const ov = names.map((n) => byName.get(n));
    if (ov.every((o) => sig(o) === sig(ov[0]))) out.push(ov[0] ? { ...p, ...ov[0] } : p);
    else splitPart(p).forEach((q, i) => out.push(ov[i] ? { ...q, ...ov[i] } : q));
  }
  return out;
}

// CNC or cut list. The model says which (cnc: false = cut list, e.g. face frame
// members); a part can be moved either way in the parts list (cncSet 'cut' / 'cnc'),
// and a whole material moved to the cut list (cutMats: material @ thickness keys).
// Sets p.cnc and, when it changes, p.include (cut list parts aren't nested).
// modelCnc keeps what the model said, so a move can be undone.
export const materialKey = (p) => `${p.material} @ ${Number(p.thickness).toFixed(3)}"`;
export function applyCnc(p, cutMats = []) {
  if (p.modelCnc === undefined) p.modelCnc = p.cnc !== false;
  const want = p.cncSet ? p.cncSet === 'cnc' : (cutMats.includes(materialKey(p)) ? false : p.modelCnc);
  if (want === (p.cnc !== false)) return p;
  p.cnc = want;
  p.include = want;
  return p;
}
