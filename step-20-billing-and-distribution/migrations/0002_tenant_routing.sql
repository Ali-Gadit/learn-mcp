-- D1 Migration 0002: Tenant routing metadata (resolved with auth membership once per request)
CREATE TABLE IF NOT EXISTS "tenant_routing" (
  "orgId" TEXT NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" TEXT NOT NULL DEFAULT 'shared' CHECK ("tier" IN ('shared', 'dedicated')),
  "dbBinding" TEXT NOT NULL DEFAULT 'HYPERDRIVE' CHECK ("dbBinding" IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
  "updatedAt" INTEGER NOT NULL
);
