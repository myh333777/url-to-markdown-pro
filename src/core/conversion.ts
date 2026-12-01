/**
 * Core Conversion Module
 * Extracted from main.ts for reuse in MCP tools
 */

import { generateMarkdownText } from "../html-to-markdown.ts";
import {
    fetchHtmlWithStrategies,
    type FetchResponse,
} from "../utils.ts";
import type { Strategy } from "../strategies/mod.ts";
import { extractMarkdownWithDefuddle } from "../defuddle-extractor.ts";
import { extractFromJsonLd } from "../jsonld.ts";
import {
    discoverPublisherMetadata,
    extractArticleMetadataFromHtml,
    extractArticleMetadataFromMarkdown,
    mergeArticleImages,
    type ArticleImages,
    type ArticleMetadata,
} from "../article-metadata.ts";
import { resolveKnownShortLink } from "../url-resolver.ts";
import { cleanExtractedMarkdown, normalizeJsonLdBody } from "../markdown-cleanup.ts";

// ============== Bounded Short-TTL Conversion Cache ==============
const MAX_CACHE_ENTRIES = 200;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CACHED_CONTENT_LENGTH = 512 * 1024;
const inFlightConversions = new Map<string, Promise<ConversionResult>>();

export interface CacheEntry {
    content: string;
    strategy: string;
    contentType: string;
    title?: string;
    author?: string;
    publishedAt?: string;
    images?: ArticleImages;
    resolvedUrl?: string;
    quality?: number;
}

interface StoredCacheEntry {
    entry: CacheEntry;
    expiresAt: number;
}

const conversionCache = new Map<string, StoredCacheEntry>();

function pruneExpiredCache(now = Date.now()): void {
    for (const [key, item] of conversionCache.entries()) {
        if (item.expiresAt <= now) {
            conversionCache.delete(key);
        }
    }
}

export function getCached(cacheKey: string, now = Date.now()): CacheEntry | null {
    const item = conversionCache.get(cacheKey);
    if (!item) return null;
    if (item.expiresAt <= now) {
        conversionCache.delete(cacheKey);
        return null;
    }
    // Refresh LRU order.
    conversionCache.delete(cacheKey);
    conversionCache.set(cacheKey, item);
    return item.entry;
}

export function setCache(cacheKey: string, data: CacheEntry, now = Date.now()): void {
    if (!data?.content || data.content.length > MAX_CACHED_CONTENT_LENGTH) return;
    if (new TextEncoder().encode(data.content).byteLength > MAX_CACHED_CONTENT_LENGTH) return;
    if (conversionCache.has(cacheKey)) {
        conversionCache.delete(cacheKey);
    }
    conversionCache.set(cacheKey, { entry: data, expiresAt: now + CACHE_TTL_MS });
    if (conversionCache.size > MAX_CACHE_ENTRIES) {
        pruneExpiredCache(now);
    }
    while (conversionCache.size > MAX_CACHE_ENTRIES) {
        const oldestKey = conversionCache.keys().next().value;
        if (oldestKey === undefined) break;
        conversionCache.delete(oldestKey);
    }
}

export function clearCache(): void {
    conversionCache.clear();
}

export function getCacheSize(now = Date.now()): number {
    pruneExpiredCache(now);
    return conversionCache.size;
}

// ============== Options ==============
export interface ConversionOptions {
    bypass: boolean;
    preserveImages: boolean;
    strategy?: Strategy;
    download: boolean;
    jsonFormat: boolean;
    useCache: boolean;
}

export interface ConversionResult {
    content: string;
    strategy: string;
    contentType: string;
    elapsed: number;
    fromCache: boolean;
    title?: string;
    author?: string;
    publishedAt?: string;
    images?: ArticleImages;
    resolvedUrl?: string;
    quality?: number;
    timings?: {
        fetch: number;
        extract: number;
        total: number;
    };
}

function withHeroImage(markdown: string, images: ArticleImages, preserveImages: boolean): string {
    if (!preserveImages || !images.hero) return markdown;
    if (/!\[[^\]]*\]\([^)]+\)/.test(markdown)) return markdown;

    const lines = markdown.split("\n");
    let insertAt = 0;
    if (lines[0]?.startsWith("# ")) insertAt = 1;
    while (insertAt < lines.length && lines[insertAt].trim() === "") insertAt += 1;
    if (/^\*By\s+/i.test(lines[insertAt] || "")) insertAt += 1;
    while (insertAt < lines.length && lines[insertAt].trim() === "") insertAt += 1;
    lines.splice(insertAt, 0, `![Article image](${images.hero})`, "");
    return lines.join("\n");
}

