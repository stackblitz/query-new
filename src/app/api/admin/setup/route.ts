import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { getOrgSection } from '@/lib/org-config/current';
import { latestAnswer, type LatestAnswer } from '@/lib/setup/first-answer';
import { setupProgress, SHEET_QUESTIONS } from '@/lib/setup/progress';
import type { SetupStep } from '@/lib/setup/steps';
import { isWarehouseConfigured } from '@/lib/warehouse/adapters/snowflake/resolve';

// GET: the guided setup's state for /get-started: each step and
// whether it is done (src/lib/setup/progress.ts), the org's starter questions
// for "Ask your first question", and the admin's latest answer for its "Did
// this look right?". Admin-only. Nothing about the flow is stored: it reads
// what each step saves.

export interface SetupState {
  /** Empty for an install its pack sets up (packManaged). */
  steps: SetupStep[];
  packManaged: boolean;
  starterQuestions: string[];
  answer: LatestAnswer | null;
}

export async function GET() {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { orgId, profileId } = admin;

  // A check that throws reads as not connected: the step offers to connect one.
  const warehouse = await isWarehouseConfigured(orgId).catch(() => false);
  const [progress, org, answer] = await Promise.all([
    setupProgress(orgId, warehouse),
    getOrgSection(orgId, 'org').catch(() => undefined),
    latestAnswer(orgId, profileId),
  ]);
  const starterQuestions = org?.starterQuestions?.length ? org.starterQuestions : progress?.spreadsheet ? SHEET_QUESTIONS : [];
  return NextResponse.json({ steps: progress?.steps ?? [], packManaged: progress === null, starterQuestions, answer } satisfies SetupState);
}
