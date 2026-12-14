-- Before org-wide sharing existed, inviting a whole domain (*@domain) to a chat stored a
-- literal profile with that email as a member, which granted nobody anything.
-- Honor editor invites as the org flag, then drop every wildcard member row so
-- it stops showing up as a participant. The profile rows are left alone.
-- A dashboard's chat session is skipped: its flag mirrors the dashboard's, and
-- setting it alone would open the chat while the dashboard stayed owner-only.
UPDATE "app"."sessions" SET "org_can_edit" = true
WHERE "id" IN (
  SELECT sm."session_id" FROM "app"."session_members" sm
  JOIN "app"."profiles" p ON p."id" = sm."user_id"
  WHERE lower(trim(p."email")) LIKE '*@%' AND sm."role" = 'editor'
)
AND "id" NOT IN (SELECT "session_id" FROM "app"."dashboards");--> statement-breakpoint
DELETE FROM "app"."session_members"
WHERE "user_id" IN (
  SELECT "id" FROM "app"."profiles" WHERE lower(trim("email")) LIKE '*@%'
);
