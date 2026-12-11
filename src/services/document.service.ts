
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "crypto";

import { prisma } from "../lib/prisma";
import { env } from "../config/env";
import {
  extractPdfPages,
  chunkPages,
} from "./document-processing.service";
import { generateEmbedding } from "./embedding.service";

const uploadDirectory = path.resolve(
  process.cwd(),
  env.UPLOAD_DIR
);

const MAX_TOKENS_PER_BATCH = 5000;
const MAX_TOKENS_PER_MINUTE = 25000;
const WINDOW_MS = 60_000;
const MAX_EMBEDDING_RETRIES = 3;

const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function ensureUploadDirectory() {
  await fs.mkdir(uploadDirectory, { recursive: true });
}

function createTokenBatches<T extends { tokenCount: number }>(
  chunks: T[],
  maxTokens: number
): T[][] {
  const batches: T[][] = [];
  let currentBatch: T[] = [];
  let currentTokens = 0;

  for (const chunk of chunks) {
    if (
      currentBatch.length > 0 &&
      currentTokens + chunk.tokenCount > maxTokens
    ) {
      batches.push(currentBatch);
      currentBatch = [];
      currentTokens = 0;
    }

    currentBatch.push(chunk);
    currentTokens += chunk.tokenCount;
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }

  return batches;
}

function isRateLimitError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : String(error);

  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status?: unknown }).status)
      : undefined;

  return (
    status === 429 ||
    message.includes("429") ||
    message.includes("RESOURCE_EXHAUSTED")
  );
}

function getRetryDelay(error: unknown): number {
  const message =
    error instanceof Error ? error.message : String(error);

  const retryDelay =
    message.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i) ||
    message.match(/retry in\s+([\d.]+)s/i);

  if (retryDelay) {
    return Math.ceil(Number(retryDelay[1]) * 1000) + 1000;
  }

  return WINDOW_MS;
}

function validateEmbedding(
  embedding: number[]
): void {
  if (
    embedding.length !== 1536 ||
    embedding.some((value) => !Number.isFinite(value))
  ) {
    throw new Error(
      "Invalid embedding: expected 1536 finite numeric values"
    );
  }
}

async function createCleanupJob(
  storagePath: string,
  documentId?: string,
  versionId?: string
) {
  await prisma.fileCleanupJob.upsert({
    where: { storagePath },
    create: {
      storagePath,
      documentId,
      versionId,
      status: "PENDING",
      nextAttemptAt: new Date(),
    },
    update: {
      status: "PENDING",
      nextAttemptAt: new Date(),
      lastError: null,
      completedAt: null,
    },
  });
}

async function processCleanupJob(jobId: string) {
  const job = await prisma.fileCleanupJob.findUnique({
    where: { id: jobId },
  });

  if (!job || job.status === "COMPLETED") {
    return;
  }

  try {
    await fs.unlink(job.storagePath);

    await prisma.fileCleanupJob.update({
      where: { id: job.id },
      data: {
        status: "COMPLETED",
        completedAt: new Date(),
        lastError: null,
      },
    });
  } catch (error) {
    const isMissingFile =
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT";

    if (isMissingFile) {
      await prisma.fileCleanupJob.update({
        where: { id: job.id },
        data: {
          status: "COMPLETED",
          completedAt: new Date(),
          lastError: null,
        },
      });

      return;
    }

    const attempts = job.attempts + 1;
    const retryDelay = Math.min(
      60_000 * 2 ** Math.min(attempts - 1, 6),
      60 * 60 * 1000
    );

    await prisma.fileCleanupJob.update({
      where: { id: job.id },
      data: {
        status: "FAILED",
        attempts,
        nextAttemptAt: new Date(Date.now() + retryDelay),
        lastError:
          error instanceof Error
            ? error.message.slice(0, 2000)
            : "Unknown file cleanup error",
      },
    });

    console.error("File cleanup failed:", {
      jobId: job.id,
      attempts,
      error,
    });
  }
}

/**
 * Uploads and indexes a PDF.
 *
 * This creates the initial DocumentVersion (versionNumber = 1).
 * Re-upload/version history is intentionally not implemented yet.
 */