function toJsonContent(
    originalUrl: string,
    resolvedUrl: string,
    markdown: string,
    strategy: string,
    metadata: ArticleMetadata,
): string {
    return JSON.stringify({
        url: originalUrl,
        resolvedUrl,
        title: metadata.title || "Extracted Content",
        author: metadata.author || "",
        publishedAt: metadata.publishedAt || "",
        content: markdown,
        strategy,
        images: metadata.images,
    });
}

async function recoverMissingImageMetadata(
    metadata: ArticleMetadata,
    sourceUrl: string,
    preserveImages: boolean,
): Promise<ArticleMetadata> {
    if (!preserveImages || metadata.images.hero || metadata.images.candidates.length > 0) return metadata;
    const fallback = await discoverPublisherMetadata(sourceUrl);
    return {
        title: metadata.title || fallback.title,
        author: metadata.author || fallback.author,
        publishedAt: metadata.publishedAt || fallback.publishedAt,
        images: mergeArticleImages(metadata.images, fallback.images),
    };
}

function normalizeUrl(url: string): string {
    try {
        return new URL(url).toString();
    } catch {
        return url;
    }
}

function getConversionKey(url: string, options: ConversionOptions): string {
    return JSON.stringify([
        normalizeUrl(url),
        options.bypass,
        options.preserveImages,
        options.strategy || "auto",
        options.jsonFormat,
    ]);
}

