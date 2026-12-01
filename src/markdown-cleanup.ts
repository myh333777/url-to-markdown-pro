export interface MarkdownCleanupResult {
  markdown: string;
  title?: string;
  author?: string;
  publishedAt?: string;
}

export interface MarkdownCleanupOptions {
  title?: string;
  author?: string;
  publishedAt?: string;
}

const FENCE_RE = /^\s*(```|~~~)/;
const HORIZONTAL_RULE_RE = /^(?:[-*_]\s*){3,}$/;
const TABLE_SEPARATOR_RE = /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/;
const RELATIVE_TIME_RE =
  /^(?:published|updated|posted)\s+(?:just\s+now|today|yesterday|\d+\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?)\s+ago)\.?$/i;
const TRUNCATED_READ_MORE_RE = /(?:\.{3}|…)\s*read\s+more\s*$/i;
const CREDIT_LINE_RE = /^(?:photo\s+)?credit:\s*.{1,60}$/i;
const UI_CHROME_PATTERNS: RegExp[] = [
  /^(?:pin\s+it(?:\s+button)?(?:\s+see\s+more\s+images)?|see\s+more\s+images|view\s+gallery|open\s+gallery)$/i,
  /^(?:advertisement|sponsored\s+content|skip\s+to\s+(?:main\s+)?content|table\s+of\s+contents)$/i,
  /^(?:share(?:\s+(?:this|on|via)\s+(?:article|story|facebook|x|twitter|pinterest|linkedin|reddit|email|whatsapp))?|copy\s+link|print\s+article|save\s+article)$/i,
  /^(?:follow\s+us|subscribe\s+now|sign\s+up\s+for\s+our\s+newsletter)$/i,
];

function compactText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function stripSiteSuffix(title: string): string {
  return title.replace(/\s+[|\-–—·•]\s+[^|\-–—·•]{2,40}$/, "").trim();
}

function isSameTitle(a: string, b: string): boolean {
  const rawA = compactText(a);
  const rawB = compactText(b);
  if (!rawA || !rawB) return false;
  if (rawA === rawB) return true;
  const cleanA = compactText(stripSiteSuffix(a));
  const cleanB = compactText(stripSiteSuffix(b));
  return Boolean(cleanA && cleanB && (cleanA === cleanB || rawA === cleanB || cleanA === rawB));
}

function isPlainTextLine(trimmed: string): boolean {
  return Boolean(trimmed) && !/^[#!>\-*`]/.test(trimmed);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isUiChromeLine(trimmed: string): boolean {
  if (!trimmed || trimmed.length > 80) return false;
  return UI_CHROME_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function stripCrawlerHeaderBlock(lines: string[]): {
  lines: string[];
  title?: string;
  author?: string;
  publishedAt?: string;
} {
  if (lines.length >= 2) {
    const firstMatch = lines[0].trim().match(/^#\s+(.+)$/);
    const secondIsUrl = /^URL:\s*https?:\/\/\S+$/i.test(lines[1].trim());
    if (firstMatch && secondIsUrl) {
      const title = firstMatch[1].trim();
      let author = "";
      let publishedAt = "";
      let index = 1;
      while (index < lines.length) {
        const trimmed = lines[index].trim();
        if (!trimmed) {
          index += 1;
          break;
        }
        const metaMatch = trimmed.match(
          /^(URL|Published(?:\s+(?:Time|Date))?|Updated(?:\s+(?:Time|Date))?|Author|Source):\s*(.*)$/i,
        );
        if (!metaMatch) break;
        const key = metaMatch[1].toLowerCase();
        const val = metaMatch[2].trim();
        if (key === "author" && val && !author) author = val;
        if (key.startsWith("published") && val && !publishedAt) publishedAt = val;
        index += 1;
      }
      while (index < lines.length && lines[index].trim() === "") index += 1;
      return {
        lines: lines.slice(index),
        title: title || undefined,
        author: author || undefined,
        publishedAt: publishedAt || undefined,
      };
    }
  }

  const jinaTitleMatch = lines[0]?.trim().match(/^Title:\s*(.+)$/i);
  const hasJinaUrlSource = lines.slice(1, 5).some((line) => /^URL Source:\s*https?:\/\/\S+$/i.test(line.trim()));
  if (jinaTitleMatch && hasJinaUrlSource) {
    const title = jinaTitleMatch[1].trim();
    let author = "";
    let publishedAt = "";
    let index = 1;
    while (index < lines.length) {
      const trimmed = lines[index].trim();
      if (!trimmed) {
        index += 1;
        continue;
      }
      if (/^Markdown Content:\s*$/i.test(trimmed)) {
        index += 1;
        break;
      }
      const metaMatch = trimmed.match(
        /^(URL Source|Published Time|Author|Source):\s*(.*)$/i,
      );
      if (!metaMatch) break;
      const key = metaMatch[1].toLowerCase();
      const val = metaMatch[2].trim();
      if (key === "author" && val && !author) author = val;
      if (key === "published time" && val && !publishedAt) publishedAt = val;
      index += 1;
    }
    while (index < lines.length && lines[index].trim() === "") index += 1;
    return {
      lines: lines.slice(index),
      title: title || undefined,
      author: author || undefined,
      publishedAt: publishedAt || undefined,
    };
  }

  return { lines };
}

function nextNonEmptyIndex(lines: string[], start: number): number {
  let index = start;
  while (index < lines.length && lines[index].trim() === "") index += 1;
  return index;
}

export function normalizeJsonLdBody(body: string): string {
  return body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n\n");
}

export function cleanExtractedMarkdown(
  rawMarkdown: string,
  options?: MarkdownCleanupOptions,
): MarkdownCleanupResult {
  const normalized = rawMarkdown.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return { markdown: "" };

  const headerParsed = stripCrawlerHeaderBlock(normalized.split("\n"));
  const working = [...headerParsed.lines];
  const headerTitle = headerParsed.title || options?.title || "";
  let resolvedTitle = "";
  const resolvedAuthor = headerParsed.author || options?.author || "";
  const resolvedPublishedAt = headerParsed.publishedAt || options?.publishedAt || "";

  let firstIdx = nextNonEmptyIndex(working, 0);
  if (firstIdx < working.length) {
    const firstTrimmed = working[firstIdx].trim();
    if (isPlainTextLine(firstTrimmed) && headerTitle && isSameTitle(firstTrimmed, headerTitle)) {
      working.splice(firstIdx, 1);
      firstIdx = nextNonEmptyIndex(working, firstIdx);
    }
  }

  if (firstIdx < working.length) {
    const h1Match = working[firstIdx].trim().match(/^#\s+(.+)$/);
    if (h1Match) {
      resolvedTitle = h1Match[1].trim();
      let scan = nextNonEmptyIndex(working, firstIdx + 1);
      while (scan < working.length) {
        const candidate = working[scan].trim();
        const dupH1 = candidate.match(/^#\s+(.+)$/);
        if (dupH1 && (isSameTitle(dupH1[1], resolvedTitle) || (headerTitle && isSameTitle(dupH1[1], headerTitle)))) {
          working.splice(scan, 1);
          scan = nextNonEmptyIndex(working, scan);
          continue;
        }
        if (
          isPlainTextLine(candidate) &&
          (isSameTitle(candidate, resolvedTitle) || (headerTitle && isSameTitle(candidate, headerTitle)))
        ) {
          working.splice(scan, 1);
          scan = nextNonEmptyIndex(working, scan);
          continue;
        }
        break;
      }
    }
  }

  if (!resolvedTitle && headerTitle) {
    const cleanTitle = stripSiteSuffix(headerTitle) || headerTitle.trim();
    if (cleanTitle) {
      resolvedTitle = cleanTitle;
      working.unshift(`# ${cleanTitle}`, "");
    }
  }

  const output: string[] = [];
  let inCodeBlock = false;
  let seenBodyParagraph = false;
  let seenMarkdownImage = false;
  let emittedByline = false;
  let lastNonEmptyLine = "";
  const authorPattern = resolvedAuthor
    ? new RegExp(`^${escapeRegExp(resolvedAuthor)}(?:\\s+|$)`, "i")
    : null;

  for (const rawLine of working) {
    const trimmed = rawLine.trim();
    if (FENCE_RE.test(rawLine)) {
      inCodeBlock = !inCodeBlock;
      output.push(rawLine);
      if (trimmed) lastNonEmptyLine = trimmed;
      continue;
    }

    if (inCodeBlock) {
      output.push(rawLine);
      continue;
    }

    if (!trimmed) {
      output.push("");
      continue;
    }

    if (isUiChromeLine(trimmed)) {
      continue;
    }

    if (
      trimmed.length >= 4 &&
      trimmed.length <= 90 &&
      trimmed === lastNonEmptyLine &&
      !HORIZONTAL_RULE_RE.test(trimmed) &&
      !TABLE_SEPARATOR_RE.test(trimmed)
    ) {
      continue;
    }

    if (/!\[[^\]]*\]\([^)]+\)/.test(trimmed)) {
      seenMarkdownImage = true;
    }

    if (!seenBodyParagraph) {
      if (RELATIVE_TIME_RE.test(trimmed)) {
        continue;
      }
      if (trimmed.length <= 450 && TRUNCATED_READ_MORE_RE.test(trimmed)) {
        continue;
      }
      if (!seenMarkdownImage && CREDIT_LINE_RE.test(trimmed)) {
        continue;
      }
      if (/^\*By\s+.+\*$/i.test(trimmed)) {
        emittedByline = true;
        output.push(trimmed);
        lastNonEmptyLine = trimmed;
        continue;
      }
      if (
        !emittedByline &&
        authorPattern &&
        trimmed.length <= 120 &&
        !/[.?!]/.test(trimmed) &&
        !trimmed.startsWith("#") &&
        authorPattern.test(trimmed)
      ) {
        emittedByline = true;
        const formatted = `*By ${trimmed}*`;
        output.push(formatted);
        lastNonEmptyLine = trimmed;
        continue;
      }
    }

    if (
      /^##\s+\S/.test(trimmed) ||
      (trimmed.length >= 140 &&
        !trimmed.startsWith("#") &&
        !trimmed.startsWith("![") &&
        !/^\*By\s+/i.test(trimmed) &&
        !TRUNCATED_READ_MORE_RE.test(trimmed) &&
        !CREDIT_LINE_RE.test(trimmed))
    ) {
      seenBodyParagraph = true;
    }

    output.push(rawLine.replace(/[ \t]+$/, ""));
    lastNonEmptyLine = trimmed;
  }

  const finalMarkdown = output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return {
    markdown: finalMarkdown,
    title: resolvedTitle || undefined,
    author: resolvedAuthor || undefined,
    publishedAt: resolvedPublishedAt || undefined,
  };
}
