import type { Express, NextFunction, Request, Response } from 'express';

/** `route` label of every request that no route handled. Patterns start with `/`, so it cannot clash. */
export const UNMATCHED = 'unmatched';

const TRACE = Symbol('kusto-metrics.trace');
const ROUTE = Symbol('kusto-metrics.route');

interface MatchedRoute {
    path?: unknown;
    methods?: { _all?: boolean };
    stack?: unknown[];
}

type TracedRequest = Request & { [TRACE]?: RouteTrace; [ROUTE]?: MatchedRoute };

/** A path that something is mounted at, usually a route folder, and that a request is inside of. */
interface Mount {
    path: unknown;
    /** The router it is mounted in, and the mount that led to that router. */
    router: object;
    parent: Mount | undefined;
    /** `req.baseUrl` and `req.url` on entry. They hold real URL values, so they never end up in a label. */
    baseUrl: string;
    url: string;
}

interface Match {
    route: MatchedRoute;
    baseUrl: string;
    mount: Mount | undefined;
}

/** Where a request is: the mount it is inside of, and the last route that matched. */
interface Position {
    mount: Mount | undefined;
    matched: Match | undefined;
}

/**
 * Follows one request through the app and knows its `route` label at any moment.
 * While the request runs it only stores what it sees; the label is worked out when it is read.
 */
export class RouteTrace {
    private position: Position = { mount: undefined, matched: undefined };
    /** Where it failed. If an error handler lets it go on, the next mount or route makes this obsolete. */
    private failedAt: Position | undefined;

    /** Returns what to call when the request leaves the mount. */
    enter(router: object, path: unknown, baseUrl: string, url: string): (failed: boolean) => void {
        const parent = this.position.mount;
        this.position = { ...this.position, mount: { path, router, parent, baseUrl, url } };
        this.failedAt = undefined;
        return (failed) => {
            this.failedAt = failed ? (this.failedAt ?? this.position) : undefined;
            this.position = { ...this.position, mount: parent };
        };
    }

    match(route: MatchedRoute, baseUrl: string): void {
        const { mount } = this.position;
        this.position = { mount, matched: { route, baseUrl, mount } };
        this.failedAt = undefined;
    }

    get label(): string {
        const { mount, matched } = this.failedAt ?? this.position;
        // Inside a mount where no route has matched: its own middleware answered or failed.
        if (mount && matched?.mount !== mount) return patternOf(mount) + (hasPath(mount.url) ? '/*' : '');
        if (!matched || isNotFoundRoute(matched.route)) return UNMATCHED;
        return basePatternOf(matched) + describePath(matched.route.path) || '/';
    }
}

/**
 * Starts following a request. `undefined` if that has already begun: an app can hand a request back to itself.
 *
 * Mount and route cannot be read when the response ends: `req.baseUrl` holds the real URL (`/rooms/42`), and
 * Express resets it when a handler fails, which would file errors under the wrong route.
 */
export function traceRequest(req: Request): RouteTrace | undefined {
    const traced = req as TracedRequest;
    if (traced[TRACE]) return undefined;
    traced[ROUTE] = traced.route;
    Object.defineProperty(traced, 'route', RECORDED_ROUTE);
    return (traced[TRACE] = new RouteTrace());
}

/** Express assigns `req.route` at the moment a route matches; that is when mount and route are both known. */
const RECORDED_ROUTE: PropertyDescriptor & ThisType<TracedRequest> = {
    configurable: true,
    enumerable: true,
    get() {
        return this[ROUTE];
    },
    set(route: MatchedRoute | undefined) {
        this[ROUTE] = route;
        // Routes of Express have a stack. Anything else comes from the app, and could bring real URL values into a label.
        if (Array.isArray(route?.stack) && !this.res?.headersSent) this[TRACE]?.match(route, this.baseUrl || '');
    },
};

const watched = new WeakSet<object>();

/**
 * Lets traces know the mounts that requests go through. Must run before the routes are mounted.
 *
 * A request does not tell which patterns led to it, and not every version of Express keeps them, so `use()` has to
 * be watched. Folders can be routers inside routers that are complete before the app gets to see them, so watching
 * the app is not enough.
 */
