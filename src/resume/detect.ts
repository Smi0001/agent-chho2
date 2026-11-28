import type { RateLimitInfo } from "../providers/types.js";
import { ClaudeAgentRunError } from "../providers/claude-agent.js";

/** Subset of @ai-sdk/provider's APICallError we actually read — avoided importing
 *  the class itself so detect.ts has no hard dependency on the vercel path. */
interface ApiCallErrorLike {
  name?: string;
  statusCode?: number;
  isRetryable?: boolean;
  responseHeaders?: Record<string, string>;
}

function isApiCallErrorLike(err: unknown): err is ApiCallErrorLike {
  return (
    typeof err === "object" &&
    err !== null &&
    "statusCode" in err &&
    ("responseHeaders" in err || "isRetryable" in err)
  );
}

/** First header present, case-insensitive key already lowercased by the SDK. */
function firstHeader(headers: Record<string, string> | undefined, ...names: string[]): string | undefined {
  if (!headers) return undefined;
  for (const n of names) if (headers[n] !== undefined) return headers[n];
  return undefined;
}

/** A header value that is either a delta in seconds (`retry-after: 30`) or an
 *  absolute epoch-seconds reset time (the anthropic/openai `*-reset` headers). */
function parseResetHeader(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const n = Number(value);
  if (Number.isFinite(n)) {
    // Treat small numbers as a relative delta (seconds from now), large ones as an
    // absolute epoch. 10 years in seconds (~3.15e8) is comfortably below any
    // plausible current epoch-seconds value, so this split is unambiguous in practice.
    return n < 315_360_000 ? new Date(Date.now() + n * 1000) : new Date(n * 1000);
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Classify a thrown run error as a rate-limit/quota pause, or return null if it's
 * an ordinary failure. `captured` is the best signal available: for claude-agent,
 * the orchestrator passes through whatever RunOptions.onRateLimit last reported
 * during this run (an exact subscription reset time), which always wins over the
 * coarser signals read from the thrown error itself.
 */
export function classifyRunError(
  providerId: string,
  err: unknown,
  captured?: RateLimitInfo,
): RateLimitInfo | null {
  if (captured) return captured;

  if (providerId === "claude-agent") {
    if (!(err instanceof ClaudeAgentRunError) || !err.apiError) return null;
    const { status, kind } = err.apiError;
    const isRateLimit = kind === "rate_limit" || kind === "overloaded" || status === 429 || status === 529;
    if (!isRateLimit) return null;
    // No response headers reach a query() consumer for a raw API key — see
    // ClaudeAgentRunError's doc comment — so there is no exact reset time here.
    return { scope: "api-quota" };
  }

  if (providerId === "vercel") {
    if (!isApiCallErrorLike(err)) return null;
    const retryable = err.statusCode === 429 || err.isRetryable === true;
    if (!retryable) return null;
    const resetAt =
      parseResetHeader(firstHeader(err.responseHeaders, "retry-after")) ??
      parseResetHeader(
        firstHeader(
          err.responseHeaders,
          "anthropic-ratelimit-requests-reset",
          "anthropic-ratelimit-tokens-reset",
          "anthropic-ratelimit-unified-5h-reset",
          "x-ratelimit-reset-requests",
          "x-ratelimit-reset-tokens",
        ),
      );
    if (err.statusCode !== 429) {
      // A retryable non-429 (e.g. 5xx/overloaded) has no quota "reset" concept —
      // leave resetAt unset so the caller falls back to backoff polling.
      return { scope: "unknown" };
    }
    return { resetAt, scope: "api-quota" };
  }

  return null;
}
