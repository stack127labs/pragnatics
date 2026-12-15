-- Accounts are made by an admin or manager with a starting password, which
-- the person must change when they first sign in (docs/trace-accounts.md,
-- section 3). Invite links are gone.
DROP TABLE "invites" CASCADE;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "must_change_password" boolean DEFAULT false NOT NULL;
