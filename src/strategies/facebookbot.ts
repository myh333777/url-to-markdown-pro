import { decodeResponse, safeFetch } from "../utils.ts";

/**
 * Facebook External Hit Strategy
 * Mimics Facebook crawler to bypass paywalls
 */

export interface FetchResult {
    success: boolean;
    html?: string;
    error?: string;
    strategy: string;
}

const FACEBOOK_USER_AGENTS = [
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "facebookexternalhit/1.1",
    "Facebot",
];

function getRandomItem<T>(arr: T[]): T {
    return arr[Math.floor(Math.random() * arr.length)];
}

export async function fetchWithFacebookbot(url: string, signal?: AbortSignal): Promise<FetchResult> {
    const userAgent = getRandomItem(FACEBOOK_USER_AGENTS);

    try {
        const { response, finalUrl } = await safeFetch(url, {
            signal,
            headers: {
                "User-Agent": userAgent,
                "Referer": "https://www.facebook.com/",
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                "Accept-Language": "en-US,en;q=0.5",
                "Accept-Encoding": "gzip, deflate",
                "Connection": "keep-alive",
            },
        });

        if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            return {
                success: false,
                error: `HTTP ${response.status}: ${response.statusText}`,
                strategy: "facebookbot",
            };
        }

        const contentType = response.headers.get("Content-Type") || "";
        if (!contentType.includes("text/html")) {
            await response.body?.cancel().catch(() => {});
            return {
                success: false,
                error: `Invalid content type: ${contentType}`,
                strategy: "facebookbot",
            };
        }

        const html = await decodeResponse(response);
        const normalizedInput = (() => { try { return new URL(url).toString(); } catch { return url; } })();
        return {
            success: true,
            html,
            ...(finalUrl && finalUrl !== normalizedInput ? { resolvedUrl: finalUrl } : {}),
            strategy: "facebookbot",
        };
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : String(error),
            strategy: "facebookbot",
        };
    }
}
