import type { NextFunction, Request, Response } from 'express';
import { Counter, Histogram, metrics } from '../src';
import { EXPRESS, silentLog, startApp, stopApps, until } from './helpers/app';
import { parseExposition } from './helpers/exposition';

process.env.NO_DEPRECATION = 'router'; // one test returns a promise-like object on purpose

const ok = (_req: Request, res: Response) => void res.send('ok');

afterEach(stopApps);

describe('metrics()', () => {
    it('is a valid Kusto extension', () => {
        const extension = metrics();
        expect(extension.name).toBe('@expressjs-kusto/metrics');
        expect(extension.version).toBe(require('../package.json').version);
        expect(typeof extension.onInit).toBe('function');
        expect(extension.routerMethods).toBeUndefined();
    });

    it.each([
        [{ path: 'metrics' }, /path/],
        [{ path: '/' }, /path/],
        [{ path: '/metrics/:id' }, /path/],
        [{ path: '/metrics?x' }, /path/],
        [{ path: 5 }, /path/],
        [{ path: '/__kusto/metrics' }, /development monitor/],
        [{ path: '/__Kusto/Metrics' }, /development monitor/],
        [{ token: 12345 }, /token/],
        [{ allow: '10.0.0.1' }, /allow/],
        [{ prefix: 'my-app' }, /prefix/],
        [{ prefix: '1app_' }, /prefix/],
        [{ buckets: [] }, /buckets/],
        [{ buckets: [1, 0.5] }, /buckets/],
        [{ buckets: [1, 1] }, /buckets/],
        [{ buckets: [0, 1] }, /buckets/],
        [{ buckets: [1, Infinity] }, /buckets/],
        [{ buckets: ['1'] }, /buckets/],
    ])('rejects %j at boot', (options, message) => {
        expect(() => metrics(options as any)).toThrow(message);
    });

    it('never puts the token in an error message', () => {
        try {
            metrics({ token: { secret: 's3cret' } as any });
        } catch (error) {
            expect(String(error)).not.toContain('s3cret');
        }
        expect.assertions(1);
    });

    it('does not freeze or keep the buckets it was given', () => {
        const buckets = [0.1, 1];
        metrics({ buckets });
        buckets.push(5);
        expect(buckets).toEqual([0.1, 1, 5]);
    });

    it('starts no timers until onInit, because the kusto CLI also loads activation files', async () => {
        const { registry } = metrics();
        expect(await registry.metrics()).not.toContain('process_cpu');
    });
});

