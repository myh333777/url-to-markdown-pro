import { extractMarkdownWithDefuddle } from "./defuddle-extractor.ts";

function assert(value: unknown, message = "Assertion failed"): asserts value {
  if (!value) throw new Error(message);
}

const SAMPLE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>How Local-First Sync Works | Example Blog</title>
  <meta name="author" content="Ada Lovelace" />
  <meta property="article:published_time" content="2026-11-15T09:30:00Z" />
</head>
<body>
  <nav><a href="/home">Home</a> | <a href="/about">About</a></nav>
  <article>
    <h1>How Local-First Sync Works</h1>
    <h2>Architecture Overview</h2>
    <p>Local-first applications keep a complete replica on the client and synchronize deltas via <a href="/docs/crdt">CRDT logs</a> without blocking user interaction.</p>
    <figure>
      <img src="/assets/sync-diagram.png" alt="Sync diagram" />
    </figure>
    <pre><code class="language-ts">export function merge(a: number, b: number): number {
  return Math.max(a, b);
}</code></pre>
    <p>When connectivity resumes, peers exchange compact state vectors so both sides converge deterministically without manual conflict dialogs.</p>
  </article>
</body>
</html>`;

Deno.test("extractMarkdownWithDefuddle preserves headings, images, code blocks, metadata, and resolves relative URLs", async () => {
  const result = await extractMarkdownWithDefuddle(SAMPLE_HTML, {
    preserveImages: true,
    baseUrl: "https://example.org/posts/local-first",
  });

  assert(result !== null, "Expected Defuddle result");
  assert(result.title === "How Local-First Sync Works", `Unexpected title: ${result.title}`);
  assert(result.author === "Ada Lovelace", `Unexpected author: ${result.author}`);
  assert(result.publishedAt === "2026-11-15T09:30:00Z", `Unexpected publishedAt: ${result.publishedAt}`);
  assert(result.markdown.includes("# How Local-First Sync Works"), "Expected H1 title");
  assert(result.markdown.includes("## Architecture Overview"), "Expected H2 heading");
  assert(result.markdown.includes("[CRDT logs](https://example.org/docs/crdt)"), "Expected resolved relative link");
  assert(result.markdown.includes("![Sync diagram](https://example.org/assets/sync-diagram.png)"), "Expected resolved relative image");
  assert(result.markdown.includes("```"), "Expected fenced code block");
});

Deno.test("extractMarkdownWithDefuddle removes images when preserveImages is false", async () => {
  const result = await extractMarkdownWithDefuddle(SAMPLE_HTML, {
    preserveImages: false,
    baseUrl: "https://example.org/posts/local-first",
  });

  assert(result !== null, "Expected Defuddle result");
  assert(!result.markdown.includes("![Sync diagram]"), "Expected images to be stripped");
  assert(result.markdown.includes("## Architecture Overview"), "Expected body headings preserved");
});
