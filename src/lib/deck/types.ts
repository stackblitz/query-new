import type { ChartConfig } from '@/types';

export type SlideType =
  | 'title' | 'kpi_row' | 'bridge' | 'table' | 'two_column'
  | 'chart' | 'bullets' | 'quote' | 'section' | 'image';

export type DeckVisibility = 'private' | 'org';

export interface TwoColumnCol { heading: string; body: string; sentiment: 'up' | 'down' | 'neutral'; }

export type SlideConfig =
  | { schema_version: 1; type: 'title'; headline: string; subtitle?: string; scope?: string }
  | { schema_version: 1; type: 'kpi_row'; stats: Array<{ value: string; label: string }> }
  | { schema_version: 1; type: 'bridge'; terms: Array<{ value: string; label: string }>; operators: string[] }
  | { schema_version: 1; type: 'table'; columns: Array<{ key: string; label: string; numeric?: boolean }>; rows: Record<string, string | number>[] }
  | { schema_version: 1; type: 'two_column'; columns: [TwoColumnCol, TwoColumnCol] }
  | { schema_version: 1; type: 'chart'; chart: ChartConfig }
  | { schema_version: 1; type: 'bullets'; points: string[] }
  | { schema_version: 1; type: 'quote'; text: string; attribution?: string }
  | { schema_version: 1; type: 'section'; label: string }
  | { schema_version: 1; type: 'image'; assetId: string; caption?: string };

export interface DeckThemeLogo { mediaType: 'image/png' | 'image/jpeg'; base64: string; }
export interface DeckTheme {
  colors: { ink: string; muted: string; faint: string; accent: string; warm: string; rule: string; background: string };
  fontStack: 'sans' | 'serif' | 'mono';
  logo?: DeckThemeLogo;
  footerText?: string;
}

export interface OutlineItem { type: SlideType; kicker?: string; keyMessage: string; }

export interface DeckSnapshot {
  schema_version: 1;
  deck: {
    title: string; subtitle: string | null; theme: DeckTheme | null;
    approvedOutline: OutlineItem[] | null; visibility: DeckVisibility;
  };
  slides: Array<{
    id: string; sort_order: number; type: SlideType; config: SlideConfig;
    kicker: string | null; speaker_notes: string; source_label: string | null;
    query: string | null;
    // Absent from snapshots taken before decks recorded it, and left out when null so an
    // unlabelled deck hashes as it did then (restore's live-vs-active check).
    connection_label?: string | null;
    asset_id: string | null;
  }>;
  assets: Array<{ id: string; media_type: string; data: string; caption: string | null; alt_text: string | null; source_note: string | null }>;
}
