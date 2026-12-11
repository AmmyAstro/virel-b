-- Create enums
CREATE TYPE "MessageRole" AS ENUM ('USER', 'ASSISTANT');

CREATE TYPE "CleanupStatus" AS ENUM (
    'PENDING',
    'PROCESSING',
    'COMPLETED',
    'FAILED'
);

-- Drop old constraints and indexes
ALTER TABLE "DocumentChunk"
DROP CONSTRAINT "DocumentChunk_documentId_fkey";

DROP INDEX "Document_userId_status_idx";
DROP INDEX "DocumentChunk_documentId_chunkIndex_key";
DROP INDEX "DocumentChunk_documentId_idx";

-- Create version table
CREATE TABLE "DocumentVersion" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "originalName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" BIGINT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "status" "DocumentStatus" NOT NULL DEFAULT 'PROCESSING',
    "isActive" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DocumentVersion_pkey" PRIMARY KEY ("id")
);

-- Preserve existing document data as version records
INSERT INTO "DocumentVersion" (
    "id",
    "documentId",
    "versionNumber",
    "originalName",
    "mimeType",
    "size",
    "storagePath",
    "status",
    "isActive",
    "createdAt",
    "updatedAt"
)
SELECT
    "id",
    "id",
    "version",
    "originalName",
    "mimeType",
    "size",
    "storagePath",
    "status",
    true,
    "createdAt",
    "updatedAt"
FROM "Document";

-- Add nullable version reference first
ALTER TABLE "DocumentChunk"
ADD COLUMN "documentVersionId" TEXT;

-- Map existing chunks to their document version
UPDATE "DocumentChunk" AS dc
SET "documentVersionId" = dv."id"
FROM "DocumentVersion" AS dv
WHERE dv."documentId" = dc."documentId";

-- Stop migration if any chunk remains unmapped
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM "DocumentChunk"
        WHERE "documentVersionId" IS NULL
    ) THEN
        RAISE EXCEPTION
        'Migration stopped: some chunks could not be mapped to document versions.';
    END IF;
END $$;

ALTER TABLE "DocumentChunk"
ALTER COLUMN "documentVersionId" SET NOT NULL;

-- Remove old document file metadata after preserving it
ALTER TABLE "Document"
DROP COLUMN "mimeType",
DROP COLUMN "originalName",
DROP COLUMN "size",
DROP COLUMN "status",
DROP COLUMN "storagePath",
DROP COLUMN "version",
ADD COLUMN "deletedAt" TIMESTAMP(3),
ADD COLUMN "isDeleted" BOOLEAN NOT NULL DEFAULT false;

-- Create chat session and message tables
CREATE TABLE "ChatSession" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "title" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ChatSession_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ChatMessage" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "role" "MessageRole" NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ChatMessage_pkey" PRIMARY KEY ("id")
);

-- Create cleanup job table
CREATE TABLE "FileCleanupJob" (
    "id" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "documentId" TEXT,
    "versionId" TEXT,
    "status" "CleanupStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "FileCleanupJob_pkey" PRIMARY KEY ("id")
);

-- Create indexes
CREATE UNIQUE INDEX "DocumentVersion_storagePath_key"
ON "DocumentVersion"("storagePath");

CREATE INDEX "DocumentVersion_documentId_status_idx"
ON "DocumentVersion"("documentId", "status");

CREATE INDEX "DocumentVersion_documentId_isActive_idx"
ON "DocumentVersion"("documentId", "isActive");

CREATE UNIQUE INDEX "DocumentVersion_documentId_versionNumber_key"
ON "DocumentVersion"("documentId", "versionNumber");

CREATE INDEX "ChatSession_userId_createdAt_idx"
ON "ChatSession"("userId", "createdAt");

CREATE INDEX "ChatSession_documentId_idx"
ON "ChatSession"("documentId");

CREATE INDEX "ChatMessage_sessionId_createdAt_idx"
ON "ChatMessage"("sessionId", "createdAt");

CREATE UNIQUE INDEX "FileCleanupJob_storagePath_key"
ON "FileCleanupJob"("storagePath");

CREATE INDEX "FileCleanupJob_status_nextAttemptAt_idx"
ON "FileCleanupJob"("status", "nextAttemptAt");

CREATE INDEX "Document_userId_isDeleted_idx"
ON "Document"("userId", "isDeleted");

CREATE INDEX "DocumentChunk_documentVersionId_idx"
ON "DocumentChunk"("documentVersionId");

CREATE UNIQUE INDEX "DocumentChunk_documentVersionId_chunkIndex_key"
ON "DocumentChunk"("documentVersionId", "chunkIndex");

-- Add foreign keys
ALTER TABLE "DocumentVersion"
ADD CONSTRAINT "DocumentVersion_documentId_fkey"
FOREIGN KEY ("documentId")
REFERENCES "Document"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DocumentChunk"
ADD CONSTRAINT "DocumentChunk_documentVersionId_fkey"
FOREIGN KEY ("documentVersionId")
REFERENCES "DocumentVersion"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ChatSession"
ADD CONSTRAINT "ChatSession_userId_fkey"
FOREIGN KEY ("userId")
REFERENCES "User"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ChatSession"
ADD CONSTRAINT "ChatSession_documentId_fkey"
FOREIGN KEY ("documentId")
REFERENCES "Document"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ChatMessage"
ADD CONSTRAINT "ChatMessage_sessionId_fkey"
FOREIGN KEY ("sessionId")
REFERENCES "ChatSession"("id")
ON DELETE CASCADE ON UPDATE CASCADE;
