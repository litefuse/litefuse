-- Permission level of a project API key. Existing keys keep full access.
CREATE TYPE "ApiKeyPermission" AS ENUM ('FULL', 'INGESTION', 'VIEWER');

ALTER TABLE "api_keys" ADD COLUMN "permission" "ApiKeyPermission" NOT NULL DEFAULT 'FULL';
