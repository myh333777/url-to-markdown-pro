import { cleanExtractedMarkdown, normalizeJsonLdBody } from "./markdown-cleanup.ts";
import { generateMarkdownText } from "./html-to-markdown.ts";
import { convertFetchedContent } from "./core/conversion.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

function assertEquals<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${String(expected)}, got ${String(actual)}`);
  }
}

Deno.test("cleanExtractedMarkdown strips crawler metadata, duplicate titles, bylines, and UI chrome", () => {
  const raw = [
    "# Sample Review Headline | Publisher Name",
    "URL: https://publisher.example/reviews/sample-product",
    "Published: 2026-11-30",
    "Author: Alex Morgan",
    "",
    "Sample Review Headline | Publisher Name",
    "",
    "# This Product Solves Everyday Kitchen Cleanup",
    "",
    "Alex Morgan Senior Editor, Home",
    "",
    "Alex Morgan Senior Editor, Home",
    "",
    "I cover home appliances across multiple publications, testing everyday tools in real apartments… read more",
    "",
    "published yesterday",
    "",
    "Pin It button See More Images",
    "",
    "Credit: Studio Photo",
    "",
    "When I started testing this device in early spring, the difference in suction and brush design was immediately obvious across hardwood floors and rugs.",
    "",
    "```ts",
    "Pin It button See More Images",
    "```",
  ].join("\n");

  const cleaned = cleanExtractedMarkdown(raw);
  assertEquals(cleaned.title, "This Product Solves Everyday Kitchen Cleanup", "title");
  assertEquals(cleaned.author, "Alex Morgan", "author");
  assertEquals(cleaned.publishedAt, "2026-11-30", "publishedAt");
  assert(!cleaned.markdown.includes("URL: https://"), "crawler URL header stripped");
  assert(!cleaned.markdown.includes("Publisher Name"), "duplicate SEO title stripped");
  assert(
    cleaned.markdown.includes("*By Alex Morgan Senior Editor, Home*"),
    "author byline formatted cleanly",
  );
  assertEquals(
    cleaned.markdown.match(/Alex Morgan Senior Editor, Home/g)?.length ?? 0,
    1,
    "duplicate adjacent byline collapsed",
  );
  assert(!cleaned.markdown.includes("… read more"), "truncated bio removed");
  assert(!cleaned.markdown.includes("published yesterday"), "relative timestamp removed");
  assert(!cleaned.markdown.includes("Credit: Studio Photo"), "orphaned credit removed");
  assert(
    cleaned.markdown.includes("When I started testing this device in early spring"),
    "body prose preserved",
  );
  assert(
    cleaned.markdown.includes("```ts\nPin It button See More Images\n```"),
    "fenced code block preserved verbatim",
  );
});

Deno.test("normalizeJsonLdBody converts single-newline paragraphs into double-newline Markdown", () => {
  const input = "First paragraph sentence.\r\nSecond paragraph sentence.\n\nThird paragraph sentence.";
  const output = normalizeJsonLdBody(input);
  assertEquals(
    output,
    "First paragraph sentence.\n\nSecond paragraph sentence.\n\nThird paragraph sentence.",
    "paragraphs separated",
  );
});

Deno.test("generateMarkdownText uses inline links and strips interactive UI elements", () => {
  const html = `
    <html><head><title>Inline Link Test</title></head><body>
      <article>
        <h1>Inline Link Test</h1>
        <button>Pin It</button>
        <form><input type="text" /></form>
        <p>Read the <a href="https://example.org/report">full report</a> for complete findings.</p>
      </article>
    </body></html>
  `;
  const PRESERVE_IMAGES = true;
  const md = generateMarkdownText(html, PRESERVE_IMAGES, "https://example.org/story");
  assert(md.includes("[full report](https://example.org/report)"), "uses inline markdown link");
  assert(!md.includes("[1]:"), "no reference link footer");
  assert(!md.includes("Pin It"), "button stripped");
});

Deno.test("HTML conversion prefers Readability structure over JSON-LD when DOM is complete", async () => {
  const bodyParagraph =
    "This is a detailed investigative paragraph covering background context, methodology, and verified outcomes across multiple regions.";
  const html = `
    <html>
      <head>
        <title>Feature Investigation</title>
        <meta property="og:image" content="https://cdn.example/hero.jpg" />
        <script type="application/ld+json">${JSON.stringify({
          "@type": "Article",
          headline: "Feature Investigation",
          author: { name: "Jordan Lee" },
          articleBody: `${bodyParagraph}\n${bodyParagraph}\n${bodyParagraph}\n${bodyParagraph}\n${bodyParagraph}`,
        })}</script>
      </head>
      <body>
        <article>
          <h1>Feature Investigation</h1>
          <p>${bodyParagraph}</p>
          <h2>Section One</h2>
          <figure><img src="https://cdn.example/inline.jpg" alt="Inline chart" /></figure>
          <p>${bodyParagraph}</p>
          <p>${bodyParagraph}</p>
          <p>${bodyParagraph}</p>
          <p>${bodyParagraph}</p>
        </article>
      </body>
    </html>
  `;

  const { result } = await convertFetchedContent(
    "https://publisher.example/feature",
    "https://publisher.example/feature",
    { success: true, html, strategy: "direct" },
    { bypass: false, preserveImages: true, download: false, jsonFormat: false, useCache: false },
  );

  assert(result.content.includes("## Section One"), "preserves Readability subheadings");
  assert(result.content.includes("![Inline chart](https://cdn.example/inline.jpg)"), "preserves inline figure");
});

