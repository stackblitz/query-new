'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import type { SetupState } from '@/app/api/admin/setup/route';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useSidebar } from '@/hooks/useSidebar';
import { SETUP_STEP_LABELS, starterQuestionsFrom, type SetupStepId } from '@/lib/setup/steps';
import { StepQuestion } from './parts';

// Where a wrong first answer usually comes from: the step that fixes each.
const FIXES: SetupStepId[] = ['schemas', 'dbt', 'business'];

/**
 * Step 6, "Ask your first question": three questions from the
 * schemas picked in step 2 (the org's starter questions, which that step
 * saves), asked in the chat as the search dialog asks (askQuery). Back here,
 * "Did this look right?" rates the latest answer with the chat's own message
 * feedback, and a No points at the steps that fix most wrong answers.
 */
export function FirstQuestion({ state, onRated, onGoTo }: { state: SetupState; onRated: () => void; onGoTo: (id: SetupStepId) => void }) {
  const router = useRouter();
  const { askQuery } = useSidebar();
  const [rated, setRated] = useState<'positive' | 'negative' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const done = state.steps.some((s) => s.id === 'first-question' && s.done);
  const questions = (state.starterQuestions.length > 0 ? state.starterQuestions : starterQuestionsFrom([])).slice(0, 3);
  const answer = state.answer;

  const ask = (question: string) => {
    askQuery(question);
    router.push('/');
  };

  const rate = async (rating: 'positive' | 'negative') => {
    if (!answer) return;
    setProblem(null);
    try {
      const res = await fetch('/api/message-feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messageId: answer.messageId, sessionId: answer.sessionId, rating }),
      });
      if (!res.ok) throw new Error();
      setRated(rating);
      if (rating === 'positive') onRated();
    } catch {
      setProblem('Could not save your answer');
    }
  };

  return (
    <>
      <StepQuestion
        title="Ask your first question"
        why="one real answer shows whether the setup works, and what still needs work."
        recommended="the first question below, drawn from your reporting tables."
      />
      {answer && !done && rated === null && (
        <div role="group" aria-label="Did this look right?" className="space-y-2 rounded-md border p-3">
          <p className="font-medium">Did this look right?</p>
          <p className="text-sm text-muted-foreground">
            Your latest answer: <Link href={`/chat/${answer.sessionId}`} className="underline">{answer.title ?? 'open it'}</Link>
          </p>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => void rate('positive')}>
              <ThumbsUp className="h-4 w-4" />
              Yes
            </Button>
            <Button variant="outline" size="sm" onClick={() => void rate('negative')}>
              <ThumbsDown className="h-4 w-4" />
              No
            </Button>
          </div>
          {problem && (
            <p role="alert" className="text-sm text-destructive">
              {problem}
            </p>
          )}
        </div>
      )}
      {rated === 'negative' && (
        <div role="status" className="space-y-2 rounded-md border p-3 text-sm">
          <p>Thanks. Most wrong answers come from one of these; fix it, then ask again:</p>
          <div className="flex flex-wrap gap-2">
            {FIXES.filter((id) => state.steps.some((s) => s.id === id)).map((id) => (
              <Button key={id} variant="outline" size="sm" onClick={() => onGoTo(id)}>
                {SETUP_STEP_LABELS[id]}
              </Button>
            ))}
          </div>
        </div>
      )}
      <ul aria-label="Suggested questions" className="space-y-2">
        {questions.map((question, i) => (
          <li key={question}>
            <button
              type="button"
              onClick={() => ask(question)}
              className="flex w-full flex-wrap items-center gap-2 rounded-md border p-3 text-left text-sm hover:bg-accent"
            >
              {question}
              {i === 0 && <Badge variant="secondary">Recommended</Badge>}
            </button>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Asking opens the chat. Come back with Continue setup on the home page to say whether the answer looked right.
      </p>
    </>
  );
}
