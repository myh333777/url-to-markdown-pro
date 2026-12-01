import {
    fetchWithStrategies,
    type Strategy,
    type MultiStrategyResult
} from "./strategies/mod.ts";
import { validateArticleUrl } from "./core/conversion-error.ts";

const MAX_HOSTNAME_LENGTH = 20;
const MAX_PATHNAME_LENGTH = 30;
const MAX_SIZE = 5 * 1024 * 1024; // 5 MB limit
export const MAX_RESPONSE_BYTES = MAX_SIZE;

/**
 * Generate filename from URL
 */
const generateFilename = (url: string, jsonFormat = false): string => {
    const { host, pathname } = new URL(url);

    let cleanedHost = host.replace(/www\.?/gi, "");
    cleanedHost = cleanedHost.replace(/[^a-z0-9]+/gi, "");
    cleanedHost = cleanedHost.slice(0, MAX_HOSTNAME_LENGTH);

    let cleanedPathname = pathname.replace(/^\//gi, "");
    cleanedPathname = cleanedPathname.replace(/[^a-z0-9]+/gi, "-");
    cleanedPathname = cleanedPathname.slice(0, MAX_PATHNAME_LENGTH);

    return `${cleanedHost}_${cleanedPathname}.${jsonFormat ? "json" : "md"}`;
};

/**
 * Legacy fetch function (simple direct fetch)
 */
const fetchHtmlText = async (url: string): Promise<string> => {
    try {
        const validUrl = new URL(url);
        const response = await fetch(validUrl, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            },
        });

        const headResponse = await fetch(url, { method: "HEAD" });
        const contentLength = headResponse.headers.get("content-length");

        if (contentLength && parseInt(contentLength) > MAX_SIZE) {
            throw new Error("Content too large");
        }

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const contentType = response.headers.get("Content-Type");
        if (!contentType || !contentType.includes("text/html")) {
            throw new Error("Invalid content type! Must be text/html");
        }

        const blob = await response.blob();
        if (blob.size > MAX_SIZE) {
            throw new Error(`Page too large. Maximum size is ${MAX_SIZE / 1024 / 1024} MB.`);
        }

        return blob.text();
    } catch (error) {
        console.error("Error fetching HTML text:", error);
        throw error;
    }
};

export interface FetchOptions {
    bypass?: boolean;
    strategy?: Strategy;
}

export interface FetchResponse {
    html?: string;
    markdown?: string;  // Direct markdown from Jina
    title?: string;
    resolvedUrl?: string;
    strategy: Strategy;
    success: boolean;
    error?: string;
    elapsed?: number;
}

/**
 * Read a response body up to `maxBytes`, aborting oversized streams before OOM.
 */
export async function readResponseBytesWithLimit(
    response: Response,
    maxBytes = MAX_SIZE,
): Promise<Uint8Array<ArrayBuffer>> {
    const declaredLength = Number(response.headers.get("content-length") || 0);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`Response exceeds size limit (${maxBytes} bytes)`);
    }
    if (!response.body) return new Uint8Array(new ArrayBuffer(0));

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel("Response exceeds size limit").catch(() => {});
                throw new Error(`Response exceeds size limit (${maxBytes} bytes)`);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }

    const result = new Uint8Array(new ArrayBuffer(total));
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return result;
}

/**
 * Fetch an external URL while validating every redirect hop against private hosts.
 */
export async function safeFetch(
    inputUrl: string | URL,
    init: RequestInit = {},
    maxRedirects = 5,
): Promise<{ response: Response; finalUrl: string }> {
    let currentUrl = validateArticleUrl(typeof inputUrl === "string" ? inputUrl : inputUrl.toString());
    for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
        const response = await fetch(currentUrl, {
            ...init,
            redirect: "manual",
        });
        if (![301, 302, 303, 307, 308].includes(response.status)) {
            return { response, finalUrl: currentUrl.toString() };
        }
        const location = response.headers.get("location");
        if (!location) {
            return { response, finalUrl: currentUrl.toString() };
        }
        await response.body?.cancel().catch(() => {});
        if (redirectCount === maxRedirects) {
            throw new Error("Too many redirects");
        }
        currentUrl = validateArticleUrl(location, currentUrl);
    }
    throw new Error("Redirect resolution failed");
}

/**
 * Helper to decode response, handling GBK/GB2312 if detected
 */
export async function decodeResponse(response: Response): Promise<string> {
    const buffer = await readResponseBytesWithLimit(response, MAX_SIZE);

    // Check for charset in content-type
    const contentType = response.headers.get("content-type") || "";
    if (contentType.toLowerCase().includes("gb")) {
        return new TextDecoder("gbk").decode(buffer);
    }

    // Try UTF-8 with fatal=true to detect encoding errors
    try {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const text = decoder.decode(buffer);

        // Double check for meta charset even if UTF-8 valid (e.g. ASCII only header)
        const head = text.slice(0, 1000).toLowerCase();
        if (head.includes("charset=gb") || head.includes('charset="gb') || head.includes("charset='gb")) {
            return new TextDecoder("gbk").decode(buffer);
        }

        return text;
    } catch (_e) {
        // If UTF-8 fails, try GBK
        // console.warn("UTF-8 decoding failed, trying GBK");
        return new TextDecoder("gbk").decode(buffer);
    }
}

/**
 * Enhanced fetch with multi-strategy support
 */
export const fetchHtmlWithStrategies = async (
    url: string,
    options: FetchOptions = {}
): Promise<FetchResponse> => {
    // @ts-ignore
    const { bypass = false, strategy } = options;

    // TODO: If we want to support custom strategy list injection, we need to update mod.ts
    // For now, we rely on mod.ts's internal logic.

    const result: MultiStrategyResult = await fetchWithStrategies(
        url,
        { bypass, strategy }
    );

    return {
        html: result.html,
        markdown: result.markdown,
        title: result.title,
        resolvedUrl: result.resolvedUrl,
        strategy: result.strategy,
        success: result.success,
        error: result.error,
        elapsed: result.elapsed,
    };
};

/**
 * Normalize an input URL via the WHATWG URL parser for consistent redirect comparisons.
 */
export function normalizeInputUrl(url: string): string {
    try {
        return new URL(url).toString();
    } catch {
        return url;
    }
}

/**
 * Add CORS headers to response
 */
const addCorsHeaders = (headers: Headers, domain = "*"): Headers => {
    headers.set("Access-Control-Allow-Origin", domain);
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type");
    headers.set(
        "Access-Control-Expose-Headers",
        "X-Strategy-Used, X-Elapsed-Ms, X-From-Cache, X-Resolved-URL, X-Content-Quality, X-Hero-Image, X-Image-Count, Server-Timing",
    );
    return headers;
};

/**
 * Add download headers
 */
const downloadHeaders = (
    headers: Headers,
    filename: string,
    contentLength: number,
): void => {
    headers.set("content-type", "text/plain; charset=utf-8");
    headers.set("content-Disposition", `attachment; filename=${filename}`);
    headers.set("content-length", contentLength.toString(10));
};

export {
    addCorsHeaders,
    downloadHeaders,
    fetchHtmlText,
    generateFilename,
};
