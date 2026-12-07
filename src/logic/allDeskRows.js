/**
 * "All desk" schedule import — pure row-reading logic
 * ------------------------------------------------------------------
 * The single combined report (e.g. "Room assign - 12/8/2026") is one table
 * for every desk: Status, Status Details, V (visit-type icon), Time,
 * Visit Type, Visit Events, Provider, Next Appt Provider. Unlike the
 * per-desk files it has NO desk column, NO patient name and NO MRN — so
 * there is nothing patient-related to read, store, or compare, and no
 * duplicate-patient check exists in this import at all (HIPAA).
 *
 * This file only turns OCR words (+ an icon classifier) into rows. It has
 * no imports and touches no canvas, so it runs the same in the browser and
 * in unit tests. pdfAllDeskParser.js does the rendering + OCR around it.
 *
 * A row is { time, provider } plus videoFlag: 'yes' for a video visit —
 * the exact shape pdfParser.deriveDayEntries already understands. There is
 * deliberately no deskId: each provider's desk comes from the Providers
 * tab, and a name that isn't on that tab is skipped (with a note), never
 * given a room.
 * ------------------------------------------------------------------
 */

// Firestore forbids field names like "__x__", so this is a plain word.
export const ALL_DESKS_KEY = 'all-desks';

const ICON_LEFT_PAD = 6;          // icon crop starts this many px left of the "V" header word
const ICON_RIGHT_GAP = 8;         // ...and stops this far before the "Time" header word
const ICON_BAND_HEIGHT = 45;      // px tall, measured from just above the row's time line
const PHONE_BLUE_DIFF = 40;       // avgB - avgG above this => telephone
const IN_PERSON_GREEN_DIFF = 22;  // avgG - avgR above this => in-person (grey camera outline is ~10-14, the green glyph ~30+)

/**
 * Classifies one visit icon from its pixels (RGBA, like canvas ImageData):
 *   blue            -> 'phone'      (telephone — ignored by the importer)
 *   clearly green   -> 'in-person'
 *   anything else   -> 'video'      (the muted grey camera outline)
 * Returns null when the crop is basically blank (no icon found).
 */
export function classifyIconPixels(data, width, height) {
  let count = 0, sumR = 0, sumG = 0, sumB = 0;
  for (let i = 0; i < width * height * 4; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (r > 235 && g > 235 && b > 235) continue; // white background
    count++;
    sumR += r; sumG += g; sumB += b;
  }
  if (count < 10) return null;
  const avgR = sumR / count, avgG = sumG / count, avgB = sumB / count;
  if (avgB - avgG > PHONE_BLUE_DIFF) return 'phone';
  if (avgG - avgR > IN_PERSON_GREEN_DIFF) return 'in-person';
  return 'video';
}

/** OCR sometimes glues a middle initial to the first name ("GaryL,"); split it so name matching still works. */
export function repairOcrProviderName(raw) {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/([a-z])([A-Z])(?=,)/g, '$1 $2')
    .replace(/,\s*$/, '')
    .trim();
}