export function trackMounts(app: Express): void {
    const routers = routerPrototypeOf(app);
    if (watched.has(routers)) return;
    watched.add(routers);

    const { use } = routers;
    routers.use = function (this: object, ...args: any[]) {
        const path = mountPathOf(args);
        if (describePath(path) === '') return use.apply(this, args);
        const handlers = args.slice(1).flat(Infinity);
        return use.call(this, path, ...handlers.map((handler) => insideMount(this, path, handler)));
    };
}

/** What every router of this copy of Express inherits `use()` from. */
function routerPrototypeOf(app: Express): { use: (...args: any[]) => unknown } {
    // In this order: the getter `app.router` of Express 4 throws.
    let routers = Object.getPrototypeOf((app as any)._router ?? (app as any).router);
    while (!Object.prototype.hasOwnProperty.call(routers, 'use')) routers = Object.getPrototypeOf(routers);
    return routers;
}

/**
 * The handler, except that the request's trace knows the mount while it runs. It is a proxy because Express and
 * others look at properties of handlers, such as `length`, `handle` and `stack`.
 */
function insideMount(router: object, path: unknown, handler: unknown): unknown {
    // Error handlers get requests that failed, and those stay where they failed.
    if (typeof handler !== 'function' || handler.length > 3) return handler;
    return new Proxy(handler, {
        apply(target, self, args) {
            const [req, res, next, ...rest] = args as [TracedRequest, Response, NextFunction];
            // Once the response has started its label is final: handlers may still call next() afterwards.
            if (!req?.[TRACE] || res.headersSent) return Reflect.apply(target, self, args);
            const exit = req[TRACE].enter(router, path, req.baseUrl, req.url);
            const { next: outerNext } = req;
            const leave = (error: unknown): void => {
                if (req.next === goOn) req.next = outerNext;
                if (!res.headersSent) exit(Boolean(error) && error !== 'route' && error !== 'router');
            };
            const goOn = (error?: any): void => {
                leave(error);
                next(error);
            };
            req.next = goOn; // res.render() and res.sendFile() call this one when they fail
            try {
                const result = Reflect.apply(target, self, [req, res, goOn, ...rest]);
                if (result instanceof Promise && !ignoresPromises(router)) {
                    // Runs before Express hears of it. For Express a rejection is a failure even without a reason.
                    result.catch((error) => leave(error || true));
                }
                return result;
            } catch (error) {
                leave(error);
                throw error;
            }
        },
    });
}

/**
 * Whether this is a router of Express 4, the only one with this method. It does not look at what handlers return, and
 * listening to a promise there would hide a rejection that nobody handles.
 */
function ignoresPromises(router: object): boolean {
    return 'process_params' in router;
}

/** The path argument of a `use()` call, found the way Express finds it. */
function mountPathOf(args: unknown[]): unknown {
    let first = args[0];
    while (Array.isArray(first) && first.length > 0) first = first[0];
    return typeof first === 'function' ? '/' : args[0];
}

function patternOf({ router, path, parent }: Mount): string {
    let outer = parent;
    for (let mount = parent; mount; mount = mount.parent) {
        // A router inside itself counts once, or labels would grow with the URL.
        if (mount.router === router) outer = mount.parent;
    }
    return (outer ? patternOf(outer) : '') + describePath(path);
}

/** The pattern behind the `baseUrl` a route matched under. */
function basePatternOf({ baseUrl, mount }: Match): string {
    const known = mount ? patternOf(mount) : '';
    // A router that was put together before this extension was loaded has mounts that nobody saw.
    return baseUrl === (mount?.baseUrl ?? '') ? known : `${known}/*`;
}

/** Whether anything is left of a URL inside a mount. It starts with a host if the request line held the full URL. */
function hasPath(url: string): boolean {
    return !/^(\w+:\/\/[^/?]*)?\/?(\?|$)/.test(url);
}

/** Paths that `router.NOTFOUND()` registers: core 0.2.9 and later (Express 5), and older ones (Express 4). */
function isNotFoundRoute({ path, methods }: MatchedRoute): boolean {
    return path === '/{*notFound}' || (path === '*' && methods?._all === true);
}

/** A path as it appears in a label: empty for `/`, else with a slash in front and none at the end. */
function describePath(path: unknown): string {
    if (Array.isArray(path)) return `(${path.flat(Infinity).map((each) => describePath(each) || '/').join('|')})`;
    if (path instanceof RegExp) return String(path);
    const text = String(path).replace(/\/+$/, '');
    return text === '' || text.startsWith('/') ? text : `/${text}`;
}
