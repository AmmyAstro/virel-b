
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { generateQueryEmbedding } from "./embedding.service";

export interface RetrievedChunk {
  id: string;
  content: string;
  pageNumber: number;
  chunkIndex: number;
  distance: number;
  score: number;
  matchedBy: string;
}

const VECTOR_CANDIDATES = 20;
const KEYWORD_CANDIDATES = 20;
const FINAL_TOP_K = 12;
const RRF_CONSTANT = 60;

const STOP_WORDS = new Set([
  "the",
  "is",
  "are",
  "was",
  "were",
  "what",
  "which",
  "who",
  "where",
  "when",
  "why",
  "how",
  "does",
  "do",
  "did",
  "can",
  "could",
  "would",
  "should",
  "any",
  "all",
  "some",
  "tell",
  "me",
  "about",
  "from",
  "with",
  "this",
  "that",
  "there",
  "their",
  "them",
  "and",
  "for",
  "has",
  "have",
  "had",
  "related",
  "please",
]);

function extractSearchTerms(question: string): string[] {
  const words = question
    .toLowerCase()
    .match(/[\p{L}\p{N}]{3,}/gu) ?? [];

  return [
    ...new Set(
      words.filter((word) => !STOP_WORDS.has(word))
    ),
  ].slice(0, 10);
}

export async function retrieveRelevantChunks(
  userId: string,
  documentId: string,
  question: string
): Promise<RetrievedChunk[]> {
  const normalizedQuestion = question.trim();

  if (!userId || !documentId) {
    throw new Error("User ID and document ID are required");
  }

  if (!normalizedQuestion) {
    throw new Error("Question cannot be empty");
  }

  // 1. Verify document ownership.
  const document = await prisma.document.findFirst({
    where: {
      id: documentId,
      userId,
      isDeleted: false,
    },
    select: {
      id: true,
    },
  });

  if (!document) {
    throw new Error("Document not found or not accessible");
  }

  // 2. Find active, ready version.
  const activeVersion = await prisma.documentVersion.findFirst({
    where: {
      documentId: document.id,
      isActive: true,
      status: "READY",
    },
    select: {
      id: true,
    },
  });

  if (!activeVersion) {
    throw new Error("Document has no active, ready version");
  }

  // 3. Create semantic query embedding.
  const queryEmbedding =
    await generateQueryEmbedding(normalizedQuestion);

  if (
    queryEmbedding.length !== 1536 ||
    queryEmbedding.some((value) => !Number.isFinite(value))
  ) {
    throw new Error("Invalid query embedding dimensions or values");
  }

  // 4. Extract exact keywords from the question.
  const searchTerms = extractSearchTerms(normalizedQuestion);

  // Include the complete phrase as well as individual keywords.
  const keywordPatterns = [
    ...new Set([
      normalizedQuestion.toLowerCase(),
      ...searchTerms,
    ]),
  ];

  const keywordConditions = keywordPatterns.map((term) =>
    Prisma.sql`
      dc."content" ILIKE ${`%${term}%`}
    `
  );

  const keywordFilter = Prisma.join(
    keywordConditions,
    " OR "
  );

  // Score a chunk by how many search terms it contains.
  const keywordScoreExpression = Prisma.join(
    searchTerms.map((term) =>
      Prisma.sql`
        (
          CASE
            WHEN dc."content" ILIKE ${`%${term}%`}
            THEN 1
            ELSE 0
          END
        )
      `
    ),
    " + "
  );

  // 5. Hybrid retrieval:
  //    A. Vector similarity
  //    B. Exact keyword matching
  //    C. Reciprocal Rank Fusion
  const chunks = await prisma.$queryRaw<RetrievedChunk[]>`
    WITH scoped_chunks AS (
      SELECT
        dc."id",
        dc."content",
        dc."pageNumber",
        dc."chunkIndex",
        dc."embedding"
      FROM "DocumentChunk" dc
      INNER JOIN "DocumentVersion" dv
        ON dv."id" = dc."documentVersionId"
      INNER JOIN "Document" d
        ON d."id" = dv."documentId"
      WHERE
        dv."id" = ${activeVersion.id}
        AND dv."documentId" = ${documentId}
        AND dv."isActive" = true
        AND dv."status" = 'READY'
        AND d."userId" = ${userId}
        AND d."isDeleted" = false
    ),

    vector_ranked AS (
      SELECT
        sc."id",
        sc."content",
        sc."pageNumber",
        sc."chunkIndex",
        (
          sc."embedding" <=> ${JSON.stringify(queryEmbedding)}::vector
        )::float8 AS distance,

        ROW_NUMBER() OVER (
          ORDER BY
            sc."embedding" <=> ${JSON.stringify(queryEmbedding)}::vector
        ) AS search_rank

      FROM scoped_chunks sc
      WHERE sc."embedding" IS NOT NULL

      ORDER BY
        sc."embedding" <=> ${JSON.stringify(queryEmbedding)}::vector

      LIMIT ${VECTOR_CANDIDATES}
    ),

    keyword_ranked AS (
      SELECT
        dc."id",
        dc."content",
        dc."pageNumber",
        dc."chunkIndex",
        NULL::float8 AS distance,

        ROW_NUMBER() OVER (
          ORDER BY
            (${keywordScoreExpression}) DESC,
            dc."pageNumber" ASC,
            dc."chunkIndex" ASC
        ) AS search_rank

      FROM scoped_chunks dc

      WHERE ${keywordFilter}

      ORDER BY
        (${keywordScoreExpression}) DESC,
        dc."pageNumber" ASC,
        dc."chunkIndex" ASC

      LIMIT ${KEYWORD_CANDIDATES}
    ),

    combined_results AS (
      SELECT
        "id",
        "content",
        "pageNumber",
        "chunkIndex",
        distance,
        search_rank,
        'semantic'::text AS matched_by
      FROM vector_ranked

      UNION ALL

      SELECT
        "id",
        "content",
        "pageNumber",
        "chunkIndex",
        distance,
        search_rank,
        'keyword'::text AS matched_by
      FROM keyword_ranked
    ),

    fused_results AS (
      SELECT
        "id",
        "content",
        "pageNumber",
        "chunkIndex",

        COALESCE(
          MIN(distance),
          1.0
        )::float8 AS distance,

        SUM(
          1.0 / (${RRF_CONSTANT} + search_rank)
        )::float8 AS score,

        STRING_AGG(
          DISTINCT matched_by,
          ','
        ) AS "matchedBy"

      FROM combined_results

      GROUP BY
        "id",
        "content",
        "pageNumber",
        "chunkIndex"
    )

    SELECT
      "id",
      "content",
      "pageNumber",
      "chunkIndex",
      distance,
      score,
      "matchedBy"

    FROM fused_results

    ORDER BY score DESC

    LIMIT ${FINAL_TOP_K}
  `;

  console.log("Hybrid retrieval:", {
    documentId,
    searchTerms,
    vectorCandidates: VECTOR_CANDIDATES,
    keywordCandidates: KEYWORD_CANDIDATES,
    returnedChunks: chunks.length,
    matchedPages: [...new Set(
      chunks.map((chunk) => chunk.pageNumber)
    )],
  });

  return chunks;
}
