/**
 * Parallel AI Fetch Strategy via Remote MCP HTTP Protocol
 * Uses Parallel's public MCP endpoint (free anonymous tier, optional PARALLEL_API_KEY)
 */

import {
  configuredParallelKey,
  noteProviderResponse,
  providerCooldown,
} from "./provider-health.ts";

const PARALLEL_MCP_ENDPOINT = "https://mcp.parallel.ai/mcp";
const PARALLEL_MAX_CONCURRENCY = 2;

export interface ParallelResult {
  success: boolean;
  markdown?: string;
  title?: string;
  publishedAt?: string;
  error?: string;
  strategy: string;
}

interface JsonRpcPayload {
  id?: string | number;
  result?: {
    serverInfo?: unknown;
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  error?: {
    message?: string;
  };
}

let mcpSessionId: string | null = null;
let initPromise: Promise<boolean> | null = null;
let parallelActive = 0;
const parallelWaiters: Array<() => void> = [];

class ParallelHttpError extends Error {
  constructor(message: string, public status: number) {
    super(message);
    this.name = "ParallelHttpError";
  }
}

export function resetParallelSessionForTest(): void {
  mcpSessionId = null;
  initPromise = null;
}

function getAuthHeaders(): Record<string, string> {
  const key = configuredParallelKey();
  return key ? { "x-api-key": key } : {};
}

async function acquireParallelSlot(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (parallelActive < PARALLEL_MAX_CONCURRENCY) {
    parallelActive += 1;
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const wake = (): void => {
      signal?.removeEventListener("abort", onAbort);
      parallelActive += 1;
      resolve();
    };
    const onAbort = (): void => {
      const index = parallelWaiters.indexOf(wake);
      if (index >= 0) parallelWaiters.splice(index, 1);
      reject(new DOMException("The operation was aborted", "AbortError"));
    };

    parallelWaiters.push(wake);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function releaseParallelSlot(): void {
  parallelActive = Math.max(0, parallelActive - 1);
  parallelWaiters.shift()?.();
}

function parseJsonRpcPayload(
  text: string,
  contentType: string,
  requestId: string,
): JsonRpcPayload | null {
  const candidates: JsonRpcPayload[] = [];

  if (contentType.includes("application/json")) {
    try {
      candidates.push(JSON.parse(text) as JsonRpcPayload);
    } catch {
      // Fall through to SSE line parsing.
    }
  }

  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      candidates.push(JSON.parse(raw) as JsonRpcPayload);
    } catch {
      // Ignore malformed SSE frames.
    }
  }

  return (
    candidates.find((item) => String(item?.id) === requestId) ||
    candidates.find((item) => item?.result !== undefined || item?.error !== undefined) ||
    null
  );
}

async function readMcpResponse(
  response: Response,
  requestId: string,
): Promise<JsonRpcPayload["result"]> {
  noteProviderResponse("parallel", response);
  const text = await response.text();
  const payload = parseJsonRpcPayload(
    text,
    response.headers.get("content-type") || "",
    requestId,
  );

  const errorMessage =
    payload?.error?.message ||
    (response.ok ? "" : text.slice(0, 500)) ||
    `Parallel MCP HTTP ${response.status}`;

  if (response.status === 429 || /rate limit/i.test(errorMessage)) {
    if (response.status !== 429) {
      noteProviderResponse("parallel", new Response(null, { status: 429 }));
    }
    throw new ParallelHttpError("Parallel rate limited; cooldown active", 429);
  }

  if (!response.ok) {
    throw new ParallelHttpError(errorMessage, response.status);
  }
  if (!payload) {
    throw new Error("Invalid Parallel MCP response format");
  }
  if (payload.error) {
    throw new Error(payload.error.message || "Parallel MCP error");
  }
  return payload.result;
}

async function initMcpSession(signal?: AbortSignal): Promise<boolean> {
  if (mcpSessionId) return true;
  if (initPromise) return await initPromise;

  initPromise = (async (): Promise<boolean> => {
    try {
      const requestId = `init-${Date.now()}`;
      const response = await fetch(PARALLEL_MCP_ENDPOINT, {
        method: "POST",
        signal,
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json, text/event-stream",
          ...getAuthHeaders(),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "url-to-markdown", version: "2.6.0" },
          },
        }),
      });

