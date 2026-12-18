'use client';

import { useId, useRef, useState } from 'react';
import { FileUp, Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  ORG_SECRET_MAX_BYTES,
  orgSecretNameError,
  orgSecretNameWarning,
  orgSecretValueError,
} from '@/lib/org-config/secret-names';

// A password input drops line breaks from whatever is typed or pasted (Firefox
// turns them into spaces), so a PEM key arrives on one line and is unusable.
const PEM_BEGIN = /-----BEGIN [A-Z ]+-----/;
const FLATTENED_PEM = {
  test: (value: string) =>
    !value.includes('\n') && (/-----BEGIN [A-Z ]+-----\S/.test(value) || (PEM_BEGIN.test(value) && /-----END [A-Z ]+-----/.test(value))),
};
// What file.text() puts where bytes aren't valid UTF-8: a DER or .p12 file
// would be stored mangled.
const NOT_TEXT = '\uFFFD';
const FLATTENED_PEM_ERROR = 'PEM keys must keep their line breaks — use Load from file';

export interface SavedOrgSecret {
  name: string;
  updatedAt: string;
}

export interface OrgSecretInputProps {
  /**
   * A fixed name: rotating an existing secret, or a form that dictates which
   * secret it needs. Omit to let the admin type one.
   */
  name?: string;
  /** Names already stored; saving over one of them asks for confirmation. */
  existingNames?: readonly string[];
  /**
   * Ask before saving a value that may replace a stored one. On by default:
   * with a fixed `name` it always asks, because that secret may already be
   * set even when `existingNames` doesn't list it; with a typed name it asks
   * when the name is in `existingNames`. Pass false only when the caller
   * knows nothing is being replaced or has already asked.
   */
  confirmOverwrite?: boolean;
  /** First-time setup: refuse to replace a key even if the list is stale. */
  createOnly?: boolean;
  /** Gets the name and update time only, never the value. */
  onSaved?: (secret: SavedOrgSecret) => void;
  /** The server says the list this form was given is out of date (the name was added meanwhile). */
  onStale?: () => void;
  onCancel?: () => void;
  autoFocus?: boolean;
}

/**
 * Name + masked value for one org secret, saved with
 * PUT /api/admin/org-secrets/[name]. Built to be dropped into other admin
 * forms (warehouse setup, connector settings) as well as the Secrets card.
 * Multi-line values (PEM keys) come in through "Load from file", since the
 * masked input can't hold line breaks.
 *
 * The value lives only in the input (or, from a file, in state) until the save
 * succeeds, then is cleared: it is never shown back, put in a message, or
 * handed to the parent. The input is uncontrolled because React mirrors a
 * controlled input's value into its `value` attribute, which would put the
 * secret in the serialized DOM.
 */
