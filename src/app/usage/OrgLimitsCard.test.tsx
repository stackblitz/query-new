// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { OrgLimitsCard } from './OrgLimitsCard';

/** The Usage page's read-only view of the org's limits and its usage against them. */

afterEach(cleanup);

const row = (label: string) => screen.getByText(label).closest('li')?.textContent;

describe('OrgLimitsCard', () => {
  it('shows usage against each limit, and which are reached', () => {
    render(
      <OrgLimitsCard
        status={{
          limits: { maxConcurrentRuns: 5, maxRunsPerHour: 60, dailyLlmTokens: 50_000_000, monthlyLlmTokens: 900_000_000 },
          usage: { activeRuns: 2, runsLastHour: 60, llmTokensLast24h: 1_234_567, llmTokensThisMonth: 900_000_001 },
          platformBound: [],
        }}
        warehouse={{
          limits: { warehouseQueriesPerHour: 1_000, warehouseQuerySecondsPerDay: 14_400, warehouseQuerySecondsPerMonth: 360_000 },
          usage: { queriesLastHour: 1_000, querySecondsLast24h: 3_600, querySecondsThisMonth: 72_000 },
          platformBound: [],
        }}
      />,
    );
    expect(row('Analyses running or queued')).toBe('Analyses running or queued2 of 5');
    expect(row('Analyses started in the last hour')).toBe('Analyses started in the last hour60 of 60 (limit reached)');
    expect(row('LLM tokens in the last 24 hours')).toBe('LLM tokens in the last 24 hours1,234,567 of 50,000,000');
    expect(row('Warehouse queries in the last hour')).toBe('Warehouse queries in the last hour1,000 of 1,000 (limit reached)');
    expect(row('Warehouse query seconds in the last 24 hours')).toBe('Warehouse query seconds in the last 24 hours3,600 of 14,400');
    // Month to date against each monthly budget.
    expect(row('LLM tokens this month (UTC)')).toBe('LLM tokens this month (UTC)900,000,001 of 900,000,000 (limit reached)');
    expect(row('Warehouse query seconds this month (UTC)')).toBe('Warehouse query seconds this month (UTC)72,000 of 360,000');
  });

  it('shows the warehouse counters as unavailable on their own when only they could not be read', () => {
    render(
      <OrgLimitsCard
        status={{ limits: { maxConcurrentRuns: 5, maxRunsPerHour: 60, dailyLlmTokens: 50_000_000, monthlyLlmTokens: null }, usage: { activeRuns: 0, runsLastHour: 0, llmTokensLast24h: 0 }, platformBound: [] }}
        warehouse={null}
      />,
    );
    expect(row('Analyses running or queued')).toBe('Analyses running or queued0 of 5');
    expect(row('Warehouse queries in the last hour')).toBe('Warehouse queries in the last hourUnavailable (see server logs)');
  });

  it("says when there is no limit (the deployment's org by default)", () => {
    render(
      <OrgLimitsCard
        status={{
          limits: { maxConcurrentRuns: null, maxRunsPerHour: null, dailyLlmTokens: null, monthlyLlmTokens: null },
          usage: { activeRuns: 1, runsLastHour: 9, llmTokensLast24h: 0, llmTokensThisMonth: 12_345 },
          platformBound: [],
        }}
        warehouse={{
          limits: { warehouseQueriesPerHour: null, warehouseQuerySecondsPerDay: null, warehouseQuerySecondsPerMonth: null },
          usage: { queriesLastHour: 250, querySecondsLast24h: 90, querySecondsThisMonth: 4_000 },
          platformBound: [],
        }}
      />,
    );
    expect(row('Analyses running or queued')).toBe('Analyses running or queued1 (no limit)');
    expect(row('LLM tokens this month (UTC)')).toBe('LLM tokens this month (UTC)12,345 (no limit)');
    expect(row('Warehouse query seconds this month (UTC)')).toBe('Warehouse query seconds this month (UTC)4,000 (no limit)');
    expect(row('Warehouse queries in the last hour')).toBe('Warehouse queries in the last hour250 (no limit)');
    expect(screen.queryByText(/limit reached/)).toBeNull();
  });

  it('marks the limits a platform override sets', () => {
    render(
      <OrgLimitsCard
        status={{
          limits: { maxConcurrentRuns: 20, maxRunsPerHour: 60, dailyLlmTokens: 50_000_000, monthlyLlmTokens: 1_000_000 },
          usage: { activeRuns: 20, runsLastHour: 0, llmTokensLast24h: 0, llmTokensThisMonth: 1_000_000 },
          platformBound: ['maxConcurrentRuns', 'monthlyLlmTokens'],
        }}
        warehouse={{
          limits: { warehouseQueriesPerHour: 100, warehouseQuerySecondsPerDay: 14_400, warehouseQuerySecondsPerMonth: 7_200 },
          usage: { queriesLastHour: 5, querySecondsLast24h: 0, querySecondsThisMonth: 60 },
          platformBound: ['warehouseQueriesPerHour', 'warehouseQuerySecondsPerMonth'],
        }}
      />,
    );
    expect(row('Analyses running or queued')).toBe('Analyses running or queued20 of 20 (set by the platform) (limit reached)');
    expect(row('Analyses started in the last hour')).toBe('Analyses started in the last hour0 of 60');
    expect(row('Warehouse queries in the last hour')).toBe('Warehouse queries in the last hour5 of 100 (set by the platform)');
    expect(row('LLM tokens this month (UTC)')).toBe('LLM tokens this month (UTC)1,000,000 of 1,000,000 (set by the platform) (limit reached)');
    expect(row('Warehouse query seconds this month (UTC)')).toBe('Warehouse query seconds this month (UTC)60 of 7,200 (set by the platform)');
  });

  it('says the status is unavailable when it could not be read', () => {
    render(<OrgLimitsCard status={null} warehouse={null} />);
    expect(screen.getByText('Unavailable (see server logs)')).toBeTruthy();
  });
});
