import { describe, expect, it } from 'vitest';
import type { DashboardWidget } from '@/types';
import { UNBOUND_CONNECTION_PREFIX, UNKNOWN_SNOWFLAKE_DEFAULT, unboundWidgetConnection, widgetConnectionId } from './unbound-connection';

type Row = Pick<DashboardWidget, 'config' | 'query' | 'connection_id' | 'data_source'>;
const on = (connection_id: string | null | undefined, data_source: Row['data_source'] = null, query: string | null = 'select 1'): Row => ({
  config: { label: 'Users', value: 3 },
  query,
  connection_id,
  data_source,
});

describe('unboundWidgetConnection', () => {
  it('names the connection and type an unbound id was left on', () => {
    expect(unboundWidgetConnection(on(`${UNBOUND_CONNECTION_PREFIX}snowflake:finance`))).toEqual({ id: 'finance', type: 'snowflake' });
  });

  it('names the connection of an unbound id without a type', () => {
    expect(unboundWidgetConnection(on(`${UNBOUND_CONNECTION_PREFIX}finance`))).toEqual({ id: 'finance' });
  });

  it("reads the unknown Snowflake default as its marker id, not a connection", () => {
    expect(unboundWidgetConnection(on('unbound:snowflake:(default)'))).toEqual({ id: UNKNOWN_SNOWFLAKE_DEFAULT, type: 'snowflake' });
  });

  it.each([
    ['a connection', 'finance'],
    ['no connection', null],
    ['a copy without connection_id', undefined],
  ])('is null on %s', (_case, id) => {
    expect(unboundWidgetConnection(on(id))).toBeNull();
  });

  it("is null when a 'sql' data source's own connection shadows an unbound column, as refresh reads it", () => {
    expect(unboundWidgetConnection(on(`${UNBOUND_CONNECTION_PREFIX}finance`, { kind: 'sql', connectionId: 'finance', query: 'select 1' }))).toBeNull();
  });

  it("reads the column under a 'sql' data source naming no connection of its own", () => {
    expect(unboundWidgetConnection(on(`${UNBOUND_CONNECTION_PREFIX}finance`, { kind: 'sql', query: 'select 1' }))).toEqual({ id: 'finance' });
  });

  it('is null on a widget whose refresh runs no SQL, as widgetHasSql reads it', () => {
    const tool = { kind: 'tool' as const, tool: 'stripe_list_charges', args: {} };
    expect(unboundWidgetConnection(on(`${UNBOUND_CONNECTION_PREFIX}finance`, tool))).toBeNull();
    expect(unboundWidgetConnection(on(`${UNBOUND_CONNECTION_PREFIX}finance`, null, null))).toBeNull();
  });

  it("reads the column under a tool source when a chart's grain runs SQL on it", () => {
    const row: Row = {
      ...on(`${UNBOUND_CONNECTION_PREFIX}finance`, { kind: 'tool', tool: 'stripe_list_charges', args: {} }),
      config: { type: 'line', granularity: { active: 'day', options: [{ key: 'day', label: 'Day', data: [], query: 'select 1' }] } } as never,
    };
    expect(unboundWidgetConnection(row)).toEqual({ id: 'finance' });
  });

  it.each([
    ['a non-string', 5],
    ['a null', null],
  ])("is null, not a throw, on a legacy 'sql' source with %s connectionId, which shadows the column as in widgetSqlSource", (_case, connectionId) => {
    expect(unboundWidgetConnection(on(`${UNBOUND_CONNECTION_PREFIX}finance`, { kind: 'sql', connectionId: connectionId as never, query: 'select 1' }))).toBeNull();
  });
});

describe('widgetConnectionId', () => {
  it("reads the column, or a 'sql' data source's own connection over it, as refresh does", () => {
    expect(widgetConnectionId(on('finance'))).toBe('finance');
    expect(widgetConnectionId(on('finance', { kind: 'sql', connectionId: 'app_db', query: 'select 1' }))).toBe('app_db');
    expect(widgetConnectionId(on('finance', { kind: 'sql', query: 'select 1' }))).toBe('finance');
  });

  it.each([
    ['no connection', on(null)],
    ['a copy without connection_id', on(undefined)],
    ["a legacy 'sql' source with a null connectionId shadowing the column", on('finance', { kind: 'sql', connectionId: null as never, query: 'select 1' })],
  ])('is undefined on %s', (_case, row) => {
    expect(widgetConnectionId(row)).toBeUndefined();
  });
});
