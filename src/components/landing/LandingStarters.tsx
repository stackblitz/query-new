'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, Circle } from 'lucide-react';
import type { LandingHint, LandingInfo } from '@/app/api/landing/route';
import { GET_STARTED_PATH, SETUP_STEP_LABELS, setupStepHref } from '@/lib/setup/steps';

const HINTS: Record<LandingHint, { text: string; link?: { href: string; label: string } }> = {
  'no-semantic-layer': {
    text: 'No semantic layer yet, so answers rely on table and column docs.',
    link: { href: '/settings/onboarding', label: 'Draft one from the warehouse' },
  },
  'no-dbt': {
    text: 'No dbt project connected, so the agent can’t read model definitions. Set integrations.dbt in the org config.',
  },
};

/**
 * Below the landing search box: a new install's "Finish setup" checklist and
 * the org's starter questions (clicking one asks it, as if typed) and, for
 * admins, a line per setup step still open (GET /api/landing decides who sees which). Renders nothing while loading, if
 * the request fails, or when there is nothing to show.
 *
 * Each step links into the guided setup (/get-started), and Continue setup
 * to its next open step.
 */
export function LandingStarters({ onAsk, disabled }: { onAsk: (question: string) => void; disabled?: boolean }) {
  const [info, setInfo] = useState<LandingInfo | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/landing', { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: LandingInfo | null) => {
        if (data) setInfo(data);
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  if (!info || (info.starterQuestions.length === 0 && info.hints.length === 0 && info.setup.length === 0)) return null;

  return (
    <div className="mt-4 w-full max-w-4xl mx-auto px-4 space-y-3">
      {info.setup.length > 0 && (
        <section aria-label="Finish setup" className="mx-auto w-full max-w-2xl rounded-lg border p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-medium">Finish setup</h2>
            <Link href={GET_STARTED_PATH} className="text-sm underline underline-offset-2 hover:text-foreground">
              Continue setup
            </Link>
          </div>
          <ol className="mt-2 space-y-1.5">
            {info.setup.map((step) => (
              <li key={step.id} className="flex items-center gap-2 text-sm">
                {step.done ? (
                  <CheckCircle2 aria-label="Done" className="h-4 w-4 shrink-0 text-emerald-600" />
                ) : (
                  <Circle aria-label="To do" className="h-4 w-4 shrink-0 text-muted-foreground" />
                )}
                <Link
                  href={setupStepHref(step.id)}
                  className={step.done ? 'text-muted-foreground hover:text-foreground' : 'underline underline-offset-2 hover:text-foreground'}
                >
                  {SETUP_STEP_LABELS[step.id]}
                </Link>
              </li>
            ))}
          </ol>
        </section>
      )}
      {info.starterQuestions.length > 0 && (
        <ul aria-label="Starter questions" className="flex flex-wrap justify-center gap-2">
          {info.starterQuestions.map((question) => (
            <li key={question}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onAsk(question)}
                className="rounded-full border px-3 py-1.5 text-left text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
              >
                {question}
              </button>
            </li>
          ))}
        </ul>
      )}
      {info.hints.map((hint) => (
        <p key={hint} role="note" className="text-center text-xs text-muted-foreground">
          {HINTS[hint].text}
          {HINTS[hint].link && (
            <>
              {' '}
              <Link href={HINTS[hint].link.href} className="underline underline-offset-2 hover:text-foreground">
                {HINTS[hint].link.label}
              </Link>
            </>
          )}
        </p>
      ))}
    </div>
  );
}