describe.each(EXPRESS)('extension on %s', (_name, pkg) => {
    const withRoute = ({ folder }: any) => folder('/rooms/:id', (r: any) => r.get('/', ok));

    it('serves the metrics a project adds to the registry', async () => {
        const t = await startApp(pkg, withRoute);
        const orders = new Counter({ name: 'orders_total', help: 'Orders placed.\nBy kind.', labelNames: ['kind'], registers: [t.extension.registry] });
        new Histogram({ name: 'job_seconds', help: 'Job time.', registers: [t.extension.registry] }).observe(0.2);
        orders.inc({ kind: 'say "hi"\\\n' }, 2);
        const scraped = await t.scrape();
        expect(scraped.get('orders_total')).toMatchObject({ type: 'counter', help: 'Orders placed.\nBy kind.' });
        expect(scraped.get('orders_total')!.samples).toEqual([{ name: 'orders_total', labels: { kind: 'say "hi"\\\n' }, value: 2 }]);
        expect(scraped.get('job_seconds')!.type).toBe('histogram');
    });

    it('adds process metrics by default and prefixes every name', async () => {
        const t = await startApp(pkg, withRoute, { defaultMetrics: undefined, prefix: 'shop_' });
        await t.get('/rooms/1');
        const names = [...(await t.scrape()).keys()];
        expect(names).toEqual(expect.arrayContaining(['shop_http_requests_total', 'shop_process_cpu_seconds_total', 'shop_nodejs_heap_size_used_bytes']));
        expect(names.filter((name) => !name.startsWith('shop_'))).toEqual([]);
    });

    it('can leave process metrics out', async () => {
        const t = await startApp(pkg, withRoute, { defaultMetrics: false });
        expect([...(await t.scrape()).keys()].sort()).toEqual(['http_request_duration_seconds', 'http_requests_in_flight', 'http_requests_total']);
    });

    it('can be created and initialised repeatedly', async () => {
        const first = await startApp(pkg, withRoute, { defaultMetrics: true });
        const second = await startApp(pkg, withRoute, { defaultMetrics: true });
        await first.get('/rooms/1');
        expect(await first.requests()).toEqual(['GET /rooms/:id 200 x1']);
        expect(await second.requests()).toEqual([]);

        const sameExtension = await startApp(pkg, withRoute, { extension: first.extension });
        await sameExtension.get('/rooms/2');
        expect(await sameExtension.requests()).toEqual(['GET /rooms/:id 200 x2']);
    });

    it('does nothing but warn when an app is initialised twice', async () => {
        const t = await startApp(pkg, withRoute);
        for (const extension of [t.extension, metrics({ path: '/second' })]) {
            const log = silentLog();
            await extension.onInit!({ app: t.app, config: {}, registerMiddleware: (mw) => t.app.use(mw), log });
            expect(log.Warn).toHaveBeenCalledTimes(1);
        }
        await t.get('/rooms/1');
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x1']);
        expect((await t.get('/second')).status).toBe(404);
    });

    it('leaves handlers recognisable for code that looks at them', async () => {
        await startApp(pkg, ({ app, express }) => {
            const router = express.Router();
            const sub = express();
            const mounted = jest.fn();
            sub.on('mount', mounted);
            app.use('/a', router).use('/b/:id', sub).use('/c', function named(_err: unknown, _req: unknown, _res: unknown, _next: unknown) {});
            expect(mounted).toHaveBeenCalledWith(app);
            expect([sub.mountpath, sub.path()]).toEqual(['/b/:id', '/b/:id']);
            const [a, , c] = ((app as any)._router ?? (app as any).router).stack.slice(-3).map((layer: any) => layer.handle);
            expect(a.stack).toBe((router as any).stack);
            expect([c.name, c.length]).toEqual(['named', 4]);
        });
    });

    it('gives handlers the `next` that is also `req.next`, as Express does', async () => {
        const seen: [string, boolean][] = [];
        const look = (name: string) => (req: Request, _res: Response, next: NextFunction) => {
            seen.push([name, req.next === next]);
            next();
        };
        const t = await startApp(pkg, ({ app, express }) => {
            app.use('/a', look('in a mount'), express.Router().use('/b', look('deeper')).use(look('back in the router')));
            app.use(look('after next()'));
            app.use('/a', () => {
                throw new Error('boom');
            });
            app.use((_err: unknown, req: Request, res: Response, next: NextFunction) => look('after an error')(req, res, next));
            app.use(look('after the recovery'));
        });
        await t.get('/a/b');
        expect(seen).toEqual(
            ['in a mount', 'deeper', 'back in the router', 'after next()', 'after an error', 'after the recovery'].map((name) => [name, true]),
        );
    });

    it('leaves `req.next` alone when a handler fails after it has passed the request on', async () => {
        const seen: boolean[] = [];
        const t = await startApp(pkg, ({ app, express }) => {
            const failsLate = (_req: Request, _res: Response, next: NextFunction) => {
                next();
                throw new Error('too late');
            };
            const slow = async (req: Request, _res: Response, next: NextFunction) => {
                await new Promise((resolve) => setTimeout(resolve, 5));
                seen.push(req.next === next);
            };
            app.use('/a', failsLate, express.Router().use(slow));
        });
        await t.get('/a');
        await until(() => seen.length > 0);
        expect(seen).toEqual([true]);
    });

    it('hands Express the very promise that a handler returned', async () => {
        const seen: unknown[] = [];
        let then!: jest.SpyInstance;
        const t = await startApp(pkg, ({ app }) => {
            app.use('/orders', (_req, res) => {
                const mail: any = Promise.reject(new Error('mail server is down'));
                mail.catch(() => {}); // dealt with; Jest fails a test that leaves a rejection unhandled
                then = jest.spyOn(mail, 'then');
                seen.push(mail);
                res.send('ok');
                return mail;
            });
            const layer = ((app as any)._router ?? (app as any).router).stack.at(-1);
            const { handle } = layer;
            layer.handle = (...args: unknown[]) => {
                const result = handle(...args);
                seen.push(result);
                return result;
            };
        });
        await t.get('/orders');
        expect(seen).toHaveLength(2);
        expect(seen[1]).toBe(seen[0]);
        // Express 4 does not look at promises. Listening there would hide rejections that nobody handles.
        expect(then.mock.calls.length > 0).toBe(pkg !== 'express4');
    });

    it('leaves promise-like objects alone, because a query builder runs again on every then()', async () => {
        const then = jest.fn();
        const t = await startApp(pkg, ({ app }) =>
            app.use('/orders', (_req, res) => {
                res.send('ok');
                return { then } as any;
            }),
        );
        await t.get('/orders');
        expect(then).toHaveBeenCalledTimes(pkg === 'express4' ? 0 : 1); // the one time is Express itself
    });

    it('watches each copy of Express once, however many apps there are', async () => {
        const { app } = await startApp(pkg, withRoute);
        const { use } = (app as any)._router ?? (app as any).router;
        await startApp(pkg, withRoute);
        expect(((app as any)._router ?? (app as any).router).use).toBe(use);
    });

    it('returns the app from app.use, as Express does', async () => {
        await startApp(pkg, ({ app }) => {
            expect(app.use('/a', (_req, _res, next) => next()).use((_req, _res, next) => next())).toBe(app);
            expect(() => (app as any).use('/a')).toThrow();
            expect(() => (app as any).use()).toThrow();
        });
    });
});

describe('the exposition reader used by these tests', () => {
    const valid = '# HELP a_total A.\n# TYPE a_total counter\na_total{x="1"} 1\n';
    it('accepts valid text', () => {
        expect(parseExposition(valid).get('a_total')!.samples).toHaveLength(1);
    });
    it.each([
        ['no final line feed', valid.trimEnd()],
        ['duplicate series', `${valid}a_total{x="1"} 2\n`],
        ['sample without a type', 'b 1\n'],
        ['unescaped quote', '# TYPE a gauge\na{x="a"b"} 1\n'],
        ['bad escape', '# TYPE a gauge\na{x="\\d"} 1\n'],
        ['bad value', '# TYPE a gauge\na undefined\n'],
        ['non-cumulative buckets', '# TYPE h histogram\nh_bucket{le="1"} 2\nh_bucket{le="+Inf"} 1\nh_sum 1\nh_count 1\n'],
        ['missing +Inf', '# TYPE h histogram\nh_bucket{le="1"} 1\nh_sum 1\nh_count 1\n'],
    ])('rejects %s', (_why, text) => {
        expect(() => parseExposition(text)).toThrow();
    });
});
