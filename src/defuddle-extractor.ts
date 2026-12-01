import { Defuddle } from "defuddle/node";
import { parseHTML } from "linkedom";

export interface DefuddleExtractionResult {
  markdown: string;
  title?: string;
  author?: string;
  publishedAt?: string;
}

export interface DefuddleExtractionOptions {
  preserveImages?: boolean;
  baseUrl?: string;
}

/**
 * Extract clean article Markdown from raw HTML using Defuddle + linkedom.
 * Returns null if extraction fails or yields insufficient content so callers
 * can fall back to Readability + Turndown.
 */
export async function extractMarkdownWithDefuddle(
  htmlText: string,
  options?: DefuddleExtractionOptions,
): Promise<DefuddleExtractionResult | null> {
  try {
    const dom = parseHTML(htmlText) as unknown as {
      document?: Parameters<typeof Defuddle>[0];
    };
    if (!dom.document) return null;

    const parsed = await Defuddle(dom.document, options?.baseUrl || "", {
      markdown: true,
      removeImages: options?.preserveImages === false,
    });

    const body = (parsed.content || "").trim();
    if (body.length < 80) return null;

    const title = parsed.title?.trim() || "";
    const author = parsed.author?.trim() || "";
    const publishedAt = parsed.published?.trim() || "";

    const parts: string[] = [];
    const hasLeadingH1 = /^#\s+\S/.test(body);
    if (title && !hasLeadingH1) {
      parts.push(`# ${title}`);
    }
    if (author && !/^\*By\s+/im.test(body)) {
      parts.push(`*By ${author}*`);
    }
    parts.push(body);

    return {
      markdown: parts.join("\n\n"),
      title: title || undefined,
      author: author || undefined,
      publishedAt: publishedAt || undefined,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[Defuddle] Extraction failed, falling back: ${message}`);
    return null;
  }
}
