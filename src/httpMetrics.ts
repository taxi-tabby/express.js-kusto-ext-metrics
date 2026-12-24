import type { Request, RequestHandler, Response } from 'express';
import type { Socket } from 'net';
import { Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';
import { RouteTrace, traceRequest } from './routeTracker';
import type { KustoLog } from './types';

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** nginx's code for "client closed request": the connection ended before a status was sent. */
const CONNECTION_CLOSED = '499';

interface LiveRequest {
    method: string;
    trace: RouteTrace;
}

interface InFlightSeries {
    labels: { method: string; route: string };
    count: number;
}

export interface HttpMetricsOptions {
    registry: Registry;
    prefix: string;
    buckets: number[] | undefined;
}

/** Request count, duration and in-flight requests, by method and route pattern. */
export class HttpMetrics {
    private readonly requests: Counter<'method' | 'route' | 'status'>;
    private readonly durations: Histogram<'method' | 'route' | 'status'>;
    private readonly live = new Set<LiveRequest>();
    private readonly inFlight = new Map<string, InFlightSeries>();
    private readonly openBySocket = new WeakMap<Socket, Set<() => void>>();

    constructor({ registry, prefix, buckets }: HttpMetricsOptions) {
        const registers = [registry];
        this.requests = new Counter({
            name: `${prefix}http_requests_total`,
            help: 'HTTP requests by the status that was sent; 499 means the connection closed before that.',
            labelNames: ['method', 'route', 'status'],
            registers,
        });
        this.durations = new Histogram({
            name: `${prefix}http_request_duration_seconds`,
            help: 'Time from receiving an HTTP request to the end of its response.',
            labelNames: ['method', 'route', 'status'],
            registers,
            ...(buckets && { buckets }),
        });
        const gauge = new Gauge({
            name: `${prefix}http_requests_in_flight`,
            help: 'HTTP requests being handled right now.',
            labelNames: ['method', 'route'],
            registers,
            collect: () => {
                for (const { labels, count } of this.countInFlight()) gauge.set(labels, count);
            },
        });
    }

    /** Express middleware. Whatever goes wrong while recording, the request goes on. */
    middleware(log: KustoLog): RequestHandler {
        const quietly = reportFirstFailure(log);
        return (req, res, next) => {
            quietly(() => this.track(req, res, quietly));
            next();
        };
    }

    private track(req: Request, res: Response, quietly: (work: () => void) => void): void {
        const trace = traceRequest(req);
        if (!trace) return; // still the same request, so still one response
        const live: LiveRequest = { method: METHODS.has(req.method) ? req.method : 'OTHER', trace };
        const startedAt = performance.now();
        const open = this.openOn(req.socket);
        const settle = (): void => {
            if (!this.live.delete(live)) return; // whichever event comes first wins
            open.delete(settle);
            quietly(() => this.record(live, res, (performance.now() - startedAt) / 1000));
        };
        res.once('finish', settle);
        res.once('close', settle);
        open.add(settle);
        this.live.add(live);
        // Earlier middleware may have answered already, or waited until the client left: no event will come.
        if (res.writableFinished || req.socket.destroyed) settle();
    }

    /**
     * Requests to settle when their connection closes. A pipelined response that is still queued behind
     * another one emits neither `finish` nor `close`, and would stay in flight forever.
     */
    private openOn(socket: Socket): Set<() => void> {
        const known = this.openBySocket.get(socket);
        if (known) return known;
        const open = new Set<() => void>();
        this.openBySocket.set(socket, open);
        socket.once('close', () => open.forEach((settle) => settle()));
        return open;
    }

    private record({ method, trace }: LiveRequest, res: Response, seconds: number): void {
        const route = trace.label;
        this.seriesFor(method, route);
        const labels = { method, route, status: statusOf(res) };
        this.requests.inc(labels);
        this.durations.observe(labels, seconds);
    }

    /** Counted from the live requests at scrape time, so it cannot drift. Known series stay, at zero. */
    private countInFlight(): Iterable<InFlightSeries> {
        for (const series of this.inFlight.values()) series.count = 0;
        for (const { method, trace } of this.live) this.seriesFor(method, trace.label).count++;
        return this.inFlight.values();
    }

    private seriesFor(method: string, route: string): InFlightSeries {
        const key = `${method} ${route}`;
        let series = this.inFlight.get(key);
        if (!series) this.inFlight.set(key, (series = { labels: { method, route }, count: 0 }));
        return series;
    }
}

function statusOf(res: Response): string {
    if (!res.headersSent) return CONNECTION_CLOSED;
    const status = res.statusCode;
    return Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : 'other';
}

/** Runs work that must never throw: it is called from the request path and from event listeners. */
function reportFirstFailure(log: KustoLog): (work: () => void) => void {
    let reported = false;
    return (work) => {
        try {
            work();
        } catch (error) {
            if (reported) return;
            reported = true;
            try {
                log.Warn('[kusto-metrics] recording a request failed; further failures are not logged', { error });
            } catch {
                // nothing left to tell
            }
        }
    };
}
