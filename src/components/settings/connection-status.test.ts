import { describe, expect, it } from 'vitest';
import { connectionStatus, failingLine, type ConnectionStateJson } from './connection-status';

const state = (over: { lastTest?: ConnectionStateJson['lastTest']; failingSince?: string | null; lastQueryError?: string | null }): ConnectionStateJson => ({
  lastTest: over.lastTest ?? null,
  health: { failingSince: over.failingSince ?? null, lastQueryError: over.lastQueryError ?? null },
});

const test = (at: string, ok: boolean, error: string | null = null) => ({ at, ok, latencyMs: 120, error });

describe('connectionStatus', () => {
  it('says disabled first, whatever the state', () => {
    expect(connectionStatus(false, state({ lastTest: test('2026-11-23T10:00:00Z', true) })).kind).toBe('disabled');
  });

  it('says unknown without a state, and not tested without a test', () => {
    expect(connectionStatus(true, null)).toEqual({ kind: 'unknown', text: 'Status unknown' });
    expect(connectionStatus(true, state({}))).toEqual({ kind: 'untested', text: 'Not tested' });
  });

  it('uses the last test', () => {
    expect(connectionStatus(true, state({ lastTest: test('2026-11-23T10:00:00Z', true) }))).toEqual({ kind: 'connected', text: 'Connected' });
    const failed = connectionStatus(true, state({ lastTest: test('2026-11-23T10:00:00Z', false, 'Sign in: password authentication failed') }));
    expect(failed.kind).toBe('test-failed');
    expect(failed.text).toMatch(/^Last test failed /);
    expect(failed.detail).toBe('Sign in: password authentication failed');
  });

  it('says failing while queries fail, unless a test passed since', () => {
    const failing = connectionStatus(true, state({ lastTest: test('2026-11-23T08:00:00Z', true), failingSince: '2026-11-23T09:12:00Z', lastQueryError: 'key revoked' }));
    expect(failing.kind).toBe('failing');
    expect(failing.text).toMatch(/^Failing since /);
    expect(failing.detail).toBe('key revoked');
    expect(connectionStatus(true, state({ lastTest: test('2026-11-23T10:00:00Z', true), failingSince: '2026-11-23T09:12:00Z' })).kind).toBe('connected');
  });
});

describe('failingLine', () => {
  it("words a failing connection as the admins' notice does", () => {
    const at = '2026-11-23T09:12:00Z';
    const when = new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric' });
    expect(failingLine('Marketing', 'BigQuery', at, 'auth invalid_grant')).toBe(`Marketing (BigQuery) failing since ${when}: credentials rejected (auth invalid_grant)`);
    expect(failingLine('Marketing', 'BigQuery', at, null)).toBe(`Marketing (BigQuery) failing since ${when}: unknown error`);
  });
});
