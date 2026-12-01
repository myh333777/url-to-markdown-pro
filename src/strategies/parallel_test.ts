import { fetchWithParallel, resetParallelSessionForTest } from "./parallel.ts";
import { providerHealth, resetProviderObservations } from "./provider-health.ts";

function assert(value: unknown, message = "Assertion failed"): asserts value {
  if (!value) throw new Error(message);
}

function sseJsonRpc(payload: unknown): Response {
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "mcp-session-id": "sess-parallel-1",
    },
  });
}

Deno.test("Parallel MCP initializes once, reuses session, and extracts full_content", async () => {
  const originalFetch = globalThis.fetch;
  let initCalls = 0;
  let toolCalls = 0;
  resetProviderObservations();
  resetParallelSessionForTest();

  globalThis.fetch = (input, init): Promise<Response> => {
    assert(String(input) === "https://mcp.parallel.ai/mcp");
    const reqInit = init as { headers?: HeadersInit; body?: BodyInit } | undefined;
    const body = JSON.parse(String(reqInit?.body || "{}")) as {
      id: string;
      method: string;
    };
    if (body.method === "initialize") {
      initCalls += 1;
      return Promise.resolve(
        sseJsonRpc({
          jsonrpc: "2.0",
          id: body.id,
          result: { serverInfo: { name: "Parallel MCP" } },
        }),
      );
    }
    toolCalls += 1;
    const headers = new Headers(reqInit?.headers);
    assert(headers.get("Mcp-Session-Id") === "sess-parallel-1");
    return Promise.resolve(
      sseJsonRpc({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          isError: false,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                results: [
                  {
                    url: "https://example.org/post",
                    title: "Parallel Extracted Title",
                    publish_date: "2026-11-30",
                    full_content: "Extracted paragraph content ".repeat(8),
                  },
                ],
              }),
            },
          ],
        },
      }),
    );
  };

  try {
    const first = await fetchWithParallel("https://example.org/a");
    const second = await fetchWithParallel("https://example.org/b");
    assert(first.success && second.success, "Expected both fetches to succeed");
    assert(initCalls === 1, `Expected 1 init call, got ${initCalls}`);
    assert(toolCalls === 2, `Expected 2 tool calls, got ${toolCalls}`);
    assert(first.markdown?.startsWith("# Parallel Extracted Title\n\n"), "Expected H1 title prepended");
    assert(first.publishedAt === "2026-11-30", "Expected publish_date preserved");
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderObservations();
    resetParallelSessionForTest();
  }
});

Deno.test("Parallel MCP enters cooldown on 429 and skips subsequent upstream calls", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  resetProviderObservations();
  resetParallelSessionForTest();

  globalThis.fetch = (): Promise<Response> => {
    calls += 1;
    return Promise.resolve(
      new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "90" },
      }),
    );
  };

  try {
    const first = await fetchWithParallel("https://example.org/a");
    const second = await fetchWithParallel("https://example.org/b");
    assert(!first.success && !second.success, "Expected both calls to fail");
    assert(second.error?.includes("cooldown"), `Expected cooldown message, got ${second.error}`);
    assert(calls === 1, `Expected 1 upstream call, got ${calls}`);
    assert(providerHealth().parallel.state === "rate_limited", "Expected rate_limited health state");
  } finally {
    globalThis.fetch = originalFetch;
    resetProviderObservations();
    resetParallelSessionForTest();
  }
});

Deno.test("Parallel MCP sends PARALLEL_API_KEY via x-api-key only to fixed endpoint", async () => {
  const originalFetch = globalThis.fetch;
  resetProviderObservations();
  resetParallelSessionForTest();
  Deno.env.set("PARALLEL_API_KEY", "fixture-parallel-key");

  globalThis.fetch = (input, init): Promise<Response> => {
    assert(String(input) === "https://mcp.parallel.ai/mcp");
    const reqInit = init as { headers?: HeadersInit; body?: BodyInit } | undefined;
    const headers = new Headers(reqInit?.headers);
    assert(headers.get("x-api-key") === "fixture-parallel-key");
    const body = JSON.parse(String(reqInit?.body || "{}")) as {
      id: string;
      method: string;
    };
    if (body.method === "initialize") {
      return Promise.resolve(
        sseJsonRpc({ jsonrpc: "2.0", id: body.id, result: { serverInfo: { name: "Parallel" } } }),
      );
    }
    return Promise.resolve(
      sseJsonRpc({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          isError: false,
          content: [{ type: "text", text: JSON.stringify({ results: [] }) }],
        },
      }),
    );
  };

  try {
    const res = await fetchWithParallel("https://example.org/empty");
    assert(!res.success && res.strategy === "parallel", "Expected clean failure on empty results");
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.delete("PARALLEL_API_KEY");
    resetProviderObservations();
    resetParallelSessionForTest();
  }
});