export async function processPdfUpload(
  userId: string,
  originalName: string,
  buffer: Buffer
) {
  if (!userId) {
    throw new Error("Authenticated user is required");
  }

  if (!buffer.length) {
    throw new Error("PDF file is empty");
  }

  await ensureUploadDirectory();

  const documentId = randomUUID();
  const versionId = randomUUID();

  // Never use the original filename as a physical storage filename.
  const storagePath = path.join(
    uploadDirectory,
    `${versionId}.pdf`
  );

  let documentCreated = false;

  try {
    // Extract and chunk before storing the PDF.
    const pages = await extractPdfPages(buffer);

    if (!pages.length) {
      throw new Error(
        "No readable text found. Scanned PDFs require OCR support."
      );
    }

    const chunks = chunkPages(pages);

    if (!chunks.length) {
      throw new Error("Unable to create document chunks");
    }

    await fs.writeFile(storagePath, buffer, {
      flag: "wx",
    });

    // Create the logical document and its initial version.
    const { document, version } = await prisma.$transaction(
      async (tx) => {
        const createdDocument = await tx.document.create({
          data: {
            id: documentId,
            userId,
            name: originalName,
          },
        });

        const createdVersion = await tx.documentVersion.create({
          data: {
            id: versionId,
            documentId,
            versionNumber: 1,
            originalName,
            mimeType: "application/pdf",
            size: BigInt(buffer.length),
            storagePath,
            status: "PROCESSING",
            isActive: false,
          },
        });

        return {
          document: createdDocument,
          version: createdVersion,
        };
      }
    );

    documentCreated = true;

    // Generate embeddings in token-aware batches.
    const batches = createTokenBatches(
      chunks,
      MAX_TOKENS_PER_BATCH
    );

    let windowStart = Date.now();
    let tokensUsed = 0;

    for (
      let batchIndex = 0;
      batchIndex < batches.length;
      batchIndex++
    ) {
      const batch = batches[batchIndex];

      const batchTokens = batch.reduce(
        (total, chunk) => total + chunk.tokenCount,
        0
      );

      if (batchTokens > MAX_TOKENS_PER_MINUTE) {
        throw new Error(
          "A single embedding batch exceeds the configured token budget"
        );
      }

      // Enforce the local per-minute token budget.
      if (tokensUsed + batchTokens > MAX_TOKENS_PER_MINUTE) {
        const elapsed = Date.now() - windowStart;
        const remaining = Math.max(0, WINDOW_MS - elapsed);

        if (remaining > 0) {
          console.log(
            `Embedding quota: waiting ${Math.ceil(remaining / 1000)} seconds`
          );

          await sleep(remaining);
        }

        windowStart = Date.now();
        tokensUsed = 0;
      }

      console.log(
        `Embedding batch ${batchIndex + 1}/${batches.length} (${batchTokens} tokens)`
      );

      let embeddings: number[][] | undefined;

      for (
        let attempt = 1;
        attempt <= MAX_EMBEDDING_RETRIES;
        attempt++
      ) {
        try {
          embeddings = await generateEmbedding(
            batch.map((chunk) => chunk.content)
          );

          break;
        } catch (error) {
          if (
            !isRateLimitError(error) ||
            attempt === MAX_EMBEDDING_RETRIES
          ) {
            throw error;
          }

          const retryDelay = getRetryDelay(error);

          console.log(
            `Embedding rate limit. Retry ${attempt}/${MAX_EMBEDDING_RETRIES - 1} after ${Math.ceil(retryDelay / 1000)} seconds`
          );

          await sleep(retryDelay);

          windowStart = Date.now();
          tokensUsed = 0;
        }
      }

      if (!embeddings || embeddings.length !== batch.length) {
        throw new Error(
          "Embedding count does not match chunk count"
        );
      }

      embeddings.forEach(validateEmbedding);

      // Save each chunk and its corresponding vector atomically.
      await prisma.$transaction(async (tx) => {
        for (let i = 0; i < batch.length; i++) {
          const chunk = batch[i];
          const embedding = embeddings![i];

          await tx.$executeRaw`
            INSERT INTO "DocumentChunk"
              (
                "id",
                "documentVersionId",
                "chunkIndex",
                "content",
                "pageNumber",
                "tokenCount",
                "embedding",
                "createdAt"
              )
            VALUES (
              ${randomUUID()},
              ${version.id},
              ${chunk.chunkIndex},
              ${chunk.content},
              ${chunk.pageNumber},
              ${chunk.tokenCount},
              ${JSON.stringify(embedding)}::vector,
              NOW()
            )
          `;
        }
      });

      tokensUsed += batchTokens;
    }

    // Activate only after all chunks and embeddings are saved.
    const readyVersion = await prisma.documentVersion.update({
      where: { id: version.id },
      data: {
        status: "READY",
        isActive: true,
      },
      select: {
        id: true,
        versionNumber: true,
        originalName: true,
        mimeType: true,
        size: true,
        status: true,
        createdAt: true,
      },
    });

    return {
      id: document.id,
      name: document.name,
      versionId: readyVersion.id,
      originalName: readyVersion.originalName,
      mimeType: readyVersion.mimeType,
      size: readyVersion.size.toString(),
      status: readyVersion.status,
      version: readyVersion.versionNumber,
      createdAt: document.createdAt,
      chunkCount: chunks.length,
    };
  } catch (error) {
    // Remove partially indexed database records.
    if (documentCreated) {
      await prisma.document
        .deleteMany({
          where: {
            id: documentId,
            userId,
          },
        })
        .catch((cleanupError) => {
          console.error(
            "Failed to roll back partially uploaded document:",
            cleanupError
          );
        });
    }

    // Remove the physical PDF. If this fails, persist a cleanup job.
    try {
      await fs.unlink(storagePath);
    } catch (fileError) {
      const isMissingFile =
        fileError instanceof Error &&
        "code" in fileError &&
        (fileError as NodeJS.ErrnoException).code === "ENOENT";

      if (!isMissingFile) {
        try {
          await createCleanupJob(
            storagePath,
            documentId,
            versionId
          );
        } catch (jobError) {
          console.error(
            "Could not schedule failed-upload file cleanup:",
            jobError
          );
        }
      }
    }

    throw error;
  }
}

