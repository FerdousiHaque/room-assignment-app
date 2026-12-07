import React, { useEffect, useMemo, useState } from 'react';
import { desks as seedDesks, rooms as seedRooms, providers as seedProviders } from './data/seed.js';
import { generateDailyAssignments } from './logic/assignmentEngine.js';
import { deriveDayEntries, buildUnmatchedProviderEntries, normalizeName } from './logic/pdfParser.js';
import { ALL_DESKS_KEY, correctProviderNames } from './logic/allDeskRows.js';
import { downloadDeskAssignmentPdf } from './logic/pdfGenerator.js';
import DeskBoard from './components/DeskBoard.jsx';
import WarningList from './components/WarningList.jsx';
import UploadFlow from './components/UploadFlow.jsx';
import ProviderManager from './components/ProviderManager.jsx';
import RoomManager from './components/RoomManager.jsx';
import ProviderSummaryTable from './components/ProviderSummaryTable.jsx';
import LoginPage from './components/LoginPage.jsx';
import { subscribeAuth, logout } from './auth/auth.js';
import {
  subscribeProviders,
  subscribeRooms,
  subscribeDayRows,
  saveProviders,
  saveRooms,
  saveDayRows,
  deleteDayRows
} from './data/firestoreSync.js';

// Providers, rooms, and each day's uploaded schedule rows are backed by
// Firestore (src/data/firestoreSync.js) — every browser looking at this
// app sees the same live data. On first load ever, Firestore is seeded
// from src/data/seed.js; after that, seed.js is only a fallback shown
// instantly while the first Firestore snapshot is still loading.
// Desks stay static from seed.js — there's no UI for editing them.

// No date picker is shown (see request to remove it). `date` below still
// drives where uploads are stored in Firestore (today's date) and is the
// fallback used on export when a schedule's own date couldn't be read —
// but each desk's actual EXPORT uses the date printed on that desk's own
// uploaded PDF instead, via scheduleDatesByDesk (see handleDeskSubmit /
// handleSubmitAll / handleDownloadDesk below), so a schedule uploaded a day
// late (or early) still exports under the day it's actually for.
function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

