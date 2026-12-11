
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY!,
});

const EMBEDDING_MODEL = "gemini-embedding-001";
const EMBEDDING_DIMENSIONS = 1536;

// Used when uploading PDF chunks
export async function generateEmbedding(texts: string[]) {
  const response = await ai.models.embedContent({
    model: EMBEDDING_MODEL,
    contents: texts,
    config: {
      taskType: "RETRIEVAL_DOCUMENT",
      outputDimensionality: EMBEDDING_DIMENSIONS,
    },
  });

  const embeddings = response.embeddings?.map(
    (item) => item.values
  );

  if (
    !embeddings ||
    embeddings.length !== texts.length ||
    embeddings.some(
      (item) => !item || item.length !== EMBEDDING_DIMENSIONS
    )
  ) {
    throw new Error("Invalid document embeddings received from Gemini");
  }

  return embeddings as number[][];
}

// Used when asking a question
export async function generateQueryEmbedding(question: string) {
  const response = await ai.models.embedContent({
    model: EMBEDDING_MODEL,
    contents: question,
    config: {
      taskType: "RETRIEVAL_QUERY",
      outputDimensionality: EMBEDDING_DIMENSIONS,
    },
  });

  const embedding = response.embeddings?.[0]?.values;

  if (!embedding || embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new Error("Invalid query embedding received from Gemini");
  }

  return embedding;
}