function parseUsDateToIso(text) {
  const m = String(text || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!m) return null;
  const mo = parseInt(m[1], 10);
  const da = parseInt(m[2], 10);
  let yr = parseInt(m[3], 10);
  if (yr < 100) yr += 2000;
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
  return `${yr}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
}

/** The schedule's own date ("Room assign - 12/8/2026") and its printed "Total: N" visit count, from a page's top band. */
export function readPageMeta(words, pageHeight) {
  const top = words.filter((w) => w.bbox.y0 < pageHeight * 0.06).sort((a, b) => a.bbox.x0 - b.bbox.x0);
  let scheduleDate = null;
  for (const w of top) {
    const iso = parseUsDateToIso(w.text);
    if (iso) { scheduleDate = iso; break; }
  }
  let expectedTotal = null;
  const ti = top.findIndex((w) => /^total:?$/i.test(w.text));
  if (ti !== -1 && top[ti + 1]) {
    const n = parseInt(top[ti + 1].text.replace(/\D/g, ''), 10);
    if (Number.isFinite(n)) expectedTotal = n;
  }
  return { scheduleDate, expectedTotal };
}

/** "38:30" / "=8:00" / "10:00AM" -> a clean "8:30 AM"-style string, or '' if there's no usable clock time. */
function buildTime(token, nextToken) {
  const m = String(token).match(/(\d{1,2}):(\d{2})\s*([ap])?\.?m?/i);
  if (!m) return '';
  let h = parseInt(m[1], 10);
  while (h > 12) h %= 10; // the icon next to the time is sometimes read as a stray leading digit
  if (h === 0) return '';
  let letter = m[3];
  if (!letter) {
    const n = String(nextToken || '').match(/^([ap])\.?m/i); // "AM", "PM", or "AM_—_—Nep" when OCR glues on the next column
    if (n) letter = n[1];
  }
  return `${h}:${m[2]}${letter ? ` ${/^p/i.test(letter) ? 'PM' : 'AM'}` : ''}`;
}

const hasAlnum = (s) => /[A-Za-z0-9]/.test(s);

function joinLines(words) {
  const sorted = [...words].sort((a, b) => a.bbox.y0 - b.bbox.y0);
  const lines = [];
  for (const w of sorted) {
    const line = lines[lines.length - 1];
    if (line && w.bbox.y0 - line.y <= 15) line.words.push(w);
    else lines.push({ y: w.bbox.y0, words: [w] });
  }
  return lines
    .map((l) => l.words.sort((a, b) => a.bbox.x0 - b.bbox.x0).map((w) => w.text).filter(hasAlnum).join(' '))
    .join(' ');
}

/**
 * Reads every visit row on one OCR'd page.
 *
 * @param {Array<{text:string,bbox:{x0:number,y0:number,x1:number,y1:number}}>} words
 * @param {number} pageHeight
 * @param {number} pageWidth
 * @param {(top:number, x0:number, width:number, height:number) => string|null} classifyAt
 *        looks at the pixels in that box and returns 'phone' | 'in-person' | 'video' | null
 * @returns {{ headerFound: boolean, visits: Array<{time:string, provider:string, status:string, icon:string|null}> }}
 */
export function readPageVisits(words, pageHeight, pageWidth, classifyAt) {
  const lower = (w) => w.text.toLowerCase().replace(/[^a-z]/g, '');
  const inTop = words.filter((w) => w.bbox.y0 < pageHeight * 0.3);

  const statusW = inTop.filter((w) => lower(w) === 'status').sort((a, b) => a.bbox.x0 - b.bbox.x0)[0];
  if (!statusW) return { headerFound: false, visits: [] };
  const hy = statusW.bbox.y0;
  const band = inTop.filter((w) => Math.abs(w.bbox.y0 - hy) < 25);

  const pick = (re) => band.filter((w) => re.test(lower(w))).sort((a, b) => a.bbox.x0 - b.bbox.x0)[0];
  const timeW = pick(/^time$/);
  const providerW = pick(/^provider$/);
  const nextW = pick(/^next$/);
  const detailsW = pick(/^details$/);
  if (!timeW || !providerW || !nextW) return { headerFound: false, visits: [] };

  const statusX = statusW.bbox.x0;
  const timeX = timeW.bbox.x0;
  const provX = providerW.bbox.x0;
  const nextX = nextW.bbox.x0;
  const detailsX = detailsW ? detailsW.bbox.x0 : timeX - 0.2 * pageWidth;
  const vW = band.find((w) => /^v[v|_.]?$/i.test(w.text.trim()) && w.bbox.x0 > detailsX && w.bbox.x0 < timeX);
  const iconX0 = Math.max(0, (vW ? vW.bbox.x0 : timeX - 0.03 * pageWidth) - ICON_LEFT_PAD);
  const iconWidth = Math.max(40, timeX - ICON_RIGHT_GAP - iconX0);

  const footerWord = words.find((w) => /^formatting$/i.test(w.text) && w.bbox.y0 > pageHeight * 0.8);
  const footerTop = footerWord ? footerWord.bbox.y0 - 10 : pageHeight * 0.94;
  const contentTop = hy + 45;

  // One anchor per row: the clock time in the Time column. A row whose time
  // OCR garbled badly still has its "Scheduled" status word, so that is
  // used as a backup anchor (the visit is kept, with an unreadable time).
  const anchors = [];
  for (const w of words) {
    if (w.bbox.y0 < contentTop - 5 || w.bbox.y0 >= footerTop) continue;
    if (w.bbox.x0 < timeX - 60 || w.bbox.x0 > timeX + 70) continue;
    if (!/\d:\d{2}/.test(w.text)) continue;
    if (anchors.length && w.bbox.y0 - anchors[anchors.length - 1].bbox.y0 < 20) continue;
    anchors.push(w);
  }
  anchors.sort((a, b) => a.bbox.y0 - b.bbox.y0);
  for (const w of words) {
    if (w.bbox.y0 < contentTop - 5 || w.bbox.y0 >= footerTop) continue;
    if (w.bbox.x0 < statusX - 40 || w.bbox.x0 > statusX + 60) continue;
    if (!/^sch/i.test(w.text)) continue;
    if (anchors.some((a) => Math.abs(a.bbox.y0 - w.bbox.y0) < 60)) continue;
    anchors.push({ ...w, text: '', noTime: true });
  }
  anchors.sort((a, b) => a.bbox.y0 - b.bbox.y0);

  const visits = [];
  anchors.forEach((anchor, i) => {
    const y = anchor.bbox.y0;
    const rowTop = y - 15;
    const rowBottom = i + 1 < anchors.length ? anchors[i + 1].bbox.y0 - 15 : footerTop;

    const nextWord = anchor.noTime
      ? null
      : words
          .filter((w) => Math.abs(w.bbox.y0 - y) < 15 && w.bbox.x0 >= anchor.bbox.x1 - 5 && w.bbox.x0 < anchor.bbox.x1 + 90)
          .sort((a, b) => a.bbox.x0 - b.bbox.x0)[0];
    const time = buildTime(anchor.text, nextWord ? nextWord.text : '');

    const status = words
      .filter((w) => w.bbox.x0 >= statusX - 40 && w.bbox.x0 < detailsX - 30 && Math.abs(w.bbox.y0 - y) <= 30)
      .sort((a, b) => a.bbox.x0 - b.bbox.x0)
      .map((w) => w.text)
      .join(' ')
      .trim();

    const provider = repairOcrProviderName(
      joinLines(words.filter((w) => w.bbox.x0 >= provX - 30 && w.bbox.x0 < nextX - 30 && w.bbox.y0 >= rowTop && w.bbox.y0 < rowBottom))
    );

    const icon = classifyAt(y - 8, iconX0, iconWidth, ICON_BAND_HEIGHT);
    visits.push({ time, provider, status, icon });
  });

  return { headerFound: true, visits };
}

/**
 * Turns every page's visits into importer rows, applying the import rules:
 *  - Status other than "Scheduled" (Canceled, No Show, ...) -> skipped. An unreadable/blank status counts as Scheduled.
 *  - Telephone visits -> ignored entirely.
 *  - No readable provider -> skipped.
 *  - Every other row is one visit: no patient identity exists, so nothing is merged or de-duplicated.
 *  - An icon that couldn't be classified counts as in-person (and is tallied, so the page can say so).
 */
export function visitsToRows(visits) {
  const rows = [];
  const skippedByStatus = {};
  let phoneCount = 0;
  let unknownIconCount = 0;
  let noProviderCount = 0;

  for (const v of visits) {
    if (v.status && !/^sch/i.test(v.status)) {
      const label = v.status.split(/\s+/)[0].replace(/[^A-Za-z]/g, '') || 'Other';
      skippedByStatus[label] = (skippedByStatus[label] || 0) + 1;
      continue;
    }
    if (v.icon === 'phone') { phoneCount++; continue; }
    if (!v.provider) { noProviderCount++; continue; }
    if (v.icon === null) unknownIconCount++;
    rows.push({ time: v.time, provider: v.provider, ...(v.icon === 'video' ? { videoFlag: 'yes' } : {}) });
  }

  return { rows, detectedTotal: visits.length, phoneCount, skippedByStatus, unknownIconCount, noProviderCount };
}

function levenshtein(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}

/**
 * OCR reads a capital "I" for a lowercase "l" ("EI Ters"), drops letters, etc.
 * Before the rows are used, a name that matches nobody on the Providers tab
 * is replaced by the one Providers-tab name it is a near-miss of (at most
 * 1 character off for short names, 2 for long ones — and only if exactly one
 * provider is that close). Anything else is left alone, to be reported as
 * "not on the Providers tab".
 *
 * @param {Array<{provider:string}>} rows
 * @param {Array<{firstName:string,lastName:string}>} providers
 * @param {(raw:string)=>string} normalizeName pdfParser.normalizeName (passed in so this file stays import-free)
 */
export function correctProviderNames(rows, providers, normalizeName) {
  const keyed = providers.map((p) => ({ key: normalizeName(`${p.lastName}, ${p.firstName}`), name: `${p.lastName}, ${p.firstName}` }));
  const known = new Set(keyed.map((k) => k.key));
  const cache = new Map();
  let corrected = 0;

  const fix = (raw) => {
    const key = normalizeName(raw);
    if (!key || known.has(key)) return raw;
    if (cache.has(key)) return cache.get(key);
    const limit = key.length <= 8 ? 1 : 2;
    const close = keyed
      .map((k) => ({ ...k, d: Math.abs(k.key.length - key.length) > limit ? Infinity : levenshtein(key, k.key) }))
      .filter((k) => k.d <= limit)
      .sort((a, b) => a.d - b.d);
    const best = close.length && (close.length === 1 || close[0].d < close[1].d) ? close[0] : null;
    const result = best ? best.name : raw;
    cache.set(key, result);
    return result;
  };

  const out = rows.map((r) => {
    const provider = fix(r.provider);
    if (provider !== r.provider) corrected++;
    return provider === r.provider ? r : { ...r, provider };
  });
  return { rows: out, corrected };
}
