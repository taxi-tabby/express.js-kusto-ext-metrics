import type { Request } from 'express';

export interface MetricsOptions {
    /** Path of the endpoint. Default: `/metrics`. */
    path?: string;
    /** Token the scraper must send as `Authorization: Bearer <token>`. A blank value counts as missing. */
    token?: string | undefined;
    /** Own access check, for example by address. Only a returned `true` grants access. Combined with `token`, both must pass. */
    allow?: (req: Request) => boolean | Promise<boolean>;
    /** Upper bounds of the duration histogram, in seconds, ascending. Default: 0.005 to 10. */
    buckets?: number[];
    /** Also expose Node.js process metrics (CPU, memory, event loop, garbage collection). Default: `true`. */
    defaultMetrics?: boolean;
    /** Put in front of the name of every metric this extension creates, for example `shop_`. */
    prefix?: string;
}

export interface ResolvedOptions {
    path: string;
    token: string | undefined;
    /** `token` was passed but is blank, which usually means that an environment variable is not set. */
    tokenBlank: boolean;
    allow: MetricsOptions['allow'];
    buckets: number[] | undefined;
    defaultMetrics: boolean;
    prefix: string;
}

/** Served by the core in development, for `kusto monitor`. */
const CORE_MONITOR_PATH = '/__kusto/metrics';

/** Validates the options. It throws, so that a mistake stops the boot instead of losing data or protection. */
export function resolveOptions(options: MetricsOptions): ResolvedOptions {
    const { path = '/metrics', allow, buckets, defaultMetrics = true, prefix = '' } = options;

    if (typeof path !== 'string' || !/^(\/[\w.~-]+)+$/.test(path)) {
        throw invalid(`path must be a plain absolute path such as "/metrics", got ${JSON.stringify(path)}`);
    }
    if (path.toLowerCase() === CORE_MONITOR_PATH) {
        throw invalid(`path ${path} belongs to the framework's development monitor; choose another one`);
    }
    if (options.token !== undefined && typeof options.token !== 'string') throw invalid('token must be a string');
    if (allow !== undefined && typeof allow !== 'function') throw invalid('allow must be a function');
    if (typeof prefix !== 'string' || !/^([a-zA-Z_:][\w:]*)?$/.test(prefix)) {
        throw invalid(`prefix may contain only letters, digits, "_" and ":", and must not start with a digit, got ${JSON.stringify(prefix)}`);
    }
    if (buckets !== undefined && !areBounds(buckets)) {
        throw invalid('buckets must be a non-empty array of positive, finite, ascending numbers (seconds)');
    }

    const token = options.token?.trim() || undefined;
    return {
        path,
        token,
        tokenBlank: 'token' in options && token === undefined,
        allow,
        buckets: buckets && [...buckets], // the client library freezes the array it gets
        defaultMetrics,
        prefix,
    };
}

function areBounds(buckets: unknown): boolean {
    return (
        Array.isArray(buckets) &&
        buckets.length > 0 &&
        buckets.every((bound, i) => Number.isFinite(bound) && bound > (i === 0 ? 0 : buckets[i - 1]))
    );
}

function invalid(message: string): TypeError {
    return new TypeError(`[kusto-metrics] ${message}`);
}
