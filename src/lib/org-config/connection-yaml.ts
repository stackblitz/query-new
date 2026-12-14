import { isMap, isNode, isScalar, type Document, type Pair, type YAMLMap } from 'yaml';
import { LEGACY_WAREHOUSE_CONNECTION_LABEL } from './connections';
import { CONNECTION_CATALOG_KEYS, LEGACY_WAREHOUSE_CONNECTION_ID } from './connections-schema';
import { CATALOG_SECTION_KEYS } from './schema';
import { OrgYamlEditError, parseOrgYaml, printOrgYaml, refuseSharedAnchors } from './warehouse-form';

// Settings → Databases (W.10) edits org.yaml's `connections` entries
// as Settings → Warehouse edits its section: in place, keeping comments, key
// order and quoting, changing only what the edit is about. None of these
// validate beyond YAML shape: saving the result runs the strict org config
// validation (one default, descriptions once there are two, host policy).
//
// An org still on the legacy `warehouse` section gets it moved, node and
// comments included, to `connections.warehouse` (label "Warehouse", the
// default) by the first edit here: that is how orgConnections already reads it.

export interface ConnectionEntryInput {
  type: string;
  label: string;
  description?: string;
  /** false is written as `healthCheck: false`; true, its default, as no key. */
  healthCheck?: boolean;
  /** The engine settings, as the form's schema parsed them. */
  settings: Record<string, unknown>;
}

type Path = (string | number)[];

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const definedEntries = (value: Record<string, unknown>) => Object.entries(value).filter(([, v]) => v !== undefined);

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Sets `value` at `path`, editing what is there in place: a map key by key, an equal value untouched. */
function mergeAt(doc: Document, path: Path, value: unknown): void {
  const existing = doc.getIn(path, true);
  if (isPlainObject(value)) {
    if (!isMap(existing)) {
      doc.setIn(path, doc.createNode(Object.fromEntries(definedEntries(value))));
      return;
    }
    for (const pair of [...(existing as YAMLMap).items]) {
      const key = isScalar(pair.key) ? String(pair.key.value) : null;
      if (key !== null && value[key] === undefined) (existing as YAMLMap).delete(pair.key);
    }
    for (const [key, child] of definedEntries(value)) mergeAt(doc, [...path, key], child);
    return;
  }
  if (isNode(existing) && sameValue(existing.toJS(doc), value)) return;
  // Assigning a scalar's value keeps its comment.
  if (isScalar(existing) && !Array.isArray(value)) existing.value = value;
  else doc.setIn(path, doc.createNode(value));
}

/** Parses `orgYaml` for a connections edit, the legacy `warehouse` section moved into `connections` first. */
function connectionsDocument(orgYaml: string): Document {
  const doc = parseOrgYaml(orgYaml);
  if (doc.has('connections') && doc.has('warehouse')) {
    throw new OrgYamlEditError('The stored org.yaml has both connections and warehouse sections; fix it through the org config import first');
  }
  if (doc.has('warehouse')) moveWarehouseIntoConnections(doc);
  const connections = doc.get('connections', true);
  if (connections !== undefined && !isMap(connections)) {
    throw new OrgYamlEditError("The stored org.yaml's connections section isn't a mapping; fix it through the org config import first");
  }
  refuseSharedAnchors(doc, ['connections']);
  return doc;
}

function moveWarehouseIntoConnections(doc: Document): void {
  refuseSharedAnchors(doc, ['warehouse']);
  const root = doc.contents as YAMLMap;
  const pair = root.items.find((p) => isScalar(p.key) && p.key.value === 'warehouse')!;
  const section = pair.value;
  if (!isMap(section)) throw new OrgYamlEditError("The stored org.yaml's warehouse section isn't a mapping; fix it through the org config import first");
  const typeIndex = section.items.findIndex((p) => isScalar(p.key) && p.key.value === 'type');
  section.items.splice(typeIndex + 1, 0, doc.createPair('label', LEGACY_WAREHOUSE_CONNECTION_LABEL), doc.createPair('default', true));
  const connections = doc.createNode({}) as YAMLMap;
  connections.items.push(doc.createPair(LEGACY_WAREHOUSE_CONNECTION_ID, section));
  // The same pair, renamed: a comment above `warehouse:` stays above `connections:`.
  (pair.key as { value: unknown }).value = 'connections';
  pair.value = connections;
}