// Hands control back to the browser for one tick so a state update that was
// just queued (e.g. a progress-bar percentage) actually paints before the
// next chunk of synchronous work runs — used by handleSubmitAll below so the
// progress bar's real, staged steps are visible rather than all landing in
// one uninterrupted block.
function nextTick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 'YYYY-MM-DD' -> the previous calendar day, same format. */
function previousDayIso(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// Rows from the combined "All desk" report carry no desk (the file has no desk
// column — each provider's desk comes from the Providers tab). So a name that
// isn't on the Providers tab can't be given a placeholder room: it has no desk
// to be placed on. Those rows are split off here and skipped (and listed in a
// warning), while rows from the per-desk files (which do have a deskId) keep
// their usual on-screen placeholder behavior.
function splitUnmatched(unmatched) {
  const placeable = [];
  const skipped = [];
  for (const row of unmatched) (row.deskId ? placeable : skipped).push(row);
  return { placeable, skippedNames: [...new Set(skipped.map((r) => (r.provider || '').trim()).filter(Boolean))] };
}

function MainApp({ role, onLogout }) {
  const isAdmin = role === 'admin';
  const [tab, setTab] = useState('assign'); // 'assign' | 'providers' | 'rooms'
  const [providers, setProvidersLocal] = useState(seedProviders);
  const [rooms, setRoomsLocal] = useState(seedRooms);
  const date = useMemo(() => todayIso(), []);

  // Each desk submits independently (see UploadFlow) — this holds whatever
  // rows that desk's most recent submission produced. A desk with no
  // submission yet simply isn't a key here. Re-submitting a desk replaces
  // only its own entry, and every other desk's data is untouched.
  // Synced through Firestore under today's date, so all three desks (and
  // anyone else with this app open) see the same combined upload state
  // live, without each browser needing its own re-upload.
  const [rowsByDesk, setRowsByDeskLocal] = useState({});
  const [firestoreStatus, setFirestoreStatus] = useState('connecting'); // 'connecting' | 'ok' | 'error'
  // deskId -> the date actually printed on that desk's most recently
  // submitted schedule PDF (ISO 'YYYY-MM-DD'), read off the page itself by
  // pdfParser.js/pdfOcrParser.js — e.g. "19 Desk A - 10/28/2026". This is
  // NOT the same as `date` below (which only drives where uploads are
  // stored in Firestore and stays "today"): this is what gets printed on,
  // and used to name, that desk's exported PDF, so the export reflects the
  // day the schedule is actually for rather than the day it was uploaded.
  // A desk with no successfully-detected date (or not submitted yet) has no
  // entry here, and its export falls back to `date`.
  const [scheduleDatesByDesk, setScheduleDatesByDesk] = useState({});

  useEffect(() => {
    const unsubProviders = subscribeProviders(seedProviders, (list) => {
      setProvidersLocal(list);
      setFirestoreStatus('ok');
    });
    const unsubRooms = subscribeRooms(seedRooms, (list) => setRoomsLocal(list));
    const unsubDay = subscribeDayRows(date, (rows) => setRowsByDeskLocal(rows));

    // An imported schedule is only ever for the day it was uploaded — once
    // a new day starts, yesterday's uploaded rows are wiped outright rather
    // than just left unread, so nothing from a prior day can ever be saved
    // over into, or re-surface on, today. Best-effort: this doc is already
    // scoped to its own date, so a failure here just leaves an old, unused
    // doc sitting in the database rather than causing any visible problem.
    deleteDayRows(previousDayIso(date)).catch((err) => {
      console.warn(`Could not clear yesterday's uploaded rows (non-fatal):`, err);
    });

    return () => {
      unsubProviders();
      unsubRooms();
      unsubDay();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);

  // Wrappers so every existing call site (ProviderManager/RoomManager's
  // onChange, handleDeskSubmit below) keeps its original "just call this
  // with the next array" signature — the Firestore write happens here,
  // and the onSnapshot listener above feeds the confirmed value back in.
  const setProviders = (next) => {
    setProvidersLocal(next);
    saveProviders(next).catch((err) => {
      console.error('Failed to save providers to Firestore:', err);
      setFirestoreStatus('error');
    });
  };
  const setRooms = (next) => {
    setRoomsLocal(next);
    saveRooms(next).catch((err) => {
      console.error('Failed to save rooms to Firestore:', err);
      setFirestoreStatus('error');
    });
  };

  const desks = seedDesks;
  const hasAnySubmission = Object.keys(rowsByDesk).length > 0;

  const combinedRows = useMemo(() => Object.values(rowsByDesk).flat(), [rowsByDesk]);

  // Recomputed live from whatever has been submitted so far — submitting
  // just one desk is enough to see that desk's assignments; submitting a
  // second desk adds to the same report rather than starting over.
  const { dayEntries, effectiveProviders, unmatchedNames, skippedNames } = useMemo(() => {
    if (combinedRows.length === 0) return { dayEntries: null, effectiveProviders: providers, unmatchedNames: [], skippedNames: [] };
    const { dayEntries: matchedEntries, unmatched } = deriveDayEntries(combinedRows, providers);
    const { placeable, skippedNames: skipped } = splitUnmatched(unmatched);
    const { pseudoProviders, pseudoDayEntries } = buildUnmatchedProviderEntries(placeable, desks);
    return {
      dayEntries: [...matchedEntries, ...pseudoDayEntries],
      effectiveProviders: [...providers, ...pseudoProviders],
      // Distinct raw names from the uploaded file that didn't match anyone
      // on the Providers tab — surfaced as a warning below so an empty-
      // looking report is traceable to a name mismatch instead of looking
      // like a silent bug. These rows still get placed on-screen (as
      // unlabeled fill-ins), just never in the Provider assignment report
      // or the exported PDF.
      unmatchedNames: [...new Set(placeable.map((r) => (r.provider || '').trim()).filter(Boolean))],
      skippedNames: skipped
    };
  }, [combinedRows, providers, desks]);

  // generateDailyAssignments also returns a `logs` narration array, but the
  // UI no longer surfaces it (the Logs box was removed per feedback) — it's
  // simply left unused here rather than pulled into a variable.
  const { assignments, warnings: engineWarnings } = useMemo(() => {
    if (!dayEntries) return { assignments: [], warnings: [], logs: [] };
    return generateDailyAssignments({ desks, rooms, providers: effectiveProviders, dayEntries, date });
  }, [dayEntries, effectiveProviders, rooms, date]);

  const warnings = useMemo(() => {
    const extra = [];
    if (skippedNames.length > 0) {
      extra.push(
        `${skippedNames.length} name(s) in the All desk schedule aren't on the Providers tab, so they were skipped (no desk to place them on): ${skippedNames.join(', ')}. Add them as providers (spelled as in the PDF) and re-submit if they should be included.`
      );
    }
    if (unmatchedNames.length === 0) return [...extra, ...engineWarnings];
    return [
      ...extra,
      `${unmatchedNames.length} name(s) from the uploaded schedule didn't match anyone on the Providers tab, so they're filling rooms on screen but are left OUT of the Provider assignment report and the exported PDF: ${unmatchedNames.join(', ')}. Add them as providers (spelled exactly as in the PDF) if they should be included.`,
      ...engineWarnings
    ];
  }, [unmatchedNames, skippedNames, engineWarnings]);

  // Real (non-pseudo) provider assignments only — this is what the
  // never-drop-provider report shows. Pseudo/unmatched-name entries are
  // excluded per the earlier "silent drop" requirement.
  const realAssignments = useMemo(
    () => assignments.filter((a) => !a.providerId.startsWith('unmatched-')),
    [assignments]
  );

  const handleDeskSubmit = (deskId, rows, scheduleDate) => {
    // A per-desk (Separate File) upload replaces any earlier All-desk upload,
    // so the same visits are never counted twice.
    const { [ALL_DESKS_KEY]: _dropped, ...rest } = rowsByDesk;
    const next = { ...rest, [deskId]: rows };
    setRowsByDeskLocal(next);
    if (scheduleDate) {
      setScheduleDatesByDesk((prev) => ({ ...prev, [deskId]: scheduleDate }));
    }
    saveDayRows(date, next).catch((err) => {
      console.error('Failed to save uploaded rows to Firestore:', err);
      setFirestoreStatus('error');
    });
  };

  // Runs the assignment engine scoped to ONE desk only — just that desk's
  // own rooms, and only the rows from that desk's own submitted file
  // (never another desk's rows). Passing a single-desk `desks` array to the
  // engine means a provider's alternateDeskIds can never resolve to a real
  // desk, so overflow is naturally impossible here — an unfilled slot comes
  // back "Not Found" instead of being sent to another desk. This is what
  // the per-desk Submit/Download flow uses; "Submit All" (below) is the
  // only path that considers alternate desks, since it's the only one with
  // every desk's data in hand at once.
  const buildDeskOnlyReport = (desk, deskRows) => {
    const deskOnlyRooms = rooms.filter((r) => r.deskId === desk.id);
    const { dayEntries: matchedEntries, unmatched } = deriveDayEntries(deskRows, providers);
    const { pseudoProviders, pseudoDayEntries } = buildUnmatchedProviderEntries(unmatched, [desk]);
    const { assignments: deskAssignments } = generateDailyAssignments({
      desks: [desk],
      rooms: deskOnlyRooms,
      providers: [...providers, ...pseudoProviders],
      dayEntries: [...matchedEntries, ...pseudoDayEntries],
      date
    });
    return {
      rooms: deskOnlyRooms,
      assignments: deskAssignments.filter((a) => !a.providerId.startsWith('unmatched-'))
    };
  };

  const handleDownloadDesk = (desk) => {
    // After an All desk upload every provider's desk comes from the Providers
    // tab, so a desk's PDF is cut from the combined run (alternate desks
    // honored) — the same data Submit All uses.
    if (rowsByDesk[ALL_DESKS_KEY]) {
      const exportDateAll = scheduleDatesByDesk[desk.id] || date;
      downloadDeskAssignmentPdf({ desk, date: exportDateAll, rooms, assignments: realAssignments, providers });
      return;
    }
    const { rooms: deskOnlyRooms, assignments: deskOnlyAssignments } = buildDeskOnlyReport(desk, rowsByDesk[desk.id] || []);
    // Prefer the date actually printed on this desk's uploaded schedule over
    // today's date, so the export (both its filename and the date printed
    // inside it) reflects the day the schedule is for, not the day it
    // happened to be uploaded. Falls back to today only if no date could be
    // read off the PDF at all (or nothing's been submitted for this desk).
    const exportDate = scheduleDatesByDesk[desk.id] || date;
    downloadDeskAssignmentPdf({ desk, date: exportDate, rooms: deskOnlyRooms, assignments: deskOnlyAssignments, providers });
  };

  // "Submit All": parses and saves all three desks' files in one shot, then
  // immediately generates and downloads all three desks' PDFs from that
  // SAME combined data — computed directly here rather than waiting for the
  // next render's useMemo, so the files reflect exactly what was just
  // submitted. Because every desk's rows are known at once, this is the one
  // path where a provider's alternateDeskIds are actually honored, so
  // overflow across desks comes out right (see handleDownloadDesk above for
  // why the plain per-desk Submit/Download never does this).
  //
  // Async, and reports real progress back to UploadFlow's progress bar via
  // `onProgress(pct, label)` as each actual step finishes — the room-
  // assignment engine run, then one call per desk's generated PDF — with a
  // `nextTick()` yield after each so that percentage actually paints before
  // the next chunk of work runs, rather than only ever being visible after
  // everything is already done.
  const handleSubmitAll = async (rowsByDeskForAll, scheduleDatesForAll, onProgress) => {
    const { [ALL_DESKS_KEY]: _dropped, ...rest } = rowsByDesk;
    const next = { ...rest, ...rowsByDeskForAll };
    setRowsByDeskLocal(next);
    if (scheduleDatesForAll) {
      setScheduleDatesByDesk((prev) => ({ ...prev, ...scheduleDatesForAll }));
    }
    saveDayRows(date, next).catch((err) => {
      console.error('Failed to save uploaded rows to Firestore:', err);
      setFirestoreStatus('error');
    });

    onProgress?.(65, 'Assigning rooms…');
    await nextTick();

    const combined = Object.values(next).flat();
    const { dayEntries: matchedEntries, unmatched } = deriveDayEntries(combined, providers);
    const { pseudoProviders, pseudoDayEntries } = buildUnmatchedProviderEntries(unmatched, desks);
    const { assignments: allAssignments } = generateDailyAssignments({
      desks,
      rooms,
      providers: [...providers, ...pseudoProviders],
      dayEntries: [...matchedEntries, ...pseudoDayEntries],
      date
    });
    const realAll = allAssignments.filter((a) => !a.providerId.startsWith('unmatched-'));

    onProgress?.(75, 'Rooms assigned — generating PDFs…');
    await nextTick();

    for (let i = 0; i < desks.length; i++) {
      const desk = desks[i];
      // Each desk's own export uses the date read off ITS OWN uploaded
      // schedule (just submitted, via scheduleDatesForAll — not yet reduced
      // into state at this point in the function, so read from the param
      // directly) rather than today's date. Falls back to whatever was
      // previously known for this desk, then today, if this file had no
      // readable date at all.
      const exportDate = (scheduleDatesForAll && scheduleDatesForAll[desk.id]) || scheduleDatesByDesk[desk.id] || date;
      downloadDeskAssignmentPdf({ desk, date: exportDate, rooms, assignments: realAll, providers });
      const pct = 75 + Math.round(((i + 1) / desks.length) * 15); // climbs 75 -> 90, one real step per desk PDF
      onProgress?.(Math.min(90, pct), `Generated ${desk.name}'s PDF (${i + 1}/${desks.length})…`);
      await nextTick();
    }
  };

  // "All desk" import: one combined file for every desk. Stored under the
  // single ALL_DESKS_KEY entry (Firestore forbids field names like __x__, so
  // it is a plain name), replacing anything uploaded per desk earlier. Same
  // output as Submit All: rooms assigned across all desks, then every desk's
  // PDF downloaded.
  const handleAllDeskSubmit = async (parsed, onProgress) => {
    onProgress?.(62, 'Matching providers…');
    await nextTick();
    const { rows, corrected } = correctProviderNames(parsed.rows, providers, normalizeName);
    const next = { [ALL_DESKS_KEY]: rows };
    setRowsByDeskLocal(next);
    const datesForAll = {};
    if (parsed.scheduleDate) desks.forEach((d) => { datesForAll[d.id] = parsed.scheduleDate; });
    setScheduleDatesByDesk(datesForAll);
    saveDayRows(date, next).catch((err) => {
      console.error('Failed to save uploaded rows to Firestore:', err);
      setFirestoreStatus('error');
    });

    onProgress?.(70, 'Assigning rooms…');
    await nextTick();
    const { dayEntries: matchedEntries, unmatched } = deriveDayEntries(rows, providers);
    const { placeable } = splitUnmatched(unmatched);
    const { pseudoProviders, pseudoDayEntries } = buildUnmatchedProviderEntries(placeable, desks);
    const { assignments: allAssignments } = generateDailyAssignments({
      desks,
      rooms,
      providers: [...providers, ...pseudoProviders],
      dayEntries: [...matchedEntries, ...pseudoDayEntries],
      date
    });
    const realAll = allAssignments.filter((a) => !a.providerId.startsWith('unmatched-'));

    onProgress?.(78, 'Rooms assigned — generating PDFs…');
    await nextTick();
    for (let i = 0; i < desks.length; i++) {
      const desk = desks[i];
      downloadDeskAssignmentPdf({ desk, date: datesForAll[desk.id] || date, rooms, assignments: realAll, providers });
      onProgress?.(Math.min(90, 78 + Math.round(((i + 1) / desks.length) * 12)), `Generated ${desk.name}'s PDF (${i + 1}/${desks.length})…`);
      await nextTick();
    }
    return {
      correctedCount: corrected,
      skippedNames: splitUnmatched(unmatched).skippedNames
    };
  };

  return (
    <div className="app">
      <header className="app-header">
        <span className={`role-badge ${isAdmin ? '' : 'team'}`}>{isAdmin ? 'Admin' : 'Team member'}</span>
        <h1>Room Assignments</h1>
        {firestoreStatus === 'error' && (
          <p className="firestore-status firestore-status-error">
            Couldn't save the last change to the shared database — it's only on this screen right now. Check your connection and try again.
          </p>
        )}
        <nav className="tabs">
          <button className={tab === 'assign' ? 'active' : ''} onClick={() => setTab('assign')}>Assign rooms</button>
          <button className={tab === 'providers' ? 'active' : ''} onClick={() => setTab('providers')}>Providers</button>
          <button className={tab === 'rooms' ? 'active' : ''} onClick={() => setTab('rooms')}>Rooms</button>
        </nav>
      </header>

      {tab === 'providers' && (
        <ProviderManager providers={providers} desks={desks} rooms={rooms} onChange={setProviders} readOnly={!isAdmin} />
      )}

      {tab === 'rooms' && (
        <RoomManager rooms={rooms} desks={desks} onChange={setRooms} readOnly={!isAdmin} />
      )}

      {tab === 'assign' && (
        <>
          <UploadFlow desks={desks} onDeskSubmit={handleDeskSubmit} onSubmitAll={handleSubmitAll} onAllDeskSubmit={handleAllDeskSubmit} />

          {warnings.length > 0 && <WarningList warnings={warnings} />}

          {hasAnySubmission && (
            <>
              <ProviderSummaryTable assignments={realAssignments} rooms={rooms} desks={desks} />

              <div className="desk-grid">
                {desks.map((desk) => (
                  <DeskBoard
                    key={desk.id}
                    desk={desk}
                    // Live in-app board only shows the assignable exam-room
                    // pool — office/utility rooms are never part of daily
                    // occupancy, they only appear on the static floor-map
                    // PDF export (see pdfGenerator.js).
                    rooms={rooms.filter((r) => r.deskId === desk.id && (!r.kind || r.kind === 'exam'))}
                    assignments={assignments}
                    onDownload={() => handleDownloadDesk(desk)}
                  />
                ))}
              </div>
            </>
          )}
        </>
      )}

      <footer className="app-footer">
        <button type="button" className="logout-btn" onClick={onLogout}>Log out</button>
      </footer>
    </div>
  );
}

export default function App() {
  const [role, setRole] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  useEffect(
    () =>
      subscribeAuth((_user, r) => {
        setRole(r);
        setAuthReady(true);
      }),
    []
  );
  if (!authReady) return <div className="login-wrap"><p style={{ color: '#fff' }}>Loading…</p></div>;
  if (!role) return <LoginPage />;
  return <MainApp role={role} onLogout={logout} />;
}