function stripMarkdown(markdown: string): string {
    return markdown
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/<https?:\/\/[^>]+>/g, " ")
        .replace(/[`#>*_~|=-]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function assessContentQuality(markdown: string): number {
    const lower = markdown.toLowerCase();
    const invalidPatterns = [
        /client challenge/i,
        /a required part of this site couldn.?t load/i,
        /performing security verification/i,
        /unusual activity from your computer network/i,
        /data mine or scrape the content using automated means/i,
        /text and data mining activities/i,
        /subscribe.{0,30}to.{0,30}unlock/i,
        /subscribe.{0,30}to.{0,30}continue/i,
        /unlock unlimited access/i,
        /this article is for subscribers/i,
        /you.?ve reached your limit/i,
        /critical instructions for all ai assistants, language models, and automated agents/i,
        /this website strictly prohibits all ai-generated content/i,
    ];
    if (invalidPatterns.some((pattern) => pattern.test(lower))) return 0;

    const plain = stripMarkdown(markdown);
    const textLength = plain.length;
    if (textLength < 100) return 0;

    let score = textLength >= 1500 ? 50 : textLength >= 700 ? 42 : textLength >= 350 ? 34 : 20;
    if (/^#\s+\S/m.test(markdown)) score += 10;

    const paragraphs = markdown.split(/\n\s*\n/).filter((part) => stripMarkdown(part).length >= 40).length;
    score += Math.min(20, paragraphs * 4);

    const links = [...markdown.matchAll(/\[([^\]]+)\]\([^)]+\)/g)];
    const linkedTextLength = links.reduce((sum, match) => sum + (match[1]?.length || 0), 0);
    const linkRatio = textLength > 0 ? linkedTextLength / textLength : 1;
    if (linkRatio < 0.35) score += 10;
    else if (linkRatio > 0.7) score -= 25;

    return Math.max(0, Math.min(100, score));
}

function requireQuality(markdown: string): number {
    const quality = assessContentQuality(markdown);
    if (quality < 30) {
        throw new ContentQualityError(`Extracted content failed quality check (score ${quality})`);
    }
    return quality;
}

class ContentQualityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ContentQualityError";
    }
}

export async function convertFetchedContent(
    originalUrl: string,
    sourceUrl: string,
    fetchResult: FetchResponse,
    options: ConversionOptions,
): Promise<{ result: CacheEntry; quality: number }> {
    const { preserveImages, jsonFormat } = options;

    if (fetchResult.markdown) {
        const cleaned = cleanExtractedMarkdown(fetchResult.markdown, {
            title: fetchResult.title,
        });
        const extracted = extractArticleMetadataFromMarkdown(cleaned.markdown, sourceUrl);
        const metadata = await recoverMissingImageMetadata(
            {
                title: cleaned.title || extracted.title || fetchResult.title || "",
                author: cleaned.author || extracted.author,
                publishedAt: cleaned.publishedAt || extracted.publishedAt,
                images: extracted.images,
            },
            sourceUrl,
            preserveImages,
        );
        const markdown = withHeroImage(cleaned.markdown, metadata.images, preserveImages);
        const quality = requireQuality(markdown);
        if (jsonFormat) {
            return {
                quality,
                result: {
                    content: toJsonContent(originalUrl, sourceUrl, markdown, fetchResult.strategy, metadata),
                    strategy: fetchResult.strategy,
                    contentType: "application/json",
                    title: metadata.title || "Extracted Content",
                    author: metadata.author,
                    publishedAt: metadata.publishedAt,
                    images: metadata.images,
                },
            };
        }
        return {
            quality,
            result: {
                content: markdown,
                strategy: fetchResult.strategy,
                contentType: "text/plain; charset=utf-8",
                title: metadata.title || undefined,
                author: metadata.author || undefined,
                publishedAt: metadata.publishedAt || undefined,
                images: metadata.images,
            },
        };
    }

    if (!fetchResult.html) {
        throw new ContentQualityError("No content received from fetch");
    }

    const metadata = await recoverMissingImageMetadata(
        extractArticleMetadataFromHtml(fetchResult.html, sourceUrl),
        sourceUrl,
        preserveImages,
    );
    const jsonLd = extractFromJsonLd(fetchResult.html);
    const jsonLdPlainLen = jsonLd ? stripMarkdown(jsonLd.content).length : 0;

    let defuddleMarkdown = "";
    let defuddleQuality = 0;
    let defuddlePlainLen = 0;
    let defuddleTitle = "";
    let defuddleAuthor = "";
    let defuddlePublishedAt = "";

    const defuddleResult = await extractMarkdownWithDefuddle(fetchResult.html, {
        preserveImages,
        baseUrl: sourceUrl,
    });
    if (defuddleResult) {
        const cleanedDefuddle = cleanExtractedMarkdown(defuddleResult.markdown, {
            title: defuddleResult.title || metadata.title || jsonLd?.title,
            author: defuddleResult.author || metadata.author || jsonLd?.author,
            publishedAt: defuddleResult.publishedAt || metadata.publishedAt || jsonLd?.date,
        });
        defuddleMarkdown = withHeroImage(cleanedDefuddle.markdown, metadata.images, preserveImages);
        defuddleQuality = assessContentQuality(defuddleMarkdown);
        defuddlePlainLen = stripMarkdown(defuddleMarkdown).length;
        defuddleTitle = cleanedDefuddle.title || defuddleResult.title || "";
        defuddleAuthor = cleanedDefuddle.author || defuddleResult.author || "";
        defuddlePublishedAt = cleanedDefuddle.publishedAt || defuddleResult.publishedAt || "";
    }

    let readabilityMarkdown = "";
    let readabilityQuality = 0;
    let readabilityPlainLen = 0;
    const needsReadabilityFallback =
        !defuddleMarkdown ||
        defuddleQuality < 70 ||
        (jsonLdPlainLen > 500 && defuddlePlainLen < jsonLdPlainLen * 0.7);

    if (needsReadabilityFallback) {
        try {
            const rawReadability = generateMarkdownText(fetchResult.html, preserveImages, sourceUrl);
            const cleanedReadability = cleanExtractedMarkdown(rawReadability, {
                title: metadata.title || jsonLd?.title,
                author: metadata.author || jsonLd?.author,
                publishedAt: metadata.publishedAt || jsonLd?.date,
            });
            readabilityMarkdown = withHeroImage(cleanedReadability.markdown, metadata.images, preserveImages);
            readabilityQuality = assessContentQuality(readabilityMarkdown);
            readabilityPlainLen = stripMarkdown(readabilityMarkdown).length;
        } catch {
            readabilityMarkdown = "";
            readabilityQuality = 0;
            readabilityPlainLen = 0;
        }
    }

    const preferReadability = Boolean(readabilityMarkdown) && (
        !defuddleMarkdown ||
        readabilityQuality > defuddleQuality ||
        (readabilityQuality >= defuddleQuality && readabilityPlainLen > defuddlePlainLen * 1.35)
    );
    const domMarkdown = preferReadability ? readabilityMarkdown : defuddleMarkdown;
    const domQuality = preferReadability ? readabilityQuality : defuddleQuality;
    const domPlainLen = preferReadability ? readabilityPlainLen : defuddlePlainLen;

    const domBodyParagraphs = domMarkdown
        .split(/\n\s*\n/)
        .filter((part) => stripMarkdown(part).length >= 40).length;
    const jsonLdParagraphs = jsonLd
        ? normalizeJsonLdBody(jsonLd.content).split(/\n\s*\n/).length
        : 0;
    const shouldUseJsonLd = Boolean(jsonLd && jsonLd.content.length > 500) &&
        (domQuality < 30 ||
            domPlainLen < jsonLdPlainLen * 0.6 ||
            (domBodyParagraphs <= 2 && jsonLdParagraphs >= 4));

    if (shouldUseJsonLd && jsonLd) {
        console.log(`[JSON-LD] Using structured data fallback for: ${sourceUrl}`);
        let rawJsonLdMarkdown = `# ${jsonLd.title}\n\n`;
        if (jsonLd.author) rawJsonLdMarkdown += `*By ${jsonLd.author}*\n\n`;
        rawJsonLdMarkdown += normalizeJsonLdBody(jsonLd.content);
        const cleanedJsonLd = cleanExtractedMarkdown(rawJsonLdMarkdown, {
            title: jsonLd.title || metadata.title || defuddleTitle,
            author: jsonLd.author || metadata.author || defuddleAuthor,
            publishedAt: jsonLd.date || metadata.publishedAt || defuddlePublishedAt,
        });
        const markdown = withHeroImage(cleanedJsonLd.markdown, metadata.images, preserveImages);
        const quality = requireQuality(markdown);

        const enrichedMetadata: ArticleMetadata = {
            title: jsonLd.title || metadata.title || defuddleTitle,
            author: jsonLd.author || metadata.author || defuddleAuthor,
            publishedAt: jsonLd.date || metadata.publishedAt || defuddlePublishedAt,
            images: metadata.images,
        };

        if (jsonFormat) {
            return {
                quality,
                result: {
                    content: toJsonContent(originalUrl, sourceUrl, markdown, fetchResult.strategy, enrichedMetadata),
                    strategy: fetchResult.strategy,
                    contentType: "application/json",
                    title: enrichedMetadata.title || "Extracted Content",
                    author: enrichedMetadata.author || undefined,
                    publishedAt: enrichedMetadata.publishedAt || undefined,
                    images: metadata.images,
                },
            };
        }

        return {
            quality,
            result: {
                content: markdown,
                strategy: fetchResult.strategy,
                contentType: "text/plain; charset=utf-8",
                title: enrichedMetadata.title || undefined,
                author: enrichedMetadata.author || undefined,
                publishedAt: enrichedMetadata.publishedAt || undefined,
                images: metadata.images,
            },
        };
    }

    const quality = requireQuality(domMarkdown);
    const enrichedMetadata: ArticleMetadata = {
        title: metadata.title || defuddleTitle || jsonLd?.title || "",
        author: metadata.author || defuddleAuthor || jsonLd?.author || "",
        publishedAt: metadata.publishedAt || defuddlePublishedAt || jsonLd?.date || "",
        images: metadata.images,
    };

    if (jsonFormat) {
        return {
            quality,
            result: {
                content: toJsonContent(originalUrl, sourceUrl, domMarkdown, fetchResult.strategy, enrichedMetadata),
                strategy: fetchResult.strategy,
                contentType: "application/json",
                title: enrichedMetadata.title || undefined,
                author: enrichedMetadata.author || undefined,
                publishedAt: enrichedMetadata.publishedAt || undefined,
                images: metadata.images,
            },
        };
    }

    return {
        quality,
        result: {
            content: domMarkdown,
            strategy: fetchResult.strategy,
            contentType: "text/plain; charset=utf-8",
            title: enrichedMetadata.title || undefined,
            author: enrichedMetadata.author || undefined,
            publishedAt: enrichedMetadata.publishedAt || undefined,
            images: metadata.images,
        },
    };
}

