import { describe, it, expect } from 'vitest';
import { deriveDayEntries, buildUnmatchedProviderEntries } from '../pdfParser.js';
import { generateDailyAssignments } from '../assignmentEngine.js';
import { visitsToRows, correctProviderNames } from '../allDeskRows.js';
import { normalizeName } from '../pdfParser.js';

// How rows from the combined "All Desk" report behave once they reach the
// existing engine: desk comes from the Providers tab, never from the file.

const desks = [{ id: 'a', name: 'Desk A' }, { id: 'b', name: 'Desk B' }];
const rooms = [
  { id: 'a1', deskId: 'a', code: 'A1', hasWindow: false, videoCapable: false },
  { id: 'a2', deskId: 'a', code: 'A2', hasWindow: false, videoCapable: false },
  { id: 'b1', deskId: 'b', code: 'B1', hasWindow: false, videoCapable: false }
];
const prov = (id, first, last, homeDeskId) => ({
  id, firstName: first, lastName: last, name: `${first} ${last}`, homeDeskId,
  preferredNumberOfRooms: 1, primaryPreferredRoomId: null, secondPreferredRoomId: null,
  windowPreference: 'none', alternateDeskIds: [], alternateRoomCodes: [], hasOfficeOnFloor: false
});
const providers = [prov('p1', 'John', 'Roth', 'a'), prov('p2', 'Erin', 'Dahlen', 'b')];
const visit = (provider, over = {}) => ({ time: '8:00 AM', provider, status: 'Scheduled', icon: 'in-person', ...over });

describe('All Desk rows -> day entries', () => {
  it('matches a file name with credentials and a middle initial to the Providers tab', () => {
    const { rows } = visitsToRows([visit('Roth, John R, M.D.')]);
    const { dayEntries, unmatched } = deriveDayEntries(rows, providers);
    expect(unmatched).toHaveLength(0);
    expect(dayEntries[0].providerId).toBe('p1');
  });
  it('counts every row as a separate visit (no de-duplication)', () => {
    const { rows } = visitsToRows([visit('Roth, John R'), visit('Roth, John R'), visit('Roth, John R')]);
    expect(deriveDayEntries(rows, providers).dayEntries[0].patientCount).toBe(3);
  });
  it('a video row counts as a visit but not as in-person', () => {
    const { rows } = visitsToRows([visit('Roth, John R'), visit('Roth, John R', { icon: 'video' })]);
    const entry = deriveDayEntries(rows, providers).dayEntries[0];
    expect(entry.patientCount).toBe(2);
    expect(entry.inPersonPatientCount).toBe(1);
  });
  it('a provider who only has telephone visits is not working that day', () => {
    const { rows } = visitsToRows([visit('Roth, John R', { icon: 'phone' })]);
    expect(deriveDayEntries(rows, providers).dayEntries).toHaveLength(0);
  });
  it('a provider with only canceled visits is not working that day', () => {
    const { rows } = visitsToRows([visit('Roth, John R', { status: 'Canceled' })]);
    expect(deriveDayEntries(rows, providers).dayEntries).toHaveLength(0);
  });
  it('an AM-only and a PM-only visit make a FULL day', () => {
    const { rows } = visitsToRows([visit('Roth, John R'), visit('Roth, John R', { time: '2:00 PM' })]);
    expect(deriveDayEntries(rows, providers).dayEntries[0].session).toBe('FULL');
  });
  it('a name not on the Providers tab comes back unmatched, with no desk', () => {
    const { rows } = visitsToRows([visit('Nobody, Zed')]);
    const { unmatched } = deriveDayEntries(rows, providers);
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0].deskId).toBe(undefined);
  });
  it('a near-miss OCR name is corrected, then matches', () => {
    const named = [prov('p3', 'Ana', 'El Ters', 'a')];
    const { rows } = visitsToRows([visit('EI Ters, Ana')]);
    const fixed = correctProviderNames(rows, named, normalizeName).rows;
    expect(deriveDayEntries(fixed, named).unmatched).toHaveLength(0);
  });
});

describe('All Desk rows -> room assignment', () => {
  const run = (visits, provs = providers) => {
    const { rows } = visitsToRows(visits);
    const { dayEntries, unmatched } = deriveDayEntries(rows, provs);
    const placeable = unmatched.filter((r) => r.deskId); // same split App.jsx makes
    const { pseudoProviders, pseudoDayEntries } = buildUnmatchedProviderEntries(placeable, desks);
    return generateDailyAssignments({
      desks, rooms, providers: [...provs, ...pseudoProviders], dayEntries: [...dayEntries, ...pseudoDayEntries], date: '2026-12-08'
    });
  };

  it('puts each provider at their own home desk', () => {
    const { assignments } = run([visit('Roth, John R'), visit('Dahlen, Erin M')]);
    const byName = Object.fromEntries(assignments.map((a) => [a.providerId, a.roomSlots[0].deskId]));
    expect(byName.p1).toBe('a');
    expect(byName.p2).toBe('b');
  });
  it('gives no assignment to a name that is not on the Providers tab', () => {
    const { assignments } = run([visit('Roth, John R'), visit('Nobody, Zed')]);
    expect(assignments).toHaveLength(1);
    expect(assignments[0].providerId).toBe('p1');
  });
  it('produces no assignments at all from an all-phone / all-canceled file', () => {
    const { assignments } = run([visit('Roth, John R', { icon: 'phone' }), visit('Dahlen, Erin M', { status: 'No Show' })]);
    expect(assignments).toHaveLength(0);
  });
  it('gives two providers on the same desk two different rooms', () => {
    const two = [prov('p1', 'John', 'Roth', 'a'), prov('p4', 'Gary', 'Schwartz', 'a')];
    const { assignments } = run([visit('Roth, John R'), visit('Schwartz, Gary L')], two);
    const ids = assignments.map((a) => a.roomSlots[0].roomId);
    expect(new Set(ids).size).toBe(2);
  });
});
