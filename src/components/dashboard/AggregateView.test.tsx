// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { AggregateView } from './AggregateView';

describe('AggregateView', () => {
  afterEach(cleanup);

  // Refresh stores SQL NULL (SUM over an empty window) as null.
  it('shows a figure whose SQL returned NULL as "—", like KPICard, not "null"', () => {
    render(<AggregateView aggregate={{ label: 'Total ARR', values: { ARR: null } }} />);
    expect(screen.getByText('—')).toBeTruthy();
    expect(screen.queryByText(/null/)).toBeNull();
    expect(screen.getByText('Total ARR')).toBeTruthy();
  });

  it('shows an empty-string figure as "—", not "0"', () => {
    const { container } = render(<AggregateView aggregate={{ label: 'Rate', values: { A: '', B: 0.5 } }} />);
    expect(container.textContent).toContain('—');
    expect(container.textContent).not.toMatch(/(^|[^.\d])0(?![.\d])/);
    expect(screen.getByText('0.5')).toBeTruthy();
  });

  // Plain centring pushes the first figures above a short widget's scroll origin.
  it('keeps the first figures reachable when they outgrow the widget', () => {
    const { container } = render(<AggregateView aggregate={{ label: 'Totals', values: { A: 1, B: 2, C: 3, D: 4 } }} />);
    const scroller = container.firstChild as HTMLElement;
    expect(scroller.className).not.toContain('justify-center-safe');
    expect((scroller.firstChild as HTMLElement).className).toContain('m-auto');
  });

  it('keeps the suffix off an empty figure but formats the others', () => {
    const { container } = render(<AggregateView aggregate={{ label: 'Rates', suffix: '%', values: { Paid: 12.345, Free: null } }} />);
    expect(container.textContent).toContain('12.35%');
    expect(container.textContent).toContain('—');
    expect(container.textContent).not.toContain('—%');
  });
});
