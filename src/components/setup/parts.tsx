'use client';

import type { ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

// The guided setup's building blocks: every step asks one question,
// says why it's asked, and marks the recommended choice.

export function StepQuestion({ title, why, recommended }: { title: string; why: ReactNode; recommended?: ReactNode }) {
  return (
    <div className="space-y-1">
      <h2 className="text-xl font-semibold">{title}</h2>
      <p className="text-sm text-muted-foreground">
        <span className="font-medium text-foreground">Why we ask:</span> {why}
      </p>
      {recommended && (
        <p className="text-sm text-muted-foreground">
          <span className="font-medium text-foreground">Recommended:</span> {recommended}
        </p>
      )}
    </div>
  );
}

export interface Choice<T extends string> {
  id: T;
  label: string;
  description?: ReactNode;
  recommended?: boolean;
}

/** One answer of several, as large buttons; the recommended one says so. */
export function ChoiceList<T extends string>({ label, choices, value, onChange }: { label: string; choices: readonly Choice<T>[]; value: T | null; onChange: (id: T) => void }) {
  return (
    <div role="radiogroup" aria-label={label} className="grid gap-2 sm:grid-cols-2">
      {choices.map((choice) => (
        <button
          key={choice.id}
          type="button"
          role="radio"
          aria-checked={value === choice.id}
          onClick={() => onChange(choice.id)}
          className={cn(
            'flex flex-col items-start gap-1 rounded-md border p-3 text-left text-sm transition-colors hover:bg-accent',
            value === choice.id && 'border-primary ring-1 ring-primary',
          )}
        >
          <span className="flex flex-wrap items-center gap-2 font-medium">
            {choice.label}
            {choice.recommended && <Badge variant="secondary">Recommended</Badge>}
          </span>
          {choice.description && <span className="text-xs text-muted-foreground">{choice.description}</span>}
        </button>
      ))}
    </div>
  );
}