function entryMap(doc: Document, id: string): YAMLMap {
  const entry = doc.getIn(['connections', id], true);
  if (!isMap(entry)) throw new OrgYamlEditError(`The stored org.yaml has no connection "${id}"; reload the page`);
  return entry as YAMLMap;
}

const connectionIds = (doc: Document): string[] => {
  const connections = doc.get('connections', true);
  return isMap(connections) ? connections.items.map((p) => (isScalar(p.key) ? String(p.key.value) : '')).filter(Boolean) : [];
};

/** The ids `orgYaml` configures connections under, the legacy `warehouse` section read as "warehouse". */
export function orgYamlConnectionIds(orgYaml: string): string[] {
  return connectionIds(connectionsDocument(orgYaml));
}

/** `orgYaml` with a new connection `id`; `isDefault` sets `default: true` on it. */
export function addConnectionToOrgYaml(orgYaml: string, id: string, entry: ConnectionEntryInput, isDefault: boolean): string {
  const doc = connectionsDocument(orgYaml);
  if (connectionIds(doc).includes(id)) throw new OrgYamlEditError(`A connection "${id}" already exists. Choose another id.`);
  const value = {
    type: entry.type,
    label: entry.label,
    ...(entry.description !== undefined && { description: entry.description }),
    ...(isDefault && { default: true }),
    ...(entry.healthCheck === false && { healthCheck: false }),
    ...entry.settings,
  };
  if (!doc.has('connections')) doc.set('connections', doc.createNode({}));
  (doc.get('connections', true) as YAMLMap).items.push(doc.createPair(id, doc.createNode(Object.fromEntries(definedEntries(value)))));
  return printOrgYaml(doc);
}

/**
 * `orgYaml` with connection `id`'s label, description, healthCheck and engine
 * settings set to `entry`. `settingsKeys` are the engine's top-level settings keys: one the
 * entry no longer sets is removed. Its type, default, enabled and any key the
 * form doesn't own are kept.
 */
export function updateConnectionInOrgYaml(orgYaml: string, id: string, entry: ConnectionEntryInput, settingsKeys: readonly string[]): string {
  const doc = connectionsDocument(orgYaml);
  const map = entryMap(doc, id);
  const stored = map.get('type');
  if (stored !== entry.type) throw new OrgYamlEditError(`Connection "${id}" is a ${String(stored)} connection, not ${entry.type}; reload the page`);
  const owned: Record<string, unknown> = { label: entry.label, description: entry.description, healthCheck: entry.healthCheck === false ? false : undefined };
  for (const key of settingsKeys) owned[key] = entry.settings[key];
  for (const [key, value] of Object.entries(owned)) {
    if (value === undefined) map.delete(key);
    else mergeAt(doc, ['connections', id, key], value);
  }
  return printOrgYaml(doc);
}

/**
 * `orgYaml` with connection `id`'s description set: a new key goes right
 * after its label. For the org's connections that have none when an add makes
 * two, which need one each.
 */
export function setConnectionDescriptionInOrgYaml(orgYaml: string, id: string, description: string): string {
  const doc = connectionsDocument(orgYaml);
  const map = entryMap(doc, id);
  if (map.has('description')) {
    mergeAt(doc, ['connections', id, 'description'], description);
  } else {
    const label = map.items.findIndex((p) => isScalar(p.key) && p.key.value === 'label');
    map.items.splice(label === -1 ? map.items.length : label + 1, 0, doc.createPair('description', description));
  }
  return printOrgYaml(doc);
}

/**
 * `orgYaml` with `id` the default connection and no other one. The catalogs swap with it: the top-level
 * `catalog`'s keys that describe the outgoing default's database (every key an answerCatalog takes) become that
 * entry's answerCatalog, and `id`'s answerCatalog takes their place, so making the outgoing one the default again
 * gives the same catalog back. The keys that describe the whole org (dataFlow, joinExamples, upstreamSources) stay
 * top-level; with none of them and no incoming answerCatalog, the top-level catalog is removed, which reads as an
 * empty one.
 */
