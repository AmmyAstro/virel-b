
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { getEncoding } from "js-tiktoken";

const encoding = getEncoding("cl100k_base");

export interface ExtractedChunk {
  content: string;
  pageNumber: number;
  chunkIndex: number;
  tokenCount: number;
}

export async function extractPdfPages(buffer: Buffer) {
  const pdf = await getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
  }).promise;

  const pages: { pageNumber: number; text: string }[] = [];

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();

    const text = content.items
      .map((item: any) => ("str" in item ? item.str : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

    if (text) {
      pages.push({ pageNumber, text });
    }
  }

  return pages;
}

export function chunkPages(
  pages: { pageNumber: number; text: string }[],
  chunkSize = 800,
  overlap = 120
): ExtractedChunk[] {
  if (overlap >= chunkSize) {
    throw new Error("Chunk overlap must be smaller than chunk size");
  }

  const chunks: ExtractedChunk[] = [];
  let chunkIndex = 0;

  for (const page of pages) {
    const tokens = encoding.encode(page.text);

    for (let start = 0; start < tokens.length;) {
      const end = Math.min(start + chunkSize, tokens.length);
      const chunkTokens = tokens.slice(start, end);
      const content = encoding.decode(chunkTokens);

      if (content.trim()) {
        chunks.push({
          content,
          pageNumber: page.pageNumber,
          chunkIndex: chunkIndex++,
          tokenCount: chunkTokens.length,
        });
      }

      if (end >= tokens.length) break;
      start = end - overlap;
    }
  }

  return chunks;
}
