import { z } from 'zod';
import type { ConnectionType } from '../settings/spec.ts';

// Settings → Databases (W.10) renders a connection's form from these
// definitions alone. A definition names its fields and their copy; what a field
// accepts, whether it is required, its default and a select's options all come
// from the engine's settings schema (../settings/), so the form and org.yaml
// can't disagree. Same import rules as ../settings/: zod and .ts siblings only,
// no driver, so the browser and org config can load them.

export type FormFieldKind = 'text' | 'number' | 'secret' | 'select' | 'boolean';

/** A field's value in the form: a list field holds string[]; unset is undefined. */
export type FormValue = string | number | boolean | string[] | undefined;

/** The form's values by field key. */
export type FormValues = Record<string, FormValue>;

/** Show the field only while the field `key` holds one of `in`. */
export interface FieldCondition {
  key: string;
  in: readonly string[];
}

/** What a definition says about a field. */
export interface FormFieldInput {
  /** The settings path, dot-separated: 'host', 'auth.secretRef'. */
  key: string;
  label: string;
  kind: FormFieldKind;
  help: string;
  placeholder?: string;
  /** Option labels by value, for a select; the values themselves are the schema's. */
  optionLabels?: Record<string, string>;
  /** For a condition the schema's refinements hold but its shape doesn't (Snowflake's passphrase is keypair-only). */
  showWhen?: FieldCondition;
}

export interface FormFieldOption {
  value: string;
  label: string;
}

export interface ConnectionFormField extends Omit<FormFieldInput, 'optionLabels'> {
  /** Refused when unset (while shown). From the schema: neither optional nor defaulted. */
  required: boolean;
  /** The schema's default, if it has one. */
  default?: FormValue;
  /** A list of values (schemas, datasets): the value is string[]. */
  list: boolean;
  /** A select's options, in the schema's order. */
  options?: FormFieldOption[];
  /** The settings schema's own node for this key: the field's validation. */
  schema: z.ZodType;
}

/**
 * What a pasted connection string, URL or key file fills: the field values it
 * names, to merge over the form's, and its password, token or key apart, as
 * auth.secretRef's typed value. `values` never holds the secret.
 */
export interface PastedConnection {
  values: FormValues;
  secret?: string;
}

/** The field a pasted secret fills: every engine signs in with auth.secretRef. */
export const PASTED_SECRET_KEY = 'auth.secretRef';

export interface ConnectionFormDefinition<Schema extends z.ZodObject = z.ZodObject, Type extends ConnectionType = ConnectionType> {
  readonly type: Type;
  /** The engine's settings schema, by reference: org.yaml's `connections` entries validate with it. */
  readonly settingsSchema: Schema;
  /** What saving the form validates: settingsSchema, plus rules only the form adds (Snowflake's account). */
  readonly schema: z.ZodType<z.output<Schema>>;
  readonly fields: readonly ConnectionFormField[];
  /** "Paste a connection string, URL or key file": what `pasted` fills, or null when this engine doesn't read it. Never logs or throws with it. */
  readonly parse: (pasted: string) => PastedConnection | null;
  /** What `parse` reads, for the paste box; unset when it reads nothing yet, and the box isn't offered. */
  readonly pasteHint?: string;
}

type Node = z.ZodType;

/** The schema under optional/default wrappers. */
function unwrap(node: Node): Node {
  let at = node;
  while (at instanceof z.ZodOptional || at instanceof z.ZodDefault || at instanceof z.ZodNullable) at = at.unwrap() as Node;
  return at;
}

/** A discriminated union's variants, or the object itself. */
function variantsOf(node: Node): z.ZodObject[] {
  const inner = unwrap(node);
  if (inner instanceof z.ZodObject) return [inner];
  if (inner instanceof z.ZodDiscriminatedUnion) return (inner.options as Node[]).flatMap(variantsOf);
  return [];
}