Deno.test("HTML conversion falls back to paragraph-normalized JSON-LD when DOM is severely truncated", async () => {
  const longParagraph =
    "Detailed full-text paragraph stored inside structured JSON-LD payload when the visible DOM is paywall-truncated for readers.";
  const fullJsonLd = Array.from({ length: 6 }, (_, i) => `Paragraph ${i + 1}: ${longParagraph}`).join("\n");
  const html = `
    <html>
      <head>
        <title>Truncated DOM Story</title>
        <script type="application/ld+json">${JSON.stringify({
          "@type": "NewsArticle",
          headline: "Truncated DOM Story",
          author: { name: "Sam Taylor" },
          articleBody: fullJsonLd,
        })}</script>
      </head>
      <body>
        <article>
          <h1>Truncated DOM Story</h1>
          <p>Short teaser paragraph shown before paywall gate in DOM.</p>
        </article>
      </body>
    </html>
  `;

  const { result } = await convertFetchedContent(
    "https://publisher.example/truncated",
    "https://publisher.example/truncated",
    { success: true, html, strategy: "direct" },
    { bypass: false, preserveImages: true, download: false, jsonFormat: false, useCache: false },
  );

  assert(result.content.includes("Paragraph 6:"), "uses full JSON-LD body");
  assert(result.content.includes("Paragraph 1:"), "starts from beginning");
  assert(result.content.split("\n\n").length >= 6, "restores double-newline paragraphs");
});

Deno.test("cleanExtractedMarkdown normalizes CJK link spacing while preserving English and code blocks", () => {
  const input = [
    "# 测试标题",
    "",
    "本杂志 [开源](https://github.com/ruanyf/weekly) ，欢迎 [投稿](https://github.com/ruanyf/weekly/issues) 。",
    "",
    "Online discussions about [LLMs](https://example.org/llm) in production.",
    "",
    "```md",
    "测试 [保留空格](https://example.org) 。",
    "```",
  ].join("\n");

  const cleaned = cleanExtractedMarkdown(input).markdown;
  assert(
    cleaned.includes("本杂志[开源](https://github.com/ruanyf/weekly)，欢迎[投稿](https://github.com/ruanyf/weekly/issues)。"),
    `Expected CJK link spacing normalized, got: ${cleaned}`,
  );
  assert(
    cleaned.includes("about [LLMs](https://example.org/llm) in production."),
    "Expected English link spacing preserved",
  );
  assert(
    cleaned.includes("测试 [保留空格](https://example.org) 。"),
    "Expected fenced code block untouched",
  );
});

Deno.test("cleanExtractedMarkdown strips leading nav/breadcrumb/sponsor and trailing nav-footer/abbreviation definitions", () => {
  const input = [
    "# [Example Blog](https://example.org/)",
    "",
    "Example Blog » [Tech](https://example.org/tech)",
    "* [Home](https://example.org/)",
    "* [Newsletters](https://example.org/newsletters)",
    "[](https://example.org/feed.xml)",
    "**Sponsored by:** Acme Cloud — faster deploys",
    "",
    "## Real Article Title",
    "",
    "First real body paragraph that is long enough to establish we are inside the main article text and should not be stripped by leading header heuristics.",
    "",
    "- [Reference Item](https://example.org/ref)（2020 #138）",
    "",
    "（完）",
    "",
    "* [About Us](https://example.org/about)",
    "* [Jobs](https://example.org/jobs)",
    "* [Privacy](https://example.org/privacy)",
    "",
    "*[2024年2月8日]: February 8, 2024",
  ].join("\n");

  const cleaned = cleanExtractedMarkdown(input).markdown;
  assert(!cleaned.includes("# [Example Blog]"), "strips site-root H1");
  assert(!cleaned.includes("Example Blog »"), "strips breadcrumb line");
  assert(!cleaned.includes("* [Home]"), "strips leading nav bullet");
  assert(!cleaned.includes("Sponsored by:"), "strips sponsor banner");
  assert(cleaned.includes("## Real Article Title"), "preserves real heading");
  assert(cleaned.includes("- [Reference Item](https://example.org/ref)（2020 #138）"), "preserves annotated list item");
  assert(cleaned.includes("（完）"), "preserves real ending marker");
  assert(!cleaned.includes("* [About Us]"), "strips trailing pure-link footer block");
  assert(!cleaned.includes("*[2024年2月8日]:"), "strips trailing abbreviation definitions");
});
