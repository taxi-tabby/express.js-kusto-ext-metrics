import type { Express, NextFunction, Request, Response } from 'express';

/** `route` label of every request that no route handled. Patterns start with `/`, so it cannot clash. */
export const UNMATCHED = 'unmatched';

const TRACE = Symbol('kusto-metrics.trace');
const ROUTE = Symbol('kusto-metrics.route');

interface MatchedRoute {
    path?: unknown;
    methods?: { _all?: boolean };
}

type TracedRequest = Request & { [TRACE]?: RouteTrace; [ROUTE]?: MatchedRoute };

/** A mount point (usually a route folder) that a request is inside of. */
interface Mount {
    pattern: string;
    /** `req.baseUrl` and `req.url` on entry. They hold real URL values, so they never end up in a label. */
    baseUrl: string;
    url: string;
}

interface Match {
    route: MatchedRoute;
    baseUrl: string;
    mount: Mount | undefined;
}

/**
 * Follows one request through the app and knows its `route` label at any moment.
 * While the request runs it only stores what it sees; the label is worked out when it is read.
 */
export class RouteTrace {
    private mount: Mount | undefined;
    private matched: Match | undefined;

    enter(mount: Mount): void {
        this.mount = mount;
    }

    leave(): void {
        this.mount = undefined;
    }

    match(route: MatchedRoute, baseUrl: string): void {
        this.matched = { route, baseUrl, mount: this.mount };
    }

    get label(): string {
        const { mount, matched } = this;
        // Inside a mount where no route has matched: its own middleware answered or failed.
        if (mount && matched?.mount !== mount) return /^\/?(\?|$)/.test(mount.url) ? mount.pattern : `${mount.pattern}/*`;
        if (!matched || isNotFoundRoute(matched.route)) return UNMATCHED;
        return joinPattern(basePatternOf(matched), matched.route.path);
    }
}

/** Starts following a request. `undefined` if that has already begun: an app can hand a request back to itself. */
export function traceRequest(req: Request): RouteTrace | undefined {
    const traced = req as TracedRequest;
    if (traced[TRACE]) return undefined;
    return (traced[TRACE] = new RouteTrace());
}

/**
 * Makes `app` report which mount and route each request is in. Must run before the routes are mounted.
 *
 * Neither can be read when the response ends: `req.baseUrl` holds the real URL (`/rooms/42`), and Express
 * resets it when a handler fails, which would file errors under the wrong route.
 */
export function trackRoutes(app: Express, onMount: (pattern: string) => void): void {
    recordMatches(app);

    const use: (...args: any[]) => Express = app.use;
    app.use = function (this: Express, ...args: any[]): Express {
        const path = mountPathOf(args);
        const mounts = [path].flat(Infinity).filter((p) => p !== undefined && p !== '/');
        // Markers are layers of their own, so the project's handlers and arguments stay untouched.
        // Reversed: Express takes the first path that matches, and here the last marker wins.
        for (const mount of mounts.reverse()) {
            const pattern = joinPattern('', mount);
            onMount(pattern);
            use.call(this, mount, enterMarker(pattern));
        }
        const result = use.apply(this, args);
        // Skipped while an error is pending, so a failure inside the mount stays with the mount.
        if (mounts.length > 0) use.call(this, path, leaveMarker);
        return result;
    } as Express['use'];
}

/** Express assigns `req.route` at the moment a route matches; that is when mount and route are both known. */
function recordMatches(app: Express): void {
    Object.defineProperty(app.request, 'route', {
        configurable: true,
        enumerable: true,
        get(this: TracedRequest) {
            return this[ROUTE];
        },
        set(this: TracedRequest, route: MatchedRoute) {
            this[ROUTE] = route;
            if (route && !this.res?.headersSent) this[TRACE]?.match(route, this.baseUrl || '');
        },
    });
}

// Once the response has started its label is final: handlers may still call next() afterwards.
function enterMarker(pattern: string) {
    return function metricsEnterMount(req: Request, res: Response, next: NextFunction): void {
        if (!res.headersSent) (req as TracedRequest)[TRACE]?.enter({ pattern, baseUrl: req.baseUrl, url: req.url });
        next();
    };
}

function leaveMarker(req: Request, res: Response, next: NextFunction): void {
    if (!res.headersSent) (req as TracedRequest)[TRACE]?.leave();
    next();
}

/** The path argument of an `app.use()` call, found the way Express finds it. */
function mountPathOf(args: unknown[]): unknown {
    let first = args[0];
    while (Array.isArray(first) && first.length > 0) first = first[0];
    return typeof first === 'function' ? undefined : args[0];
}

/** The pattern behind the `baseUrl` a route matched under. */
function basePatternOf({ baseUrl, mount }: Match): string {
    if (mount?.baseUrl === baseUrl) return mount.pattern;
    if (baseUrl === '') return '';
    // A router mounted inside another router: Express does not tell us its pattern.
    return mount && baseUrl.startsWith(`${mount.baseUrl}/`) ? `${mount.pattern}/*` : '/*';
}

/** Paths that `router.NOTFOUND()` registers: core 0.2.9 and later (Express 5), and older ones (Express 4). */
function isNotFoundRoute({ path, methods }: MatchedRoute): boolean {
    return path === '/{*notFound}' || (path === '*' && methods?._all === true);
}

function joinPattern(prefix: string, path: unknown): string {
    return prefix + (path === '/' ? '' : describePath(path)) || '/';
}

function describePath(path: unknown): string {
    if (Array.isArray(path)) return `(${path.map(describePath).join('|')})`;
    if (path instanceof RegExp) return String(path);
    const text = String(path).replace(/(?!^)\/+$/, '');
    return text === '' || text.startsWith('/') ? text : `/${text}`;
}