/**
 * Returns only documents belonging to the authenticated user.
 */
export async function listUserDocuments(userId: string) {
  const documents = await prisma.document.findMany({
    where: {
      userId,
      isDeleted: false,
    },
    orderBy: {
      createdAt: "desc",
    },
    select: {
      id: true,
      name: true,
      createdAt: true,
      versions: {
        orderBy: {
          versionNumber: "desc",
        },
        take: 1,
        select: {
          id: true,
          versionNumber: true,
          originalName: true,
          mimeType: true,
          size: true,
          status: true,
          isActive: true,
          createdAt: true,
          _count: {
            select: {
              chunks: true,
            },
          },
        },
      },
    },
  });

  return documents.map((document) => {
    const version = document.versions[0];

    return {
      id: document.id,
      name: document.name,
      originalName: version?.originalName ?? document.name,
      mimeType: version?.mimeType ?? null,
      size: version?.size.toString() ?? null,
      status: version?.status ?? "PROCESSING",
      version: version?.versionNumber ?? null,
      versionId: version?.id ?? null,
      isActive: version?.isActive ?? false,
      createdAt: document.createdAt,
      chunkCount: version?._count.chunks ?? 0,
    };
  });
}

/**
 * Deletes document metadata and schedules physical file cleanup.
 * Cleanup jobs survive because FileCleanupJob has no foreign key.
 */
export async function deleteUserDocument(
  userId: string,
  documentId: string
) {
  const document = await prisma.document.findFirst({
    where: {
      id: documentId,
      userId,
      isDeleted: false,
    },
    select: {
      id: true,
      versions: {
        select: {
          id: true,
          storagePath: true,
        },
      },
    },
  });

  if (!document) {
    return false;
  }

  // Create cleanup jobs and delete DB records in one transaction.
  const cleanupJobs = await prisma.$transaction(async (tx) => {
    const jobs = [];

    for (const version of document.versions) {
      const job = await tx.fileCleanupJob.upsert({
        where: {
          storagePath: version.storagePath,
        },
        create: {
          storagePath: version.storagePath,
          documentId: document.id,
          versionId: version.id,
          status: "PENDING",
          nextAttemptAt: new Date(),
        },
        update: {
          status: "PENDING",
          nextAttemptAt: new Date(),
          lastError: null,
          completedAt: null,
        },
      });

      jobs.push(job);
    }

    await tx.document.delete({
      where: {
        id: document.id,
      },
    });

    return jobs;
  });

  // Attempt physical deletion immediately.
  // Failed deletions remain recorded for retry.
  for (const job of cleanupJobs) {
    await processCleanupJob(job.id);
  }

  return true;
}

/**
 * Retry due cleanup jobs.
 * This can later be called by a scheduled worker/cron task.
 */
export async function retryPendingFileCleanupJobs(
  limit = 20
) {
  const jobs = await prisma.fileCleanupJob.findMany({
    where: {
      status: {
        in: ["PENDING", "FAILED"],
      },
      nextAttemptAt: {
        lte: new Date(),
      },
    },
    orderBy: {
      nextAttemptAt: "asc",
    },
    take: limit,
    select: {
      id: true,
    },
  });

  for (const job of jobs) {
    await processCleanupJob(job.id);
  }

  return {
    processed: jobs.length,
  };
}
