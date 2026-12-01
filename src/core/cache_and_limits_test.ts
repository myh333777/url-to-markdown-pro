import { clearCache, getCacheSize, getCached, handleConversion, setCache } from "./conversion.ts";
import { decodeResponse, readResponseBytesWithLimit, safeFetch } from "../utils.ts";

function assert(condition: unknown, message = "Assertion failed"): asserts condition {
    if (!condition) throw new Error(message);
}

Deno.test("readResponseBytesWithLimit and decodeResponse reject oversized responses", async () => {
    const oversizedHeader = new Response("ok", {
        headers: { "content-length": String(10 * 1024 * 1024) },
    });
    let threwHeader = false;
    try {
        await readResponseBytesWithLimit(oversizedHeader, 1024);
    } catch (error) {
        threwHeader = /exceeds size limit/i.test(error instanceof Error ? error.message : String(error));
    }
    assert(threwHeader, "Expected content-length check to reject oversized response");

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(new Uint8Array(600));
            controller.enqueue(new Uint8Array(600));
            controller.close();
        },
    });
    const oversizedStream = new Response(stream);
    let threwStream = false;
    try {
        await readResponseBytesWithLimit(oversizedStream, 1024);
    } catch (error) {
        threwStream = /exceeds size limit/i.test(error instanceof Error ? error.message : String(error));
    }
    assert(threwStream, "Expected streaming byte check to reject oversized body");

    const bigBody = new Response("a".repeat(6 * 1024 * 1024), {
        headers: { "content-type": "text/html; charset=utf-8" },
    });
    let threwDecode = false;
    try {
        await decodeResponse(bigBody);
    } catch (error) {
        threwDecode = /exceeds size limit/i.test(error instanceof Error ? error.message : String(error));
    }
    assert(threwDecode, "Expected decodeResponse to enforce 5MB cap");
});

Deno.test("safeFetch blocks redirects to private hosts without making a second request", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        calls += 1;
        assert(init?.redirect === "manual", "safeFetch must disable automatic redirect following");
        return Promise.resolve(new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1/internal" },
        }));
    }) as typeof fetch;

    try {
        let blocked = false;
        try {
            await safeFetch("https://example.org/redirect");
        } catch (error) {
            blocked = /private network/i.test(error instanceof Error ? error.message : String(error));
        }
        assert(blocked, "Expected redirect to 127.0.0.1 to be rejected");
        assert(calls === 1, `Expected exactly 1 fetch call before blocking redirect, got ${calls}`);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

Deno.test("conversion cache isolates format keys, serves hits, and expires on TTL", async () => {
    clearCache();
    assert(getCacheSize() === 0);

    const textKey = JSON.stringify(["https://example.org/post", true, true, "auto", false]);
    const jsonKey = JSON.stringify(["https://example.org/post", true, true, "auto", true]);
    const now = 1_000_000;

    setCache(textKey, {
        content: "# Title\n\nBody text",
        strategy: "direct",
        contentType: "text/plain; charset=utf-8",
        resolvedUrl: "https://example.org/post",
        quality: 80,
    }, now);

    assert(getCacheSize(now) === 1);
    assert(getCached(jsonKey, now) === null, "JSON format key must not collide with markdown key");
    assert(getCached(textKey, now)?.content === "# Title\n\nBody text");
    assert(getCached(textKey, now + 11 * 60 * 1000) === null, "Cache entry should expire after 10 minutes");
    assert(getCacheSize(now + 11 * 60 * 1000) === 0);

    // End-to-end handleConversion should serve cached result without network fetch.
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = ((): Promise<Response> => {
        fetchCalls += 1;
        return Promise.resolve(new Response("unused"));
    }) as typeof fetch;
    try {
        setCache(textKey, {
            content: "# Cached Article\n\n" + "Enough prose content. ".repeat(15),
            strategy: "direct",
            contentType: "text/plain; charset=utf-8",
            resolvedUrl: "https://example.org/post",
            quality: 85,
        });
        const res = await handleConversion("https://example.org/post", {
            bypass: true,
            preserveImages: true,
            download: false,
            jsonFormat: false,
            useCache: true,
        });
        assert(res.fromCache === true, "Expected handleConversion to return cached entry");
        assert(fetchCalls === 0, "Expected zero network calls on cache hit");
    } finally {
        globalThis.fetch = originalFetch;
        clearCache();
    }
});
