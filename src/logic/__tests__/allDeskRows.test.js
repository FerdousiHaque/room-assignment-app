import { describe, it, expect } from 'vitest';
import {
  ALL_DESKS_KEY,
  classifyIconPixels,
  repairOcrProviderName,
  readPageMeta,
  readPageVisits,
  visitsToRows,
  correctProviderNames
} from '../allDeskRows.js';

// Solid-colour RGBA block on a white background (a stand-in for an icon).
function icon(rgb, w = 40, h = 40) {
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let i = 8 * w; i < 30 * w; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
  }
  return { data, w, h };
}
const w = (text, x0, y0) => ({ text, bbox: { x0, y0, x1: x0 + 10 * text.length, y1: y0 + 30 } });
const norm = (s) => s.toLowerCase().replace(/[^a-z, ]/g, '').trim();

describe('all-desk import rows', () => {
  it('uses a plain (non __x__) key so Firestore accepts it', () => {
    expect(ALL_DESKS_KEY).toBe('all-desks');
    expect(/^__.*__$/.test(ALL_DESKS_KEY)).toBe(false);
  });

  it('classifies a green icon as in-person', () => {
    const i = icon([40, 130, 90]);
    expect(classifyIconPixels(i.data, i.w, i.h)).toBe('in-person');
  });
  it('classifies a grey icon as video', () => {
    const i = icon([120, 130, 140]);
    expect(classifyIconPixels(i.data, i.w, i.h)).toBe('video');
  });
  it('classifies a blue icon as phone', () => {
    const i = icon([40, 90, 190]);
    expect(classifyIconPixels(i.data, i.w, i.h)).toBe('phone');
  });
  it('returns null for a blank icon area', () => {
    const data = new Uint8ClampedArray(40 * 40 * 4).fill(255);
    expect(classifyIconPixels(data, 40, 40)).toBe(null);
  });

  it('repairs glued initials and stray punctuation in names', () => {
    expect(repairOcrProviderName('Schwartz, GaryL, M.D.')).toBe('Schwartz, Gary L, M.D.');
    expect(repairOcrProviderName('Roth,  John R,')).toBe('Roth, John R');
  });

  it('reads the schedule date and total from the page header', () => {
    const words = [w('Room', 100, 20), w('assign', 200, 20), w('-', 300, 20), w('12/8/2026', 340, 20), w('Total:', 900, 20), w('200', 1000, 20)];
    expect(readPageMeta(words, 3300)).toEqual({ scheduleDate: '2026-12-08', expectedTotal: 200 });
  });

  it('applies the status, phone, video and repeat-row rules', () => {
    const { rows, phoneCount, skippedByStatus, detectedTotal } = visitsToRows([
      { time: '8:00 AM', provider: 'Roth, John R, M.D.', status: 'Scheduled', icon: 'in-person' },
      { time: '8:00 AM', provider: 'Roth, John R, M.D.', status: 'Scheduled', icon: 'in-person' }, // repeats are counted
      { time: '9:00 AM', provider: 'Dahlen, Erin M, R.N.', status: 'Scheduled', icon: 'video' },
      { time: '9:30 AM', provider: 'Shah, Shiv A', status: 'Scheduled', icon: 'phone' },
      { time: '10:00 AM', provider: 'Hill, Jennifer M', status: 'Canceled', icon: 'in-person' }
    ]);
    expect(detectedTotal).toBe(5);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toEqual({ time: '9:00 AM', provider: 'Dahlen, Erin M, R.N.', videoFlag: 'yes' });
    expect(phoneCount).toBe(1);
    expect(skippedByStatus).toEqual({ Canceled: 1 });
  });

  it('keeps no patient fields on any row', () => {
    const { rows } = visitsToRows([{ time: '8:00 AM', provider: 'Roth, John R', status: 'Scheduled', icon: 'in-person' }]);
    expect(Object.keys(rows[0]).sort()).toEqual(['provider', 'time']);
  });

  it('reads visits from OCR words and classifies icons', () => {
    const words = [
      w('Status', 100, 200), w('Time', 600, 200), w('Provider', 1200, 200), w('Next', 1900, 200), w('Details', 400, 200), w('V', 520, 200),
      w('Scheduled', 100, 300), w('8:00', 600, 300), w('AM', 700, 300), w('Roth,', 1200, 300), w('John', 1300, 300), w('R,', 1400, 300),
      w('Scheduled', 100, 400), w('9:00', 600, 400), w('AM', 700, 400), w('Dahlen,', 1200, 400), w('Erin', 1300, 400), w('M,', 1400, 400)
    ];
    const kinds = ['in-person', 'video'];
    let n = 0;
    const { visits } = readPageVisits(words, 3300, 2550, () => kinds[n++ % 2]);
    expect(visits.map((v) => v.provider)).toEqual(['Roth, John R', 'Dahlen, Erin M']);
    expect(visits.map((v) => v.time)).toEqual(['8:00 AM', '9:00 AM']);
    expect(visits.map((v) => v.icon)).toEqual(['in-person', 'video']);
  });

  it('fixes near-miss provider names against the Providers tab, leaves unknown ones', () => {
    const providers = [{ firstName: 'Ana', lastName: 'El Ters' }, { firstName: 'John', lastName: 'Roth' }];
    const { rows, corrected } = correctProviderNames(
      [{ time: '8:00 AM', provider: 'EI Ters, Ana' }, { time: '9:00 AM', provider: 'Nobody, Zed' }],
      providers,
      norm
    );
    expect(rows[0].provider).toBe('El Ters, Ana');
    expect(rows[1].provider).toBe('Nobody, Zed');
    expect(corrected).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Synthetic one-page layout, same geometry the real report produced:
// header band at y=200, one row every 100px from y=300.
// ---------------------------------------------------------------------------
const HEADER = [
  w('Status', 100, 200), w('Details', 400, 200), w('V', 520, 200),
  w('Time', 600, 200), w('Provider', 1200, 200), w('Next', 1900, 200)
];
function visitRow(y, { status = 'Scheduled', time = '8:00', suffix = 'AM', provider = ['Roth,', 'John', 'R,'] } = {}) {
  const out = [];
  if (status) out.push(w(status, 100, y));
  if (time) out.push(w(time, 600, y));
  if (suffix) out.push(w(suffix, 700, y));
  provider.forEach((t, i) => out.push(w(t, 1200 + i * 100, y)));
  return out;
}
const page = (...rows) => [...HEADER, ...rows.flat()];
const read = (words, kinds = []) => {
  let n = 0;
  return readPageVisits(words, 3300, 2550, () => (kinds.length ? kinds[n++ % kinds.length] : 'in-person'));
};

describe('icon classification edge cases', () => {
  it('needs enough non-white pixels, so a nearly empty box is unknown', () => {
    const data = new Uint8ClampedArray(40 * 40 * 4).fill(255);
    for (let i = 0; i < 4; i++) { data[i * 4] = 0; data[i * 4 + 1] = 160; data[i * 4 + 2] = 0; }
    expect(classifyIconPixels(data, 40, 40)).toBe(null);
  });
  it('a pale grey camera outline is video, not in-person', () => {
    const i = icon([150, 160, 165]);
    expect(classifyIconPixels(i.data, i.w, i.h)).toBe('video');
  });
  it('a dark green icon is still in-person', () => {
    const i = icon([20, 100, 60]);
    expect(classifyIconPixels(i.data, i.w, i.h)).toBe('in-person');
  });
  it('a light blue phone is still phone', () => {
    const i = icon([90, 130, 200]);
    expect(classifyIconPixels(i.data, i.w, i.h)).toBe('phone');
  });
  it('ignores white and near-white background when judging colour', () => {
    const i = icon([40, 130, 90], 80, 80);
    expect(classifyIconPixels(i.data, i.w, i.h)).toBe('in-person');
  });
});

describe('provider name repair', () => {
  it('leaves an already clean name alone', () => {
    expect(repairOcrProviderName('Roth, John R, M.D.')).toBe('Roth, John R, M.D.');
  });
  it('collapses repeated spaces', () => {
    expect(repairOcrProviderName('Roth,   John    R')).toBe('Roth, John R');
  });
  it('returns an empty string for nothing usable', () => {
    expect(repairOcrProviderName('')).toBe('');
    expect(repairOcrProviderName('   ')).toBe('');
  });
});

describe('page header (date and total)', () => {
  it('returns nulls when the header is missing', () => {
    expect(readPageMeta([w('nothing', 100, 20)], 3300)).toEqual({ scheduleDate: null, expectedTotal: null });
  });
  it('reads the date even when the total is missing', () => {
    expect(readPageMeta([w('12/8/2026', 340, 20)], 3300).scheduleDate).toBe('2026-12-08');
  });
  it('reads the total even when the date is missing', () => {
    const meta = readPageMeta([w('Total:', 900, 20), w('187', 1000, 20)], 3300);
    expect(meta.expectedTotal).toBe(187);
    expect(meta.scheduleDate).toBe(null);
  });
  it('does not take a number from a data row below the header band', () => {
    const meta = readPageMeta([w('Total:', 900, 20), w('200', 1000, 20), w('12/1/2026', 100, 600)], 3300);
    expect(meta.scheduleDate).toBe(null);
    expect(meta.expectedTotal).toBe(200);
  });
});

describe('reading visit rows from a page', () => {
  it('finds no rows (and says so) when the table header is missing', () => {
    const r = readPageVisits([w('random', 100, 100)], 3300, 2550, () => 'in-person');
    expect(r.headerFound).toBe(false);
    expect(r.visits).toEqual([]);
  });
  it('reads one row per time, in page order', () => {
    const { visits } = read(page(visitRow(300), visitRow(400, { time: '8:15', provider: ['Hill,', 'Jennifer', 'M,'] }), visitRow(500, { time: '9:00', provider: ['Zand,', 'Ladan,'] })));
    expect(visits.map((v) => v.time)).toEqual(['8:00 AM', '8:15 AM', '9:00 AM']);
    expect(visits.map((v) => v.provider)).toEqual(['Roth, John R', 'Hill, Jennifer M', 'Zand, Ladan']);
  });
  it('joins a provider name that wraps onto a second line', () => {
    const wrapped = [...visitRow(300, { provider: ['Gonzalez', 'Suarez,', 'Maria,'] }), w('M.D.,', 1200, 330), w('Ph.D', 1300, 330)];
    const { visits } = read(page(wrapped, visitRow(400)));
    expect(visits[0].provider).toBe('Gonzalez Suarez, Maria, M.D., Ph.D');
    expect(visits[1].provider).toBe('Roth, John R');
  });
  it('reads PM times', () => {
    const { visits } = read(page(visitRow(300, { time: '1:30', suffix: 'PM' })));
    expect(visits[0].time).toBe('1:30 PM');
  });
  it('reads a time with the AM glued on', () => {
    const { visits } = read(page(visitRow(300, { time: '8:45AM', suffix: '' })));
    expect(visits[0].time).toBe('8:45 AM');
  });
  it('repairs a stray leading digit on the time', () => {
    const { visits } = read(page(visitRow(300, { time: '38:30' })));
    expect(visits[0].time).toBe('8:30 AM');
  });
  it('keeps the visit with an empty time when only the status word was readable', () => {
    const { visits } = read(page(visitRow(300, { time: '', suffix: '' }), visitRow(400)));
    expect(visits).toHaveLength(2);
    expect(visits[0].time).toBe('');
    expect(visits[0].provider).toBe('Roth, John R');
  });
  it('captures the status text of each row', () => {
    const { visits } = read(page(visitRow(300), visitRow(400, { status: 'Canceled' })));
    expect(visits.map((v) => v.status)).toEqual(['Scheduled', 'Canceled']);
  });
  it('passes each row its own icon, in order', () => {
    const { visits } = read(page(visitRow(300), visitRow(400), visitRow(500)), ['in-person', 'video', 'phone']);
    expect(visits.map((v) => v.icon)).toEqual(['in-person', 'video', 'phone']);
  });
  it('ignores anything printed below the footer line', () => {
    const footer = [w('formatting', 100, 3150)];
    const stray = visitRow(3200, { provider: ['Footer,', 'Name,'] });
    const { visits } = read([...page(visitRow(300)), ...footer, ...stray]);
    expect(visits).toHaveLength(1);
  });
  it('an empty page (header only) yields zero visits', () => {
    const r = read(HEADER);
    expect(r.headerFound).toBe(true);
    expect(r.visits).toEqual([]);
  });
});

describe('import rules (visitsToRows)', () => {
  const v = (over = {}) => ({ time: '8:00 AM', provider: 'Roth, John R', status: 'Scheduled', icon: 'in-person', ...over });

  it('returns nothing for an empty list', () => {
    const r = visitsToRows([]);
    expect(r.rows).toEqual([]);
    expect(r.detectedTotal).toBe(0);
  });
  it('counts a blank status as Scheduled', () => {
    expect(visitsToRows([v({ status: '' })]).rows).toHaveLength(1);
  });
  it('matches "Scheduled" case-insensitively', () => {
    expect(visitsToRows([v({ status: 'scheduled' }), v({ status: 'SCHEDULED' })]).rows).toHaveLength(2);
  });
  it.each(['Arrived', 'Completed', 'Canceled', 'No Show', 'Left'])('skips status "%s" and tallies it', (status) => {
    const r = visitsToRows([v({ status })]);
    expect(r.rows).toHaveLength(0);
    expect(Object.values(r.skippedByStatus)).toEqual([1]);
  });
  it('tallies skipped statuses separately by name', () => {
    const r = visitsToRows([v({ status: 'Canceled' }), v({ status: 'Canceled' }), v({ status: 'Arrived' })]);
    expect(r.skippedByStatus).toEqual({ Canceled: 2, Arrived: 1 });
  });
  it('ignores telephone visits but still counts them as detected', () => {
    const r = visitsToRows([v({ icon: 'phone' }), v()]);
    expect(r.rows).toHaveLength(1);
    expect(r.phoneCount).toBe(1);
    expect(r.detectedTotal).toBe(2);
  });
  it('a canceled telephone visit counts as skipped by status, not as phone', () => {
    const r = visitsToRows([v({ icon: 'phone', status: 'Canceled' })]);
    expect(r.phoneCount).toBe(0);
    expect(r.skippedByStatus).toEqual({ Canceled: 1 });
  });
  it('flags video visits with videoFlag only', () => {
    const r = visitsToRows([v({ icon: 'video' }), v({ icon: 'in-person' })]);
    expect(r.rows[0].videoFlag).toBe('yes');
    expect(r.rows[1].videoFlag).toBe(undefined);
  });
  it('treats an unreadable icon as in-person and tallies it', () => {
    const r = visitsToRows([v({ icon: null })]);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].videoFlag).toBe(undefined);
    expect(r.unknownIconCount).toBe(1);
  });
  it('drops a row with no readable provider and tallies it', () => {
    const r = visitsToRows([v({ provider: '' })]);
    expect(r.rows).toHaveLength(0);
    expect(r.noProviderCount).toBe(1);
  });
  it('counts every row, even identical ones (no merging)', () => {
    expect(visitsToRows([v(), v(), v()]).rows).toHaveLength(3);
  });
  it('keeps a row whose time could not be read', () => {
    const r = visitsToRows([v({ time: '' })]);
    expect(r.rows[0].time).toBe('');
  });
  it('rows never carry patient, MRN, desk or visit-type fields (HIPAA)', () => {
    const r = visitsToRows([v(), v({ icon: 'video' })]);
    for (const row of r.rows) {
      for (const key of Object.keys(row)) expect(['time', 'provider', 'videoFlag'].includes(key)).toBe(true);
    }
  });
  it('detected total always equals the number of visits passed in', () => {
    const list = [v(), v({ status: 'Canceled' }), v({ icon: 'phone' }), v({ provider: '' })];
    expect(visitsToRows(list).detectedTotal).toBe(4);
  });
});

describe('provider name correction', () => {
  const providers = [
    { firstName: 'Ana', lastName: 'El Ters' },
    { firstName: 'John', lastName: 'Roth' },
    { firstName: 'Jon', lastName: 'Rothe' }
  ];
  it('leaves exact matches untouched and counts none corrected', () => {
    const r = correctProviderNames([{ time: '8:00 AM', provider: 'Roth, John' }], providers, norm);
    expect(r.rows[0].provider).toBe('Roth, John');
    expect(r.corrected).toBe(0);
  });
  it('does not guess when two providers are equally close', () => {
    const twins = [{ firstName: 'Ann', lastName: 'Smith' }, { firstName: 'Abn', lastName: 'Smith' }];
    const r = correctProviderNames([{ time: '8:00 AM', provider: 'Smith, Aqn' }], twins, norm);
    expect(r.rows[0].provider).toBe('Smith, Aqn');
  });
  it('does not change a name that is far from everyone', () => {
    const r = correctProviderNames([{ time: '8:00 AM', provider: 'Completely, Different' }], providers, norm);
    expect(r.rows[0].provider).toBe('Completely, Different');
    expect(r.corrected).toBe(0);
  });
  it('keeps time and videoFlag when it fixes a name', () => {
    const r = correctProviderNames([{ time: '9:00 AM', provider: 'EI Ters, Ana', videoFlag: 'yes' }], providers, norm);
    expect(r.rows[0]).toEqual({ time: '9:00 AM', provider: 'El Ters, Ana', videoFlag: 'yes' });
  });
  it('handles an empty row list', () => {
    expect(correctProviderNames([], providers, norm)).toEqual({ rows: [], corrected: 0 });
  });
  it('handles an empty Providers tab', () => {
    const r = correctProviderNames([{ time: '8:00 AM', provider: 'Roth, John' }], [], norm);
    expect(r.rows[0].provider).toBe('Roth, John');
  });
  it('counts each corrected row', () => {
    const r = correctProviderNames([{ provider: 'EI Ters, Ana' }, { provider: 'EI Ters, Ana' }], providers, norm);
    expect(r.corrected).toBe(2);
  });
});
