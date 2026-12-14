import { beforeEach, describe, expect, it, vi } from 'vitest';

const executeCreatePaper = vi.fn();
const executeSaveChatAsPaper = vi.fn();
vi.mock('../tools/paper', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/paper')>()),
  executeCreatePaper: (...args: unknown[]) => executeCreatePaper(...args),
}));
vi.mock('../tools/paper-from-chat', () => ({ executeSaveChatAsPaper: (...args: unknown[]) => executeSaveChatAsPaper(...args) }));

import { paperConnector } from './paper';
import type { ConnectorContext } from './types';

/** The paper connector hands the run's impersonating admin to the paper tools, so their audit rows name them. */

const ctx = { userId: 'member-1', actingUserId: 'admin-1', orgId: 'org-1', sessionId: 's-1', runId: 'r-1' } as unknown as ConnectorContext;

beforeEach(() => {
  executeCreatePaper.mockReset().mockResolvedValue({ paper_id: 'p-1' });
  executeSaveChatAsPaper.mockReset().mockResolvedValue({ paper_id: 'p-2' });
});

describe('paperConnector', () => {
  it.each([
    ['create_paper', executeCreatePaper],
    ['save_chat_as_paper', executeSaveChatAsPaper],
  ] as const)('passes the impersonating admin to %s', async (tool, fn) => {
    await paperConnector.execute(tool, {}, ctx);
    expect(fn).toHaveBeenCalledWith({}, expect.objectContaining({ userId: 'member-1', actingUserId: 'admin-1' }));
  });

  it('passes no acting user when nobody is impersonating', async () => {
    await paperConnector.execute('create_paper', {}, { ...ctx, actingUserId: undefined });
    expect(executeCreatePaper.mock.calls[0][1].actingUserId).toBeUndefined();
  });
});
