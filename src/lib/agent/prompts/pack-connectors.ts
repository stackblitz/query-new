// Prompt text of the connectors an org pack ships (packs/<org>/connectors)
// instead of src/. The pack owns the text; the prompts here decide where it
// renders, each place taking every pack connector's text for it in the pack's
// order (PACK_CONNECTOR_PROMPTS), so a pack connector's text sits where it always did. Kept apart
// from the Connector objects, as activity-labels.ts is: the prompts are pure,
// and the connectors import their tools' server code.

import { PACK_CONNECTOR_PROMPTS } from '@org-pack/connector-prompts';
import type { ConnectorType } from '../connectors/types';
import type { EnabledConnectors } from './types';

/** Text that names the default connection's engine takes it (`warehouse`, e.g. "Snowflake"). */
type PackText = string | ((warehouse: string) => string);

/** A pack connector's prompt text, by where it renders. */
export interface PackConnectorPrompts {
  /** Its entry in chat's "Tools Available". */
  chatTool?: string;
  /** Its section among chat's source sections, and under the dashboard's "Non-Snowflake Source Reference". */
  sourceSection?: string;
  /** The dashboard workflow's step 0, ahead of step 1. */
  dashboardFirstStep?: PackText;
  /** Its "route by topic" bullet under the dashboard's NON-SNOWFLAKE DATA SOURCES. Pack bullets lead that list. */
  dashboardRouting?: PackText;
  /** Its "Eligible data-source tools" bullet. */
  dashboardDataSource?: string;
  /** Its entry in the dashboard's "Non-Snowflake data-source tools". */
  dashboardTool?: string;
  /** Appended to the tool-backed KPI row-limit rule, as its example. */
  dashboardKpiRowLimit?: string;
  /** The tool-backed KPI example call, replacing the generic one. */
  dashboardKpiExample?: string;
  /** A tool-backed chart example, after the KPI one. */
  dashboardChartExample?: string;
  /** Its name among the certification reviewer's examples of tool-backed widgets. */
  toolSourceExample?: string;
  /**
   * In the dashboard's lists of data-source tools (dashboardDataSource,
   * dashboardTool): the built-in connector whose first entry its own follows.
   * Unset, or a connector with no entry there: its entry leads the list.
   */
  dashboardAfter?: ConnectorType;
}

/** Text a connector has for a place: every key of PackConnectorPrompts but dashboardAfter. */
export type PackPromptPlace = Exclude<keyof PackConnectorPrompts, 'dashboardAfter'>;

/** `type`'s text for `place`, or '' when the connector is off or has none. `warehouse`: the default connection's engine. */
export function packPrompt(connectors: EnabledConnectors, type: ConnectorType, place: PackPromptPlace, warehouse = 'Snowflake'): string {
  if (!connectors.has(type)) return '';
  const text = PACK_CONNECTOR_PROMPTS[type]?.[place] ?? '';
  return typeof text === 'function' ? text(warehouse) : text;
}

/** The pack connectors with text for `place`, on or off, in the pack's order. */
export function packConnectorsWith(place: PackPromptPlace): ConnectorType[] {
  return (Object.keys(PACK_CONNECTOR_PROMPTS) as ConnectorType[]).filter((type) => PACK_CONNECTOR_PROMPTS[type]?.[place] !== undefined);
}

/** The text for `place` of every pack connector that is on and has some, in the pack's order. */
export function packPrompts(connectors: EnabledConnectors, place: PackPromptPlace, warehouse = 'Snowflake'): string[] {
  return packConnectorsWith(place)
    .map((type) => packPrompt(connectors, type, place, warehouse))
    .filter((text) => text !== '');
}

/**
 * The lines of a dashboard list of data-source tools: `entries` of the
 * connectors that are on, with each pack connector's `place` text after the
 * first entry of its dashboardAfter, or first.
 */
export function withPackLines(connectors: EnabledConnectors, place: 'dashboardDataSource' | 'dashboardTool', entries: [ConnectorType, string][]): string {
  const pack = packConnectorsWith(place).map((type) => ({ after: PACK_CONNECTOR_PROMPTS[type]?.dashboardAfter, text: packPrompt(connectors, type, place) }));
  const listed = new Set(entries.map(([type]) => type));
  const out = pack.filter((p) => p.after === undefined || !listed.has(p.after)).map((p) => p.text);
  const placed = new Set<ConnectorType>();
  for (const [type, text] of entries) {
    if (connectors.has(type)) out.push(text);
    if (placed.has(type)) continue;
    placed.add(type);
    out.push(...pack.filter((p) => p.after === type).map((p) => p.text));
  }
  return out.filter((line) => line !== '').join('\n');
}