/** The leaf keys of a settings schema, dot-separated, every variant's included. */
export function settingsKeys(schema: z.ZodObject): string[] {
  const keys: string[] = [];
  const walk = (node: Node, prefix: string) => {
    const variants = variantsOf(node);
    if (variants.length === 0) {
      keys.push(prefix);
      return;
    }
    for (const variant of variants) {
      for (const [key, child] of Object.entries(variant.shape)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (!keys.includes(path) && !keys.some((k) => k.startsWith(`${path}.`))) walk(child as Node, path);
      }
    }
  };
  walk(schema, '');
  return keys;
}

interface Resolved {
  /** Every node from the root's child down to the leaf, wrappers kept. */
  chain: Node[];
  /** The values a discriminator above the leaf must hold for the leaf to exist. */
  condition?: FieldCondition;
  /** Every variant's leaf node, for a key several variants share (a discriminator, a common secretRef). */
  leaves: Node[];
}

function resolve(schema: z.ZodObject, key: string): Resolved | null {
  let chains: { chain: Node[]; node: Node }[] = [{ chain: [], node: schema }];
  let condition: FieldCondition | undefined;
  const parts = key.split('.');
  parts.forEach((part, depth) => {
    const next: { chain: Node[]; node: Node }[] = [];
    for (const { chain, node } of chains) {
      const variants = variantsOf(node);
      const having = variants.filter((v) => part in v.shape);
      const inner = unwrap(node);
      if (inner instanceof z.ZodDiscriminatedUnion && having.length < variants.length) {
        const discriminator = inner.def.discriminator as string;
        const values = having.flatMap((v) => optionValues(v.shape[discriminator] as Node) ?? []);
        condition = { key: [...parts.slice(0, depth), discriminator].join('.'), in: values };
      }
      for (const v of having) next.push({ chain: [...chain, v.shape[part] as Node], node: v.shape[part] as Node });
    }
    chains = next;
  });
  if (chains.length === 0) return null;
  return { chain: chains[0].chain, condition, leaves: chains.map((c) => c.node) };
}

function optionValues(node: Node): string[] | null {
  const inner = unwrap(node);
  if (inner instanceof z.ZodEnum) return inner.options.map(String);
  if (inner instanceof z.ZodLiteral) return [...inner.values].map(String);
  return null;
}

const acceptsUnset = (node: Node) => node.safeParse(undefined).success;

/**
 * A form definition for `settingsSchema` (`schema` when the form adds rules of
 * its own): each field's validation, required flag, default and options come
 * from the schema node at its key. Throws on a key the schema doesn't have.
 */
export function defineConnectionForm<Schema extends z.ZodObject, Type extends ConnectionType>(definition: {
  type: Type;
  settingsSchema: Schema;
  schema?: z.ZodObject;
  fields: readonly FormFieldInput[];
  parse: (pasted: string) => PastedConnection | null;
  pasteHint?: string;
}): ConnectionFormDefinition<Schema, Type> {
  const schema = definition.schema ?? definition.settingsSchema;
  const fields = definition.fields.map(({ optionLabels, ...input }): ConnectionFormField => {
    const resolved = resolve(schema, input.key);
    if (!resolved) throw new Error(`${definition.type} form: "${input.key}" is not a settings key`);
    const leaf = resolved.leaves[0];
    const fallback = leaf.safeParse(undefined);
    const values = [...new Set(resolved.leaves.flatMap((node) => optionValues(node) ?? []))];
    return {
      ...input,
      required: !resolved.chain.some(acceptsUnset),
      ...(fallback.success && fallback.data !== undefined && { default: fallback.data as FormValue }),
      list: unwrap(leaf) instanceof z.ZodArray,
      ...(input.kind === 'select' && { options: values.map((value) => ({ value, label: optionLabels?.[value] ?? value })) }),
      // A key several variants share (auth.mode) takes any variant's values.
      schema: resolved.leaves.length > 1 ? z.union(resolved.leaves as [Node, Node, ...Node[]]) : leaf,
      ...((input.showWhen ?? resolved.condition) && { showWhen: input.showWhen ?? resolved.condition }),
    };
  });
  // A form's own schema only narrows settingsSchema (it extends it); forms.test.ts holds every other key to the settings' own node.
  return { type: definition.type, settingsSchema: definition.settingsSchema, schema: schema as unknown as z.ZodType<z.output<Schema>>, fields, parse: definition.parse, ...(definition.pasteHint && { pasteHint: definition.pasteHint }) };
}

