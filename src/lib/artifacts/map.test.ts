import { describe, expect, it } from 'vitest';
import { mapArtifact } from './map';

const ROW = {
  id: 'a1',
  sessionId: 's1',
  messageId: 'm1',
  type: 'chart',
  title: 'ARR',
  data: { type: 'bar' as const, data: [], xAxis: 'MONTH', yAxis: 'ARR' },
  query: 'SELECT 1',
  queryParams: { limit: 500 },
  createdAt: new Date('2026-01-15T12:00:00Z'),
};

describe('mapArtifact', () => {
  // The SQL panel names the database behind the query.
  it("carries the connection the artifact's SQL ran on, null when none was recorded", () => {
    expect(mapArtifact({ ...ROW, connectionId: 'finance' })).toMatchObject({ query: 'SELECT 1', connection_id: 'finance' });
    expect(mapArtifact({ ...ROW, connectionId: null }).connection_id).toBeNull();
  });
});
