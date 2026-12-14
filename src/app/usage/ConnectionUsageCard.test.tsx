// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ConnectionUsageCard } from './ConnectionUsageCard';

/** The Usage page's warehouse usage per connection. */

afterEach(cleanup);

const row = (connectionId: string) => screen.getByRole('rowheader', { name: connectionId }).closest('tr')?.textContent;

describe('ConnectionUsageCard', () => {
  it("shows each connection's queries, query time and bytes, bytes only where the engine reported them", () => {
    render(
      <ConnectionUsageCard
        rows={[
          { connectionId: 'finance', queries: 2_310, failed: 4, durationMs: 98_050, bytesProcessed: 5 * 1024 ** 3 },
          { connectionId: 'app_db', queries: 12, failed: 0, durationMs: 400, bytesProcessed: null },
        ]}
      />,
    );
    expect(row('finance')).toBe('finance2,31098.1 s5 GB');
    expect(row('app_db')).toBe('app_db120.4 s—');
  });

  it('says when there was no usage, or it could not be read', () => {
    render(<ConnectionUsageCard rows={[]} />);
    expect(screen.getByText('No warehouse queries in the last 30 days')).toBeTruthy();
    cleanup();
    render(<ConnectionUsageCard rows={null} />);
    expect(screen.getByText('Unavailable (see server logs)')).toBeTruthy();
  });
});
