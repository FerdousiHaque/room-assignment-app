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