      mcpSessionId = response.headers.get("mcp-session-id");
      const result = await readMcpResponse(response, requestId);
      return result?.serverInfo !== undefined || mcpSessionId !== null;
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }
      mcpSessionId = null;
      return false;
    } finally {
      initPromise = null;
    }
  })();

  return await initPromise;
}

async function callWebFetchTool(
  url: string,
  signal?: AbortSignal,
): Promise<JsonRpcPayload["result"]> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!mcpSessionId && !(await initMcpSession(signal))) {
      throw new Error("Failed to initialize Parallel MCP session");
    }

    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const response = await fetch(PARALLEL_MCP_ENDPOINT, {
      method: "POST",
      signal,
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        ...getAuthHeaders(),
        ...(mcpSessionId ? { "Mcp-Session-Id": mcpSessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method: "tools/call",
        params: {
          name: "web_fetch",
          arguments: {
            urls: [url],
            full_content: true,
            session_id: mcpSessionId || "url-to-markdown",
          },
        },
      }),
    });

    const newSessionId = response.headers.get("mcp-session-id");
    if (newSessionId) mcpSessionId = newSessionId;

    try {
      return await readMcpResponse(response, requestId);
    } catch (error) {
      if (
        attempt === 0 &&
        error instanceof ParallelHttpError &&
        [400, 401, 404].includes(error.status)
      ) {
        mcpSessionId = null;
        continue;
      }
      throw error;
    }
  }

  throw new Error("Parallel MCP request failed");
}

interface ParallelWebFetchItem {
  title?: string;
  "publish_date"?: string;
  "full_content"?: string;
  excerpts?: string[];
}

interface ParallelWebFetchPayload {
  results?: ParallelWebFetchItem[];
  errors?: Array<{ "error_type"?: string; message?: string }>;
}

/**
 * Fetch URL content using Parallel MCP's `web_fetch` tool.
 */
export async function fetchWithParallel(
  url: string,
  signal?: AbortSignal,
): Promise<ParallelResult> {
  signal?.throwIfAborted();
  const cooling = providerCooldown("parallel");
  if (cooling) {
    return { success: false, strategy: "parallel", error: cooling };
  }

  let acquired = false;
  try {
    await acquireParallelSlot(signal);
    acquired = true;

    const toolResult = await callWebFetchTool(url, signal);
    const textContent = toolResult?.content?.find((item) => item.type === "text")?.text;
    if (!textContent || toolResult?.isError) {
      return {
        success: false,
        error: textContent || "Parallel MCP returned empty result",
        strategy: "parallel",
      };
    }

    let parsed: ParallelWebFetchPayload;
    try {
      parsed = JSON.parse(textContent) as ParallelWebFetchPayload;
    } catch {
      return {
        success: false,
        error: "Parallel MCP returned non-JSON tool payload",
        strategy: "parallel",
      };
    }

    const item = parsed.results?.[0];
    const body = (
      item?.full_content ||
      item?.excerpts?.join("\n\n") ||
      ""
    ).trim();

    if (body.length < 100) {
      const upstreamError = parsed.errors?.[0]?.message || parsed.errors?.[0]?.error_type;
      return {
        success: false,
        error: upstreamError || "Parallel MCP returned empty or short content",
        strategy: "parallel",
      };
    }

    const title = item?.title?.trim() || undefined;
    const publishedAt = item?.publish_date?.trim() || undefined;
    const markdown = title && !/^#\s+\S/.test(body)
      ? `# ${title}\n\n${body}`
      : body;

    return {
      success: true,
      markdown,
      title,
      publishedAt,
      strategy: "parallel",
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    if (!(error instanceof ParallelHttpError)) {
      noteProviderResponse("parallel", new Response(null, { status: 503 }));
    }
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      strategy: "parallel",
    };
  } finally {
    if (acquired) releaseParallelSlot();
  }
}
