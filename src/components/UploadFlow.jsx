import React, { useEffect, useRef, useState } from 'react';
import { parseDeskScheduleFileAuto } from '../logic/pdfParser.js';
import { parseAllDeskScheduleFile } from '../logic/pdfAllDeskParser.js';

/**
 * Each desk gets its own independent file input + Submit button — there is
 * no shared/global submit step. Submitting a desk parses only that desk's
 * file and reports just that desk's rows AND the date printed on the
 * schedule itself up to the parent via onDeskSubmit(deskId, rows,
 * scheduleDate); the parent merges it into whatever the other desks have
 * already submitted. Every desk's button stays usable at all times, so a
 * desk can be re-uploaded and re-submitted on its own (e.g. a corrected
 * PDF) without touching the other two desks' data.
 *
 * A single desk's own Submit/Download never considers another desk's rooms
 * (see App.jsx's buildDeskOnlyReport) — only "Submit All" below does, since
 * it's the only path with every desk's file in hand at once, so it's the
 * only one that can work out real cross-desk overflow correctly.
 */
export default function UploadFlow({ desks, onDeskSubmit, onSubmitAll, onAllDeskSubmit }) {
  // Off = the new single "All desk" file import; on = the original one-file-per-desk
  // import below. Deliberately not remembered: it is off every time the page loads.
  const [separateFile, setSeparateFile] = useState(false);
  const [allDeskFile, setAllDeskFile] = useState(null);
  const [allDeskSummary, setAllDeskSummary] = useState(null);
  const [allDeskError, setAllDeskError] = useState(null);
  const [pendingFiles, setPendingFiles] = useState({}); // deskId -> File
  const [submittedByDesk, setSubmittedByDesk] = useState({}); // deskId -> { fileName, rowCount }
  const [errorsByDesk, setErrorsByDesk] = useState({}); // deskId -> string
  const [submittingDeskId, setSubmittingDeskId] = useState(null); // a single desk id, or 'all'
  const [allError, setAllError] = useState(null);
  // Progress bar shown above "Submit All": null until the first Submit
  // (desk or Submit All) is clicked. Once shown, it does NOT auto-hide when
  // processing finishes — it settles into a done/error state and stays on
  // screen as a record that a submit happened, until the page is reloaded
  // (there's nothing to persist across a refresh; it's plain component state).
  const [progress, setProgress] = useState(null); // { status: 'processing'|'done'|'error', label: string, pct: number } | null
  const rampRef = useRef(null);

  // Used only by a single desk's own Submit (handleSubmitDesk) — that flow
  // has just one real event to report (the parse finishing), so there's
  // nothing to stage it against. It climbs toward 90% in slowing steps
  // while the parse is actually running, then jumps straight to 100% the
  // moment it really finishes — never claiming "done" early. "Submit All"
  // (handleSubmitAll below) no longer uses this at all: it has real,
  // individually-awaited steps to report (each desk's import, then each
  // step the parent finishes), so every percentage there comes from an
  // actual completed unit of work instead.
  const startProgress = (label) => {
    if (rampRef.current) clearInterval(rampRef.current);
    setProgress({ status: 'processing', label, pct: 0 });
    rampRef.current = setInterval(() => {
      setProgress((prev) => {
        if (!prev || prev.status !== 'processing') return prev;
        const remaining = 90 - prev.pct;
        const next = Math.min(90, prev.pct + Math.max(1, Math.round(remaining * 0.18)));
        return { ...prev, pct: next };
      });
    }, 140);
  };

  const finishProgress = (status, label) => {
    if (rampRef.current) {
      clearInterval(rampRef.current);
      rampRef.current = null;
    }
    setProgress((prev) => ({ status, label, pct: status === 'error' ? (prev ? prev.pct : 0) : 100 }));
  };

  useEffect(() => () => {
    if (rampRef.current) clearInterval(rampRef.current);
  }, []);

  const handleFileChange = (deskId, file) => {
    setPendingFiles((prev) => ({ ...prev, [deskId]: file }));
    setErrorsByDesk((prev) => ({ ...prev, [deskId]: null }));
    setAllError(null);
  };

  const parseDeskFile = async (desk, file) => {
    // Tries the fast text-layer read first, and automatically falls back
    // to OCR + icon classification if the PDF has no text layer at all
    // (real Epic "Print to PDF" exports are like this) — see
    // pdfParser.js's parseDeskScheduleFileAuto. The OCR path is slower
    // (rendering + OCR-ing every page), so this can take a while longer
    // for those files; the button already shows "Processing…" either way.
    // scheduleDate is the date actually printed on the schedule itself
    // (e.g. "19 Desk A - 10/28/2026"), not today's date — the export uses
    // it instead of assuming the upload happened on the day it's for.
    const { rows, scheduleDate } = await parseDeskScheduleFileAuto(file, desk.id);
    if (rows.length === 0) {
      throw new Error('No rows were extracted from that PDF, even after trying OCR. Its layout may not match what this parser expects — check the header/column names and icon column line up with pdfParser.js / pdfOcrParser.js.');
    }
    return { rows, scheduleDate };
  };

  const handleSubmitDesk = async (desk) => {
    const file = pendingFiles[desk.id];
    if (!file) return;
    setErrorsByDesk((prev) => ({ ...prev, [desk.id]: null }));
    setSubmittingDeskId(desk.id);
    startProgress(`Processing ${desk.name}…`);
    try {
      const { rows, scheduleDate } = await parseDeskFile(desk, file);
      setSubmittedByDesk((prev) => ({ ...prev, [desk.id]: { fileName: file.name, rowCount: rows.length, scheduleDate } }));
      onDeskSubmit(desk.id, rows, scheduleDate);
      finishProgress('done', `${desk.name} submitted`);
    } catch (err) {
      setErrorsByDesk((prev) => ({ ...prev, [desk.id]: `Couldn't read that PDF: ${err.message}` }));
      finishProgress('error', `${desk.name} failed to submit`);
    } finally {
      setSubmittingDeskId(null);
    }
  };

  const allFilesReady = desks.every((d) => pendingFiles[d.id]);

  const handleSubmitAll = async () => {
    if (!allFilesReady) return;
    setAllError(null);
    setErrorsByDesk({});
    setSubmittingDeskId('all');
    // No simulated ramp for this flow at all — every percentage below comes
    // from an actual finished step, so the bar never claims progress it
    // hasn't made:
    //   0-90%, in real 20%-per-desk jumps, as each desk's file is actually
    //   imported (Stage 1, below) — then real jumps reported back by the
    //   parent (Stage 2) as it actually finishes assigning rooms and then
    //   generating each desk's PDF, capped at 90% until truly done — then a
    //   final jump straight to 100% only once everything has genuinely
    //   completed.
    if (rampRef.current) {
      clearInterval(rampRef.current);
      rampRef.current = null;
    }
    setProgress({ status: 'processing', label: 'Importing desk files…', pct: 0 });
    try {
      // Stage 1 — parse every desk's file before reporting anything up (a
      // combined, cross-desk report only makes sense once every desk's data
      // is available together, so one bad file aborts the whole batch
      // rather than submitting a partial set), but each desk's own parse
      // still earns its own real, individually-awaited 20% jump the moment
      // IT resolves, even though they're all running concurrently.
      let completedDesks = 0;
      const rowsByDeskEntries = await Promise.all(
        desks.map(async (desk) => {
          const result = await parseDeskFile(desk, pendingFiles[desk.id]);
          completedDesks += 1;
          const pct = Math.min(90, completedDesks * 20);
          setProgress((prev) =>
            prev && prev.status === 'processing'
              ? { ...prev, pct: Math.max(prev.pct, pct), label: `Imported ${completedDesks} of ${desks.length} desk files…` }
              : prev
          );
          return [desk, result];
        })
      );
      const rowsByDeskForAll = {};
      const scheduleDatesByDesk = {};
      const nextSubmitted = {};
      for (const [desk, { rows, scheduleDate }] of rowsByDeskEntries) {
        rowsByDeskForAll[desk.id] = rows;
        scheduleDatesByDesk[desk.id] = scheduleDate;
        nextSubmitted[desk.id] = { fileName: pendingFiles[desk.id].name, rowCount: rows.length, scheduleDate };
      }
      setSubmittedByDesk((prev) => ({ ...prev, ...nextSubmitted }));

      // Stage 2 — room assignment + per-desk PDF generation, reported back
      // by the parent as each real step of that work actually completes.
      await onSubmitAll(rowsByDeskForAll, scheduleDatesByDesk, (pct, label) => {
        setProgress((prev) =>
          prev && prev.status === 'processing' ? { ...prev, pct: Math.max(prev.pct, Math.min(90, pct)), label } : prev
        );
      });
      finishProgress('done', 'All desks submitted');
    } catch (err) {
      setAllError(`Couldn't process all three files: ${err.message}`);
      finishProgress('error', 'Submit All failed');
    } finally {
      setSubmittingDeskId(null);
    }
  };

  const handleSubmitAllDesk = async () => {
    if (!allDeskFile) return;
    setAllDeskError(null);
    setAllDeskSummary(null);
    setSubmittingDeskId('all');
    if (rampRef.current) {
      clearInterval(rampRef.current);
      rampRef.current = null;
    }
    setProgress({ status: 'processing', label: 'Reading the schedule…', pct: 0 });
    try {
      // Stage 1 — OCR every page (0–60%, one real step per page).
      const parsed = await parseAllDeskScheduleFile(allDeskFile, (done, total) => {
        const pct = Math.round((done / total) * 60);
        setProgress((prev) =>
          prev && prev.status === 'processing' ? { ...prev, pct: Math.max(prev.pct, pct), label: `Read page ${done} of ${total}…` } : prev
        );
      });
      if (parsed.rows.length === 0) {
        throw new Error('No visits could be read from that PDF. It may not be the combined all-desk report.');
      }
      // Stage 2 — the parent assigns rooms and builds every desk's PDF.
      const result = await onAllDeskSubmit(parsed, (pct, label) => {
        setProgress((prev) =>
          prev && prev.status === 'processing' ? { ...prev, pct: Math.max(prev.pct, Math.min(90, pct)), label } : prev
        );
      });
      setAllDeskSummary({ fileName: allDeskFile.name, ...parsed, ...result });
      finishProgress('done', 'All desks submitted');
    } catch (err) {
      setAllDeskError(`Couldn't process that file: ${err.message}`);
      finishProgress('error', 'Submit failed');
    } finally {
      setSubmittingDeskId(null);
    }
  };

  const isProcessingAll = submittingDeskId === 'all';
  const busy = submittingDeskId !== null;

  const progressBar = progress && (
    <div className={`upload-progress upload-progress-${progress.status}`} role="status">
      <span className="upload-progress-text">{progress.label}</span>
      <div className="upload-progress-row">
        <div className="upload-progress-track">
          <div className="upload-progress-fill" style={{ width: `${progress.pct}%` }} />
        </div>
        <span className="upload-progress-pct">
          {progress.status === 'error' ? 'Failed' : `${progress.pct}%`}
        </span>
      </div>
    </div>
  );

  const summary = allDeskSummary;
  const mismatch = summary && summary.expectedTotal != null && summary.detectedTotal !== summary.expectedTotal;

  return (
    <section className="upload-flow">
      <div className="upload-flow-head">
        <h2>Upload desk schedules</h2>
        <label className="toggle-switch">
          <span className="toggle-label">Separate File</span>
          <input
            type="checkbox"
            role="switch"
            checked={separateFile}
            onChange={(e) => {
              setSeparateFile(e.target.checked);
              setProgress(null);
            }}
            disabled={busy}
          />
          <span className="toggle-track" aria-hidden="true"><span className="toggle-thumb" /></span>
        </label>
      </div>

      {!separateFile ? (
        <>
          <p className="upload-hint">
            One combined schedule file for every desk. Each provider is placed using the desk set on
            the Providers tab. The report holds no patient information, and none is read or saved.
          </p>
          <div className={`upload-desk-row ${summary ? 'done' : ''}`}>
            <div className="upload-desk-row-main">
              <span className="upload-desk-name">All desk</span>
              <input
                type="file"
                accept="application/pdf"
                onChange={(e) => {
                  setAllDeskFile(e.target.files?.[0] || null);
                  setAllDeskError(null);
                }}
              />
              <button type="button" className="submit-button" onClick={handleSubmitAllDesk} disabled={!allDeskFile || busy}>
                {isProcessingAll ? 'Processing…' : summary ? 'Re-submit' : 'Submit'}
              </button>
            </div>
            {summary && (
              <span className="upload-file">
                Loaded {summary.fileName}: {summary.rows.length} visits used
                {summary.expectedTotal != null ? ` (${summary.detectedTotal} of ${summary.expectedTotal} rows read)` : ''}
                {summary.phoneCount ? `, ${summary.phoneCount} telephone ignored` : ''}
                {Object.keys(summary.skippedByStatus).length
                  ? `, skipped by status: ${Object.entries(summary.skippedByStatus).map(([k, v]) => `${k} ${v}`).join(', ')}`
                  : ''}
                {summary.scheduleDate
                  ? `. Schedule date: ${summary.scheduleDate}`
                  : '. No date found on the schedule; the export will fall back to today’s date'}
              </span>
            )}
            {mismatch && (
              <p className="upload-error">
                The report says it has {summary.expectedTotal} visits but {summary.detectedTotal} were read. Check the scan and re-submit.
              </p>
            )}
            {summary && summary.unknownIconCount > 0 && (
              <p className="upload-error">
                {summary.unknownIconCount} visit(s) had an unreadable visit-type icon and were counted as in-person.
              </p>
            )}
            {allDeskError && <p className="upload-error">{allDeskError}</p>}
          </div>
          {progressBar}
        </>
      ) : (
        <>
      <p className="upload-hint">
        Each desk submits independently — column order doesn't matter, and re-submitting a desk
        (e.g. a corrected file) only updates that desk's data. A desk's own Submit/Download only
        ever uses that desk's own rooms and file — it never sends anyone to another desk.
      </p>

      <div className="upload-desk-rows">
        {desks.map((desk) => {
          const submitted = submittedByDesk[desk.id];
          const isProcessing = submittingDeskId === desk.id;
          return (
            <div key={desk.id} className={`upload-desk-row ${submitted ? 'done' : ''}`}>
              <div className="upload-desk-row-main">
                <span className="upload-desk-name">{desk.name}</span>
                <input
                  type="file"
                  accept="application/pdf"
                  onChange={(e) => handleFileChange(desk.id, e.target.files?.[0] || null)}
                />
                <button
                  type="button"
                  className="submit-button"
                  onClick={() => handleSubmitDesk(desk)}
                  disabled={!pendingFiles[desk.id] || isProcessing || isProcessingAll}
                >
                  {isProcessing ? 'Processing…' : submitted ? 'Re-submit' : 'Submit'}
                </button>
              </div>
              {submitted && (
                <span className="upload-file">
                  Loaded {submitted.fileName} ({submitted.rowCount} rows)
                  {submitted.scheduleDate
                    ? ` — schedule date: ${submitted.scheduleDate}`
                    : ' — no date found on the schedule itself; the export will fall back to today’s date'}
                </span>
              )}
              {errorsByDesk[desk.id] && <p className="upload-error">{errorsByDesk[desk.id]}</p>}
            </div>
          );
        })}
      </div>

      {progressBar}

      <div className="upload-submit-all-row">
        <button
          type="button"
          className="submit-button submit-all-button"
          onClick={handleSubmitAll}
          disabled={!allFilesReady || isProcessingAll || submittingDeskId !== null}
        >
          {isProcessingAll ? 'Processing all…' : 'Submit All'}
        </button>
        <span className="upload-hint">
          Choose a file for all three desks first, then Submit All processes them together and
          downloads all three desks' PDFs at once — the only way overflow to an alternate desk
          gets calculated correctly, since it needs every desk's data at the same time.
        </span>
        {allError && <p className="upload-error">{allError}</p>}
      </div>
        </>
      )}
    </section>
  );
}