export function OrgSecretInput({
  name: fixedName,
  existingNames = [],
  confirmOverwrite = true,
  createOnly = false,
  onSaved,
  onStale,
  onCancel,
  autoFocus,
}: OrgSecretInputProps) {
  const [typedName, setTypedName] = useState('');
  const [value, setValue] = useState('');
  // Name of the file the value was loaded from; null when it was typed.
  const [loadedFile, setLoadedFile] = useState<string | null>(null);
  const valueInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  const name = (fixedName ?? typedName).trim();
  const exists = existingNames.includes(name);
  const nameError = name ? orgSecretNameError(name) : null;
  const nameWarning = name && fixedName === undefined ? orgSecretNameWarning(name) : null;
  // An empty value just keeps Save disabled; it isn't worth an error.
  const valueError = value
    ? (orgSecretValueError(value) ?? (loadedFile === null && FLATTENED_PEM.test(value) ? FLATTENED_PEM_ERROR : null))
    : null;
  const canSave = Boolean(name && value) && !nameError && !valueError && !saving;

  const clearValue = () => {
    if (valueInput.current) valueInput.current.value = '';
    setValue('');
    setLoadedFile(null);
  };

  const handleFile = async (file: File | undefined) => {
    // Reset so picking the same file again still fires a change.
    if (fileInput.current) fileInput.current.value = '';
    if (!file) return;
    setError(null);
    // Checked before reading so a wrong pick (a disk image) isn't pulled into memory.
    if (file.size > ORG_SECRET_MAX_BYTES) {
      clearValue();
      setError(`Secret value exceeds ${ORG_SECRET_MAX_BYTES} bytes`);
      return;
    }
    try {
      const text = await file.text();
      if (text.includes(NOT_TEXT)) {
        clearValue();
        setError("This file isn't text. Load a PEM or other text file.");
        return;
      }
      if (valueInput.current) valueInput.current.value = '';
      setValue(text);
      setLoadedFile(file.name);
    } catch {
      // Else a value loaded earlier would still be saved under this error.
      clearValue();
      setError('Could not read the file');
    }
  };

  const handleSave = async () => {
    if (!canSave) return;
    const confirmation = exists
      ? `Replace the value of "${name}"? Everything that uses secret:${name} switches to the new value right away, and the old value can't be recovered.`
      : fixedName !== undefined
        ? `Save a new value for "${name}"? If it's already set, everything that uses secret:${name} switches to the new value right away, and the old value can't be recovered.`
        : null;
    if (!createOnly && confirmOverwrite && confirmation && !confirm(confirmation)) return;

    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/org-secrets/${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        // The server checks for a concurrent add instead of overwriting it.
        body: JSON.stringify(createOnly || (fixedName === undefined && !exists) ? { value, create: true } : { value }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) onStale?.();
      if (!res.ok) throw new Error(data.error ?? 'Could not save secret');
      clearValue();
      if (!fixedName) setTypedName('');
      toast.success(exists ? `Rotated "${data.name}"` : `Saved "${data.name}"`);
      onSaved?.({ name: data.name, updatedAt: data.updatedAt });
    } catch (err) {
      // The API never echoes the value, so its message is safe to show.
      setError(err instanceof Error ? err.message : 'Could not save secret');
    } finally {
      setSaving(false);
    }
  };

  const problem = nameError ?? valueError ?? error;

  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void handleSave();
      }}
    >
      <div className="flex flex-wrap gap-2">
        {fixedName === undefined && (
          <Input
            id={`${id}-name`}
            aria-label="Secret name"
            value={typedName}
            onChange={(e) => {
              setTypedName(e.target.value);
              setError(null);
            }}
            placeholder="Name (e.g. SNOWFLAKE_PASSWORD)"
            aria-invalid={Boolean(nameError)}
            autoComplete="off"
            spellCheck={false}
            autoFocus={autoFocus}
            className="w-64"
          />
        )}
        <Input
          id={`${id}-value`}
          type="password"
          ref={valueInput}
          aria-label={fixedName ? `New value for ${fixedName}` : 'Secret value'}
          onChange={(e) => {
            setValue(e.target.value);
            setLoadedFile(null);
            setError(null);
          }}
          placeholder={loadedFile !== null ? `Loaded from ${loadedFile}` : exists ? 'New value' : 'Value'}
          aria-invalid={Boolean(valueError)}
          // Keeps the browser from offering to save it as a login password.
          autoComplete="new-password"
          spellCheck={false}
          autoFocus={autoFocus && fixedName !== undefined}
          className="w-64"
        />
        <input
          ref={fileInput}
          type="file"
          aria-label={fixedName ? `File with the new value for ${fixedName}` : 'Secret value file'}
          className="hidden"
          tabIndex={-1}
          onChange={(e) => void handleFile(e.target.files?.[0])}
        />
        <Button
          type="button"
          variant="outline"
          onClick={() => fileInput.current?.click()}
          title="For multi-line values such as PEM keys"
        >
          <FileUp className="h-4 w-4" />
          Load from file
        </Button>
        <Button type="submit" disabled={!canSave}>
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          {exists ? 'Rotate' : 'Save'}
        </Button>
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
      {problem ? (
        <p role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      ) : (
        nameWarning && <p className="text-xs text-amber-600 dark:text-amber-500">{nameWarning}</p>
      )}
    </form>
  );
}
