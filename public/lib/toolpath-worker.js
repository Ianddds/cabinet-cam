// Re-plans one sheet's toolpaths off the page's main thread, after a hand edit
// (tabs, screws, moved / pasted / deleted parts), so dragging and clicking stay
// smooth on big sheets. The page shows the new layout at once and the toolpaths
// when this answers.
import './vendor/clipper.js';   // sets self.ClipperLib
import { sheetToolpaths, screwCheck } from './toolpath.js';
import { planWithScrews } from './screwguard.js';

self.onmessage = (e) => {
  const { id, sheet, cfg, checkScrews } = e.data;
  try {
    // automatic screws a cut reaches are moved clear and the sheet planned again
    const { tp, chk, screws, notes } = planWithScrews(sheet, cfg, { toolpaths: sheetToolpaths, check: screwCheck, checkScrews });
    self.postMessage({ id, tp, chk, screws, notes });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
