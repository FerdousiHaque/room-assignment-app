import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import UploadFlow from '../UploadFlow.jsx';

const desks = [{ id: 'd1', name: 'Desk A' }, { id: 'd2', name: 'Desk B' }];
const html = () =>
  renderToStaticMarkup(<UploadFlow desks={desks} onDeskSubmit={() => {}} onSubmitAll={() => {}} onAllDeskSubmit={() => {}} />);

describe('home page: Separate File toggle and All Desk import', () => {
  it('shows the Separate File toggle, switched off on load', () => {
    const out = html();
    expect(out).toContain('Separate File');
    expect(out).toContain('role="switch"');
    expect(out).not.toContain('checked');
  });
  it('shows the All Desk label (exact capitalization) with a file picker and Submit button', () => {
    const out = html();
    expect(out).toContain('>All Desk<');
    expect(out).not.toContain('>All desk<');
    expect(out).toContain('type="file"');
    expect(out).toContain('>Submit<');
  });
  it('does not show the removed patient-information sentence', () => {
    expect(html()).not.toContain('holds no patient information');
  });
  it('keeps the heading "Upload desk schedules"', () => {
    expect(html()).toContain('Upload desk schedules');
  });
  it('does not show the per-desk rows while the toggle is off', () => {
    const out = html();
    expect(out).not.toContain('Each desk submits independently');
    expect(out).not.toContain('Desk A');
  });
  it('Submit starts disabled until a file is chosen', () => {
    expect(html()).toContain('disabled');
  });
});