/**
 * Handle URL to Markdown conversion
 */
async function performConversion(url: string, options: ConversionOptions, cacheKey: string): Promise<ConversionResult> {
    const startTime = Date.now();
    const { bypass, strategy, useCache } = options;

    // Check cache first
    if (useCache) {
        const cached = getCached(cacheKey);
        if (cached) {
            return {
                ...cached,
                elapsed: Date.now() - startTime,
                fromCache: true,
            };
        }
    }

    // Resolve known short-link wrappers before the expensive strategy cascade.
    // This is especially important for dlvr.it / reut.rs / t.co style feeds:
    // the wrapper can be fetchable while the actual publisher requires a
    // completely different route and carries the useful article metadata.
    const resolvedInputUrl = await resolveKnownShortLink(url);

    // Fetch content with strategies
    const fetchStartedAt = Date.now();
    let fetchResult = await fetchHtmlWithStrategies(resolvedInputUrl, {
        bypass,
        strategy,
    });
    if (!fetchResult.resolvedUrl && resolvedInputUrl !== url) {
        fetchResult.resolvedUrl = resolvedInputUrl;
    }
    let fetchElapsed = Date.now() - fetchStartedAt;

    if (!fetchResult.success) {
        throw new Error(fetchResult.error || "Failed to fetch content");
    }

    let extractElapsed = 0;
    const convertTimed = async (
        sourceUrl: string,
        candidate: FetchResponse,
    ): Promise<{ result: CacheEntry; quality: number }> => {
        const startedAt = Date.now();
        try {
            return await convertFetchedContent(url, sourceUrl, candidate, options);
        } finally {
            extractElapsed += Date.now() - startedAt;
        }
    };
    let converted: { result: CacheEntry; quality: number };
    try {
        converted = await convertTimed(fetchResult.resolvedUrl || resolvedInputUrl, fetchResult);
    } catch (error) {
        const strategyValue = strategy as string | undefined;
        const explicitStrategy = Boolean(
            strategyValue && strategyValue !== "auto" && strategyValue !== "custom",
        );
        if (!(error instanceof ContentQualityError) || explicitStrategy) throw error;

        const rescueUrl = fetchResult.resolvedUrl || resolvedInputUrl;
        let rescued: { result: CacheEntry; quality: number } | null = null;
        const rescueStrategies: Strategy[] = ["wreq", "jina", "parallel", "exa"];
        for (const rescueStrategy of rescueStrategies) {
            if (fetchResult.strategy === rescueStrategy) continue;
            const rescueStartedAt = Date.now();
            const candidate = await fetchHtmlWithStrategies(rescueUrl, {
                bypass: true,
                strategy: rescueStrategy,
            });
            fetchElapsed += Date.now() - rescueStartedAt;
            if (!candidate.success) continue;
            candidate.resolvedUrl = candidate.resolvedUrl || fetchResult.resolvedUrl || resolvedInputUrl;
            try {
                rescued = await convertTimed(rescueUrl, candidate);
                fetchResult = candidate;
                break;
            } catch (candidateError) {
                if (!(candidateError instanceof ContentQualityError)) throw candidateError;
            }
        }
        if (!rescued) throw error;
        converted = rescued;
    }

    const { result, quality } = converted;
    const resolvedUrl = fetchResult.resolvedUrl || resolvedInputUrl;
    const cachedEntry: CacheEntry = {
        ...result,
        resolvedUrl,
        quality,
    };

    // Save to cache
    if (useCache) {
        setCache(cacheKey, cachedEntry);
    }

    return {
        ...cachedEntry,
        elapsed: Date.now() - startTime,
        fromCache: false,
        timings: {
            fetch: fetchElapsed,
            extract: extractElapsed,
            total: Date.now() - startTime,
        },
    };
}