/** Whether `field` is shown for `values` (its condition holds). */
export function isFieldShown(field: ConnectionFormField, values: FormValues): boolean {
  if (!field.showWhen) return true;
  const value = values[field.showWhen.key];
  return typeof value === 'string' && field.showWhen.in.includes(value);
}

/** A new connection's values: each field's default, and a required select's only option (auth.mode "password"); the rest unset. */
export function initialFormValues(form: ConnectionFormDefinition): FormValues {
  return Object.fromEntries(
    form.fields.map((field) => [field.key, field.default === undefined && field.required && field.options?.length === 1 ? field.options[0].value : structuredClone(field.default)]),
  );
}

const isUnset = (value: FormValue) => value === undefined || value === '' || (Array.isArray(value) && value.length === 0);

/** The settings object `values` describe, before validation: hidden and unset fields left out. */
export function formValuesToSettingsInput(form: ConnectionFormDefinition, values: FormValues): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const field of form.fields) {
    const value = values[field.key];
    if (isUnset(value) || !isFieldShown(field, values)) continue;
    const parts = field.key.split('.');
    let at = settings;
    for (const part of parts.slice(0, -1)) at = (at[part] ??= {}) as Record<string, unknown>;
    at[parts[parts.length - 1]] = value;
  }
  return settings;
}

export type FormResult<Settings> = { success: true; settings: Settings } | { success: false; errors: Record<string, string[]> };

/**
 * The fields an issue belongs to: its path's, or a list's for an item (`datasets.0`).
 * An issue on an object goes to the fields under it: every required one shown
 * when the object is missing (no auth.* set), else the first (`tls` → tls.caRef). '' for the form as a whole.
 */
function fieldKeysOf(form: ConnectionFormDefinition, values: FormValues, issue: z.core.$ZodIssue): string[] {
  const key = issue.path.map(String).join('.');
  const own = form.fields.find((f) => f.key === key || key.startsWith(`${f.key}.`));
  if (own) return [own.key];
  const under = form.fields.filter((f) => key !== '' && f.key.startsWith(`${key}.`));
  const missing = issue.code === 'invalid_type' && issue.input === undefined;
  const required = under.filter((f) => f.required && isFieldShown(f, values));
  if (missing && required.length > 0) return required.map((f) => f.key);
  return [under[0]?.key ?? ''];
}

/** Validates `values` with the form's schema: the settings to save, or the errors by field key. */
export function formValuesToSettings<Schema extends z.ZodObject>(form: ConnectionFormDefinition<Schema>, values: FormValues): FormResult<z.output<Schema>> {
  const parsed = form.schema.safeParse(formValuesToSettingsInput(form, values));
  if (parsed.success) return { success: true, settings: parsed.data };
  const errors: Record<string, string[]> = {};
  for (const issue of parsed.error.issues) for (const key of fieldKeysOf(form, values, issue)) (errors[key] ??= []).push(issue.message);
  return { success: false, errors };
}

/**
 * The form's view of stored settings, with the settings schema's defaults applied:
 * a stored `ssl: { caRef }` means mode verify-full, and without it ssl.caRef
 * would be hidden and dropped on save. Settings the schema refuses are shown as
 * stored, each unset field under a stored object taking its default.
 */
export function settingsToFormValues(form: ConnectionFormDefinition, settings: Record<string, unknown>): FormValues {
  const parsed = form.settingsSchema.safeParse(settings);
  const source = parsed.success ? (parsed.data as Record<string, unknown>) : settings;
  return Object.fromEntries(
    form.fields.map((field) => {
      const parts = field.key.split('.');
      let parent: unknown = source;
      for (const part of parts.slice(0, -1)) parent = parent && typeof parent === 'object' ? (parent as Record<string, unknown>)[part] : undefined;
      const stored = parent && typeof parent === 'object' ? (parent as Record<string, unknown>)[parts[parts.length - 1]] : undefined;
      return [field.key, structuredClone((stored === undefined && parent && typeof parent === 'object' ? field.default : stored) as FormValue)];
    }),
  );
}
