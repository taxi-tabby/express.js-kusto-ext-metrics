import { createHash, timingSafeEqual } from 'crypto';
import type { Request, RequestHandler, Response } from 'express';
import type { Registry } from '@prometheus-io/client';
import type { ResolvedOptions } from './options';
import type { KustoLog } from './types';

/**
 * - `guarded`: `token` and/or `allow` decide.
 * - `local-only`: development without either.
 * - `closed`: anywhere else without either; always 404.
 */
export type Protection = 'guarded' | 'local-only' | 'closed';

export function protectionFor({ token, tokenBlank, allow }: ResolvedOptions): Protection {
    const development = isDevelopment();
    // The project meant to have a token: do not fall back to `allow` alone.
    if (tokenBlank && !development) return 'closed';
    if (token !== undefined || allow) return 'guarded';
    return development ? 'local-only' : 'closed';
}

/**
 * Whether the server runs from its TypeScript sources with `NODE_ENV=development`, as `npm run dev` does.
 *
 * `NODE_ENV` alone would open deployed servers. A build has `production` compiled into it, but not into this
 * package, which sees what `.env` says, and the core's `.env.template` says `development`.
 */
function isDevelopment(): boolean {
    return process.env.NODE_ENV === 'development' && /\.[cm]?ts$/.test(process.argv[1] ?? '');
}

const REFUSALS = {
    401: 'Unauthorized\n',
    403: 'Forbidden\n',
    404: 'Not Found\n',
};

export class MetricsEndpoint {
    private readonly expectedToken: Buffer | undefined;

    constructor(
        private readonly registry: Registry,
        private readonly options: ResolvedOptions,
        private readonly protection: Protection,
        private readonly log: KustoLog,
    ) {
        this.expectedToken = options.token === undefined ? undefined : digest(options.token);
    }

    readonly handler: RequestHandler = (req, res, next) => {
        this.respond(req, res).catch(next);
    };

    private async respond(req: Request, res: Response): Promise<void> {
        const refused = await this.refusal(req);
        if (refused) {
            if (refused === 401) res.setHeader('WWW-Authenticate', 'Bearer');
            const localOnly = refused === 403 && this.protection === 'local-only';
            return send(res, refused, localOnly ? 'Without `token` or `allow`, metrics are served to localhost only.\n' : REFUSALS[refused]);
        }
        let body: string;
        try {
            body = await this.registry.metrics();
        } catch (error) {
            this.log.Error('[kusto-metrics] collecting the metrics failed', { error });
            return send(res, 500, 'Internal Server Error\n');
        }
        send(res, 200, body, this.registry.contentType);
    }

    /** The status to refuse the request with, or `undefined` to serve it. */
    private async refusal(req: Request): Promise<keyof typeof REFUSALS | undefined> {
        if (this.protection === 'closed') return 404;
        if (this.protection === 'local-only') return isLocal(req) ? undefined : 403;
        if (this.expectedToken && !timingSafeEqual(digest(bearerToken(req)), this.expectedToken)) return 401;
        if (!this.options.allow) return undefined;
        try {
            return (await this.options.allow(req)) === true ? undefined : 403;
        } catch (error) {
            this.log.Error('[kusto-metrics] the `allow` check failed; access was denied', { error });
            return 403;
        }
    }
}

function send(res: Response, status: number, body: string, contentType = 'text/plain; charset=utf-8'): void {
    res.statusCode = status;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(body);
}

function bearerToken(req: Request): string {
    return /^Bearer +(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
}

/** Digests have one length, so comparing them tells nothing about the length of the token. */
function digest(value: string): Buffer {
    return createHash('sha256').update(value).digest();
}

/**
 * Looks at the socket, not at `req.ip`, which can come from a header the client sends. Through a proxy or a
 * tunnel on this machine everyone has a local address, but those say that they forwarded the request.
 */
function isLocal({ socket, headers }: Request): boolean {
    const forwarded = headers['x-forwarded-for'] ?? headers.forwarded ?? headers['x-real-ip'] ?? headers.via;
    return forwarded === undefined && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(socket.remoteAddress ?? '');
}
