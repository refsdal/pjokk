-- Queries backing internal/auth. These read and write Limen's own tables,
-- which is deliberate and confined to one package: the Session our API
-- middleware consumes needs columns Limen's Go types do not expose (our
-- additional user fields, the organization plugin's active_organization_id),
-- and two Service methods have no actor-free entry point in the organization
-- plugin's API. See internal/auth/auth.go for the reasoning per method.

-- name: GetAuthSession :one
-- One round trip for everything SessionFromRequest needs beyond the token
-- itself. Keyed by (token, user_id) so a token can never resolve against a
-- different user than the one Limen just validated it for.
SELECT
    u."id" AS user_id,
    COALESCE(u."name", '') AS name,
    u."email" AS email,
    COALESCE(u."role", '') AS role,
    u."banned" AS banned,
    COALESCE(s."active_organization_id", '') AS active_family_id
FROM "sessions" s
JOIN "users" u ON u."id" = s."user_id"
WHERE s."token" = $1 AND s."user_id" = $2;

-- name: GetSessionRecord :one
-- The session's id (Limen's UpdateSession needs it), its owner, its metadata
-- blob (JSON in a text column, the shape Limen's SessionSchema serialises)
-- and the expiry used to size the restored admin cookie.
SELECT
    "id" AS id,
    "user_id" AS user_id,
    COALESCE("metadata", '') AS metadata,
    "expires_at" AS expires_at
FROM "sessions"
WHERE "token" = $1;

-- name: IsSessionUserBanned :one
-- The banned guard in front of Limen's own routes. Keyed on the raw token so
-- the guard costs one round trip and has no session-validation side effects
-- (Limen's ValidateSession can extend a session's expiry as it goes).
SELECT u."banned"
FROM "sessions" s
JOIN "users" u ON u."id" = s."user_id"
WHERE s."token" = $1;

-- name: CreateImpersonation :exec
-- Server-only: the admin's session token never goes into session metadata,
-- which its owner can read back (see 00003_impersonation.sql).
INSERT INTO "impersonation" ("impersonated_token", "admin_token", "admin_id")
VALUES ($1, $2, $3);

-- name: GetImpersonation :one
SELECT "admin_token", "admin_id"
FROM "impersonation"
WHERE "impersonated_token" = $1;

-- name: DeleteImpersonation :exec
DELETE FROM "impersonation"
WHERE "impersonated_token" = $1;

-- name: CountFamilyMembership :one
-- The membership guard for SetActiveFamily. A bare count, not GetMembership:
-- the caller only needs "is this user in this family", and a session must
-- never be pointed at a family whose data its owner may not read.
SELECT COUNT(*)::int
FROM "organization_members"
WHERE "organization_id" = $1 AND "user_id" = $2;

-- name: GetFamilyMember :one
-- The member's own most-privileged role rides along in the same row, via
-- the same explicit admin/owner/other CASE order GetFamilyMembershipRole
-- (middleware.sql) and ListFamilyMembers (family.sql) use rather than a
-- lexicographic sort. RemoveMember/SetMemberRole need it for the
-- last-admin guard (see CountFamilyAdmins below) and would otherwise cost
-- a second round trip just to learn whether the target member is even a
-- candidate for that check.
SELECT
    om."id",
    om."organization_id",
    om."user_id",
    COALESCE(r."role", '') AS role
FROM "organization_members" om
LEFT JOIN LATERAL (
    SELECT omr."role"
    FROM "organization_member_roles" omr
    WHERE omr."member_id" = om."id"
    ORDER BY CASE omr."role"
        WHEN 'admin' THEN 0
        WHEN 'owner' THEN 1
        ELSE 2
    END, omr."role"
    LIMIT 1
) r ON true
WHERE om."organization_id" = $1 AND om."id" = $2;

-- name: CountFamilyAdmins :one
-- How many members in this family currently hold the admin/owner
-- privilege level (same CASE order as GetFamilyMember above). Backs the
-- last-admin guard in RemoveMember/SetMemberRole: removing or demoting the
-- sole admin/owner would leave a family that cannot manage its own
-- settings, invites, or deletes — a server-side mirror of the guard the
-- SPA already applies client-side.
SELECT COUNT(*)::int
FROM "organization_members" om
JOIN LATERAL (
    SELECT omr."role"
    FROM "organization_member_roles" omr
    WHERE omr."member_id" = om."id"
    ORDER BY CASE omr."role"
        WHEN 'admin' THEN 0
        WHEN 'owner' THEN 1
        ELSE 2
    END, omr."role"
    LIMIT 1
) r ON true
WHERE om."organization_id" = $1 AND r."role" IN ('admin', 'owner');

-- name: ClearActiveFamilyForUser :exec
-- Mirrors the organization plugin's own behaviour when a member is removed:
-- any session still pointing at that family is reset to "no active family",
-- so the next request cannot keep operating inside a family the user left.
UPDATE "sessions"
SET "active_organization_id" = NULL
WHERE "active_organization_id" = $1 AND "user_id" = $2;

-- name: DeleteFamilyMemberRoles :exec
DELETE FROM "organization_member_roles"
WHERE "organization_id" = $1 AND "member_id" = $2;

-- name: DeleteFamilyMember :exec
DELETE FROM "organization_members"
WHERE "organization_id" = $1 AND "id" = $2;

-- The deletes below are a removed member's own rows in that family — their
-- scheduled pushes (issue #92) and their days at home (issue #108) — run inside RemoveMember's transaction. None of these
-- tables references organization_members, so nothing cascades from the
-- membership, and a person who has left cannot reach the reminders routes
-- to delete their own. Each is scoped to the one family: the same person's
-- rows in another family they still belong to are theirs to keep.

-- name: DeleteMemberReminders :exec
DELETE FROM "reminder"
WHERE "family_id" = sqlc.arg(family_id) AND "user_id" = sqlc.arg(user_id);

-- name: DeleteMemberPushSnoozes :exec
DELETE FROM "push_snooze"
WHERE "family_id" = sqlc.arg(family_id) AND "user_id" = sqlc.arg(user_id);

-- name: DeleteMemberCareDays :exec
-- A removed member's days at home in that family, and the number they set
-- (issue #108): their own leave record, which leaves with them.
DELETE FROM "care_day"
WHERE "family_id" = sqlc.arg(family_id) AND "user_id" = sqlc.arg(user_id);

-- name: DeleteMemberCareDayQuota :exec
DELETE FROM "care_day_quota"
WHERE "family_id" = sqlc.arg(family_id) AND "user_id" = sqlc.arg(user_id);

-- name: ClearMemberPickupPlan :exec
-- A removed member stops being the planned pick-up in that family; the
-- day keeps its time. And their one-day exceptions go (daycare place spec).
UPDATE "daycare_pickup_plan" SET "user_id" = NULL
WHERE "family_id" = sqlc.arg(family_id) AND "user_id" = sqlc.arg(user_id);

-- name: DeleteMemberPickupOverrides :exec
DELETE FROM "daycare_pickup_override"
WHERE "family_id" = sqlc.arg(family_id) AND "user_id" = sqlc.arg(user_id);

-- name: DeleteMemberCalendarAssignments :exec
-- calendar_assignee has no family_id of its own; its event carries it.
DELETE FROM "calendar_assignee" ca
USING "calendar_event" e
WHERE e."id" = ca."event_id"
  AND e."family_id" = sqlc.arg(family_id)
  AND ca."user_id" = sqlc.arg(user_id);

-- name: InsertFamilyMemberRole :exec
INSERT INTO "organization_member_roles" ("member_id", "organization_id", "role")
VALUES ($1, $2, $3);

-- name: SetUserPassword :exec
-- Replace an account's password hash outright (the console's admin reset).
--
-- Limen's own credential plugin cannot express this: its SetPassword only
-- establishes a FIRST password (ErrPasswordAlreadySet otherwise) and its
-- UpdatePassword requires the CURRENT password, which an administrator
-- resetting a forgotten one does not have. The hash itself still comes from
-- Limen (cred.HashPassword), so the stored value is byte-compatible with
-- what its sign-in comparison expects; only the write is ours.
UPDATE "users" SET "password" = $2, "updated_at" = now() WHERE "id" = $1;

-- name: ImpersonationIsLive :one
-- Whether an impersonated session still has an operator behind it, for the
-- backstop in resolveSession: its `impersonation` row must still exist
-- (it cascades away with the operator's own session, 00003), name the same
-- operator as the session's impersonated_by marker, and that operator must
-- still be an unbanned system admin. An account that is gone fails the JOIN
-- and reads the same as one that lost the role. A NULL role never equals
-- anything, so it fails too.
SELECT EXISTS (
	SELECT 1
	FROM "impersonation" i
	JOIN "users" u ON u."id" = i."admin_id"
	WHERE i."impersonated_token" = sqlc.arg(impersonated_token)
		AND i."admin_id" = sqlc.arg(admin_id)
		AND u."role" = sqlc.arg(system_admin_role)::text
		AND NOT u."banned"
);

-- name: ListImpersonatedTokensByAdmin :many
-- Every live impersonated session this operator is driving.
--
-- Banning, deleting, or signing out a user revokes the sessions whose
-- user_id is theirs — which does NOT include a session they are
-- impersonating, since that one belongs to the target. Without this list
-- those sessions outlive the operator's own access. Served by
-- impersonation_admin_idx (00003_impersonation.sql).
SELECT "impersonated_token" FROM "impersonation" WHERE "admin_id" = $1;

-- name: ListImpersonatedTokensByAdminToken :many
-- The impersonated sessions started FROM one operator session: what signing
-- out that single session must end too. Same reason as the list above, one
-- session instead of one person. Served by impersonation_admin_token_idx
-- (00003_impersonation.sql).
SELECT "impersonated_token" FROM "impersonation" WHERE "admin_token" = $1;

-- name: GetUserRole :one
-- Backs allowOrgCreation (see auth.go): the system-admin role that opens
-- /admin lives on this column, not on any family membership.
SELECT COALESCE("role", '') FROM "users" WHERE "id" = $1;

-- name: CountMembershipsForUser :one
-- Every family this user belongs to, across ALL organizations — unlike
-- CountFamilyMembership (scoped to one organization_id), this backs
-- allowOrgCreation's "no existing family yet" self-serve-founding check.
SELECT COUNT(*)::int FROM "organization_members" WHERE "user_id" = $1;

-- name: SetSessionActiveOrg :exec
-- Persist a session's active organization directly (bypassing the org
-- plugin), used to auto-activate a returning user's fresh session in the
-- resolution path. WHERE active_organization_id IS NULL guards against
-- clobbering a family the user explicitly switched to in a concurrent
-- request.
UPDATE "sessions"
SET "active_organization_id" = $2
WHERE "token" = $1 AND "active_organization_id" IS NULL;

-- name: GetFamilyMembershipIDForUser :one
-- The membership row id a user holds in a family, which is what the member
-- writes are addressed by. GetFamilyMembershipRole (middleware.sql) answers
-- the tenancy question from the same pair but returns the role, not the id.
--
-- Used by CreateEmptyFamily to find the membership Limen insisted on
-- creating so it can be removed again; see that method for why an empty
-- family is a state worth reaching.
SELECT "id" FROM "organization_members"
WHERE "organization_id" = $1 AND "user_id" = $2;

-- name: ListUserSessions :many
-- One person's live sessions, for the operator console's user page
-- (internal/auth/sessions.go). Never the token: the console signs a session
-- out by id (GetUserSessionToken below), and the metadata blob is decoded in
-- Go for its user agent and impersonation marker only — the address digest
-- in it goes no further. Expired rows Limen has not swept yet are left out.
SELECT
    s."id",
    s."created_at",
    s."expires_at",
    s."last_access",
    COALESCE(s."metadata", '') AS metadata,
    COALESCE(s."active_organization_id", '') AS active_family_id,
    COALESCE(o."name", '') AS family_name
FROM "sessions" s
LEFT JOIN "organizations" o ON o."id" = s."active_organization_id"
WHERE s."user_id" = $1 AND s."expires_at" > now()
ORDER BY COALESCE(s."last_access", s."created_at") DESC, s."id" DESC;

-- name: GetUserSessionToken :one
-- The token behind one of a user's sessions, so it can be revoked through
-- Limen. Keyed by (id, user_id): a session id addressed under the wrong
-- person is simply not found.
SELECT "token" FROM "sessions" WHERE "id" = $1 AND "user_id" = $2;

-- name: ChangeUserEmail :exec
-- An operator's change of a login address (already normalised by the
-- caller). The unique index refuses a taken one (23505 → ErrEmailTaken).
-- email_verified_at is cleared: nobody has verified the new address, and
-- nothing in the pinned Limen (v0.2.1) gates sign-in on it.
UPDATE "users"
SET "email" = $2, "email_verified_at" = NULL, "updated_at" = now()
WHERE "id" = $1;
