-- Databases from the ailab-shanghai releases already have this value.
ALTER TYPE "BlobStorageIntegrationFileType" ADD VALUE IF NOT EXISTS 'PARQUET';
