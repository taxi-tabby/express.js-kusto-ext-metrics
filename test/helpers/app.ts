import type { Express, NextFunction, Request, RequestHandler, Response, Router } from 'express';
import type { AddressInfo } from 'net';
import { metrics, MetricsExtension, MetricsOptions } from '../../src';
import { Family, parseExposition } from './exposition';

/** The behaviour must be the same on both majors: core 0.2.8 and older run on Express 4. */
export const EXPRESS = [
    ['Express 4', 'express4'],
    ['Express 5', 'express'],
] as const;

export interface Setup {
    app: Express;
    express: any;
    /** What the core does for one route folder: `app.use(pattern, ...middlewares, router)`. */
    folder(pattern: any, define: (router: Router) => void, ...middlewares: any[]): void;
}

export interface TestLog {
    Info: jest.Mock;
    Warn: jest.Mock;
    Error: jest.Mock;
}

export interface TestApp {
    app: Express;
    extension: MetricsExtension;
    log: TestLog;
    port: number;
    get(path: string, init?: RequestInit): Promise<{ status: number; text: string; headers: Headers }>;
    /** Scrapes `/metrics` and validates the text. */
    scrape(): Promise<Map<string, Family>>;
    /** `http_requests_total` as `"GET /rooms/:id 200 x3"`, once nothing is in flight. */
    requests(): Promise<string[]>;
    /** `http_requests_in_flight` as `"GET /rooms/:id 2"`, zeros included. */
    inFlight(): Promise<string[]>;
}

export interface StartOptions extends MetricsOptions {
    /** Runs before the extension's `onInit`, like the core's own middleware or an earlier extension. */
    before?: (app: Express) => void;
    extension?: MetricsExtension;
}

/** How the server was started. `npm run dev` runs the TypeScript sources; a deployed server runs a build. */
export function startedAs(nodeEnv: string | undefined, entryFile = 'src/index.ts'): void {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
    process.argv[1] = `/srv/app/${entryFile}`;
}
startedAs('development');

export const silentLog = (): TestLog => ({ Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() });

const running: (() => Promise<void>)[] = [];

/** Call from `afterEach`. */
export async function stopApps(): Promise<void> {
    startedAs('development');
    await Promise.all(running.splice(0).map((stop) => stop()));
}

/** Builds an app in the core's order: extension init, middleware and routes, error handler last. */
export async function startApp(pkg: string, configure: (setup: Setup) => void, options: StartOptions = {}): Promise<TestApp> {
    const { before, extension: given, ...metricsOptions } = options;
    const express = require(pkg);
    const app: Express = express();
    const log = silentLog();
    const extension = given ?? metrics({ defaultMetrics: false, ...metricsOptions });

    before?.(app);
    await extension.onInit!({ app, config: {}, registerMiddleware: (mw: RequestHandler) => app.use(mw), log });
    configure({
        app,
        express,
        folder(pattern, define, ...middlewares) {
            const router = express.Router({ mergeParams: true });
            define(router);
            app.use(pattern, ...middlewares, router);
        },
    });
    app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
        if (res.headersSent) return next(err);
        res.status(err.status ?? 500).json({ error: err.message });
    });

    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    running.push(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    const metricsPath = metricsOptions.path ?? '/metrics';
    const get: TestApp['get'] = async (path, init) => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual', ...init });
        return { status: res.status, text: await res.text(), headers: res.headers };
    };
    const scrape = async () => {
        const res = await get(metricsPath);
        if (res.status !== 200) throw new Error(`scrape answered ${res.status}`);
        return parseExposition(res.text);
    };
    const inFlight = async () =>
        (await scrape()).get('http_requests_in_flight')!.samples.map((s) => `${s.labels.method} ${s.labels.route} ${s.value}`).sort();

    return {
        app,
        extension,
        log,
        port,
        get,
        scrape,
        inFlight,
        async requests() {
            // The client can finish reading before the server emits `finish`.
            await until(async () => (await inFlight()).every((line) => line.endsWith(' 0')));
            return (await scrape())
                .get('http_requests_total')!
                .samples.map((s) => `${s.labels.method} ${s.labels.route} ${s.labels.status} x${s.value}`)
                .sort();
        },
    };
}

export async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error('condition was not met in time');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}
