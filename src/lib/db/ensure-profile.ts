import { db } from './index';
import { profiles } from './schema';
import { and, eq, isNotNull } from 'drizzle-orm';
import { normalizeEmail } from '@/lib/auth/validation';

/**
 * Whether `email` (normalised first, as ensureProfile does) is an account that
 * has signed in. A profile alone isn't one: invites create profiles for
 * addresses that never signed in.
 */
export async function hasSignedIn(email: string): Promise<boolean> {
  const [row] = await db
    .select({ id: profiles.id })
    .from(profiles)
    .where(and(eq(profiles.email, normalizeEmail(email)), isNotNull(profiles.signedInAt)))
    .limit(1);
  return Boolean(row);
}

/** Stamps a completed sign-in on the profile (hasSignedIn). */
export async function recordSignIn(profileId: string): Promise<void> {
  await db.update(profiles).set({ signedInAt: new Date() }).where(eq(profiles.id, profileId));
}

/**
 * Ensures a profile row exists for the given user email.
 * Returns the existing or newly created profile.
 *
 * The email is normalised first: callers pass invite and impersonation input
 * as typed, and profiles.email is unique case-sensitively, so 'Bob@x.com'
 * would otherwise create a second profile beside the signed-in 'bob@x.com'.
 */
export async function ensureProfile(user: { email: string }) {
  const email = normalizeEmail(user.email);

  const existing = await db
    .select({ id: profiles.id, email: profiles.email })
    .from(profiles)
    .where(eq(profiles.email, email))
    .limit(1);

  if (existing.length > 0) return existing[0];

  const [created] = await db
    .insert(profiles)
    .values({
      email,
    })
    .onConflictDoNothing()
    .returning({ id: profiles.id, email: profiles.email });

  // In case of race condition where onConflictDoNothing returns nothing
  if (!created) {
    const [found] = await db
      .select({ id: profiles.id, email: profiles.email })
      .from(profiles)
      .where(eq(profiles.email, email))
      .limit(1);
    return found;
  }

  return created;
}