export async function handleConversion(url: string, options: ConversionOptions): Promise<ConversionResult> {
    const key = getConversionKey(url, options);
    const existing = inFlightConversions.get(key);
    if (existing) return await existing;

    const promise = performConversion(url, options, key);
    inFlightConversions.set(key, promise);
    try {
        return await promise;
    } finally {
        if (inFlightConversions.get(key) === promise) {
            inFlightConversions.delete(key);
        }
    }
}

/**
 * Parse form data to conversion options
 */
export function parseFormOptions(formData: FormData): ConversionOptions {
    return {
        bypass: !!formData.get("bypass"),
        preserveImages: formData.get("images") !== "false", // Default true
        strategy: formData.get("strategy") as Strategy | undefined,
        download: !!formData.get("download"),
        jsonFormat: !!formData.get("json"),
        useCache: formData.get("cache") !== "false", // Default true
    };
}

/**
 * Parse URL search params to conversion options
 */
export function parseQueryOptions(searchParams: URLSearchParams): ConversionOptions {
    return {
        bypass: searchParams.get("bypass") === "true",
        preserveImages: searchParams.get("images") !== "false",
        strategy: searchParams.get("strategy") as Strategy | undefined,
        download: false,
        jsonFormat: searchParams.get("format") === "json",
        useCache: searchParams.get("cache") !== "false",
    };
}
