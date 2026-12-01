-- Billing currency per user (a Better Auth additional field; see src/worker/auth.ts).
ALTER TABLE "user" ADD COLUMN "currency" text NOT NULL DEFAULT 'USD';
