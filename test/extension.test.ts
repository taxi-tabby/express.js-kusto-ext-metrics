import type { Request, Response } from 'express';
import { Counter, Histogram, metrics } from '../src';
import { EXPRESS, silentLog, startApp, stopApps } from './helpers/app';
import { parseExposition } from './helpers/exposition';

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