export function setDefaultConnectionInOrgYaml(orgYaml: string, id: string): string {
  const doc = connectionsDocument(orgYaml);
  entryMap(doc, id);
  const outgoing = connectionIds(doc).find((other) => other !== id && entryMap(doc, other).get('default') === true);
  if (outgoing !== undefined) swapCatalogs(doc, outgoing, id);
  for (const other of connectionIds(doc)) {
    if (other === id) doc.setIn(['connections', other, 'default'], true);
    else entryMap(doc, other).delete('default');
  }
  return printOrgYaml(doc);
}

const keyOf = (p: Pair): string => (isScalar(p.key) ? String(p.key.value) : String(p.key));

/** Moves the top-level catalog's connection keys to `outgoing`'s answerCatalog and `incoming`'s answerCatalog to the top level, comments kept. */
function swapCatalogs(doc: Document, outgoing: string, incoming: string): void {
  refuseSharedAnchors(doc, ['catalog']);
  const root = doc.contents as YAMLMap;
  const pair = root.items.find((p) => isScalar(p.key) && p.key.value === 'catalog');
  const catalog = pair?.value;
  if (catalog != null && !(isScalar(catalog) && catalog.value == null) && !isMap(catalog)) {
    throw new OrgYamlEditError("The stored org.yaml's catalog section isn't a mapping; fix it through the org config import first");
  }
  const from = entryMap(doc, outgoing);
  if (from.has('answerCatalog')) {
    throw new OrgYamlEditError(`The default connection "${outgoing}" has an answerCatalog besides the top-level catalog; fix it through the org config import first`);
  }
  const items = isMap(catalog) ? catalog.items : [];
  const scope = items.filter((p) => CONNECTION_CATALOG_KEYS.includes(keyOf(p)));
  const orgWide = items.filter((p) => !CONNECTION_CATALOG_KEYS.includes(keyOf(p)));
  if (scope.length > 0) {
    if (orgWide.length === 0) from.set('answerCatalog', catalog);
    else {
      const moved = doc.createNode({}) as YAMLMap;
      moved.items.push(...scope);
      from.set('answerCatalog', moved);
    }
  }

  const to = entryMap(doc, incoming);
  const next = to.get('answerCatalog', true);
  to.delete('answerCatalog');
  if (orgWide.length === 0) {
    if (next !== undefined && pair) pair.value = next;
    else if (next !== undefined) root.items.push(doc.createPair('catalog', next));
    else if (pair) root.items.splice(root.items.indexOf(pair), 1);
    return;
  }
  (catalog as YAMLMap).items = inCatalogOrder(isMap(next) ? next.items : [], orgWide);
}

/**
 * `a` and `b` as one list, each in its own order, interleaved in the top-level catalog's key order: a catalog
 * written in that order (the pack's) comes back as it was when its connection is made the default again.
 */
function inCatalogOrder(a: Pair[], b: Pair[]): Pair[] {
  const rank = (p: Pair) => {
    const i = CATALOG_SECTION_KEYS.indexOf(keyOf(p));
    return i === -1 ? Infinity : i;
  };
  const out: Pair[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) out.push(rank(a[i]) <= rank(b[j]) ? a[i++] : b[j++]);
  return [...out, ...a.slice(i), ...b.slice(j)];
}

/** `orgYaml` with connection `id` enabled (the `enabled` key removed: true is its default) or disabled. */
export function setConnectionEnabledInOrgYaml(orgYaml: string, id: string, enabled: boolean): string {
  const doc = connectionsDocument(orgYaml);
  const map = entryMap(doc, id);
  if (enabled) map.delete('enabled');
  else doc.setIn(['connections', id, 'enabled'], false);
  return printOrgYaml(doc);
}

/** `orgYaml` without connection `id`; without the `connections` section once it held the last one. */
export function removeConnectionFromOrgYaml(orgYaml: string, id: string): string {
  const doc = connectionsDocument(orgYaml);
  entryMap(doc, id);
  doc.deleteIn(['connections', id]);
  if (connectionIds(doc).length === 0) doc.delete('connections');
  return printOrgYaml(doc);
}
