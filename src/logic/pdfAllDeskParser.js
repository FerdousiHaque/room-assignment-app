/**
 * "All desk" schedule import — reads the single combined report (one PDF
 * for every desk, e.g. "Room assign - 12/8/2026") by OCR.
 * ------------------------------------------------------------------
 * The report is a scanned/"Print to PDF" image, so each page is rendered
 * to a canvas, OCR'd, and each visit's icon is classified from its pixels
 * (green two-person = in-person, grey camera outline = video, blue phone =
 * telephone, which is ignored). All the row-reading rules live in
 * allDeskRows.js (pure, unit-tested); this file is only the browser part:
 * rendering, OCR and pixel access.
 *
 * Nothing patient-related exists in this report, so nothing patient-related
 * is read or kept — rows are just { time, provider, videoFlag? }.
 * ------------------------------------------------------------------
 */
import { loadDeps, renderPageToCanvas } from './pdfOcrParser.js';
import { classifyIconPixels, readPageMeta, readPageVisits, visitsToRows } from './allDeskRows.js';

// After a deploy, an already-open tab can still point at old chunk file
// names that no longer exist (see pdfParser.js for the full story). A
// one-time reload picks up the current build; the guard stops a genuinely
// broken deploy from reload-looping.
async function loadDepsWithStaleGuard() {
  try {
    const deps = await loadDeps();
    window.sessionStorage.removeItem('reloaded-for-stale-build');
    return deps;
  } catch (err) {
    if (!window.sessionStorage.getItem('reloaded-for-stale-build')) {
      window.sessionStorage.setItem('reloaded-for-stale-build', '1');
      window.location.reload();
      return new Promise(() => {}); // navigating away; never resolve
    }
    throw new Error('This page is running an out-of-date version of the site. Please refresh your browser and try again.');
  }
}

/**
 * @param {File} file the combined all-desk PDF
 * @param {(pagesDone:number, pageCount:number) => void} [onProgress] called after each page is read
 * @returns {Promise<{
 *   rows: Array<{time:string, provider:string, videoFlag?:string}>,
 *   scheduleDate: string|null,   // ISO date printed on the report, if found
 *   expectedTotal: number|null,  // the report's own "Total: N" visit count, if found
 *   detectedTotal: number,       // how many visit rows were actually found (all types)
 *   phoneCount: number, skippedByStatus: Object, unknownIconCount: number, noProviderCount: number
 * }>}
 */
export async function parseAllDeskScheduleFile(file, onProgress) {
  const { pdfjsLib, createWorker } = await loadDepsWithStaleGuard();
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;

  const worker = await createWorker('eng');
  // The report is one uniform table — treating the page as a single block
  // is what the layout detection was tuned against.
  await worker.setParameters({ tessedit_pageseg_mode: '6' });

  const visits = [];
  let scheduleDate = null;
  let expectedTotal = null;

  try {
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const { canvas, ctx } = await renderPageToCanvas(pdfjsLib, page);
      const { data: ocrData } = await worker.recognize(canvas);
      const words = (ocrData.words || []).filter((w) => w.text && w.text.trim());

      if (!scheduleDate || expectedTotal === null) {
        const meta = readPageMeta(words, canvas.height);
        scheduleDate = scheduleDate || meta.scheduleDate;
        if (expectedTotal === null) expectedTotal = meta.expectedTotal;
      }

      const classifyAt = (top, x0, width, height) => {
        const x = Math.max(0, Math.round(x0));
        const y = Math.max(0, Math.round(top));
        const w = Math.min(Math.round(width), canvas.width - x);
        const h = Math.min(height, canvas.height - y);
        if (w <= 0 || h <= 0) return null;
        return classifyIconPixels(ctx.getImageData(x, y, w, h).data, w, h);
      };

      visits.push(...readPageVisits(words, canvas.height, canvas.width, classifyAt).visits);
      onProgress?.(pageNum, pdf.numPages);
    }
  } finally {
    await worker.terminate();
  }

  return { ...visitsToRows(visits), scheduleDate, expectedTotal };
}
