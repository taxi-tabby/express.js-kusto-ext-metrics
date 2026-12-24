import * as http from 'http';
import type { Express, Request, Response } from 'express';
import { Gauge } from '../src';
import { EXPRESS, startApp, startedAs, StartOptions, stopApps } from './helpers/app';

const TOKEN = 'a-long-random-scrape-token';
const bearer = (token: string, scheme = 'Bearer') => ({ headers: { Authorization: `${scheme} ${token}` } });
const ok = (_req: Request, res: Response) => void res.send('ok');

afterEach(stopApps);

/** Makes every request look like it came from another machine. */
const remotePeer = (app: Express) =>
    void app.use((req, _res, next) => {
        Object.defineProperty(req.socket, 'remoteAddress', { value: '10.0.0.5', configurable: true });
        next();
    });

/** Unlike `fetch`, this sends the `Host` header it is given. */
const scrapeStatus = (port: number, headers: http.OutgoingHttpHeaders): Promise<number | undefined> =>
    new Promise((resolve, reject) => {
        const request = http.get({ host: '127.0.0.1', port, path: '/metrics', headers, agent: false }, (res) => resolve(res.resume().statusCode));
        request.on('error', reject);
    });

describe.each(EXPRESS)('metrics endpoint on %s', (_name, pkg) => {
    const start = (options: StartOptions = {}) => startApp(pkg, ({ folder }) => folder('/x', (r) => r.get('/', ok)), options);

    it.each([
        ['production', 'dist/server.js'],
        // A build whose .env is a copy of the core's template. The core itself runs as production then.
        ['development', 'dist/server.js'],
        [undefined, 'dist/server.js'],
        ['production', 'src/index.ts'],
        ['staging', 'src/index.ts'],
        ['test', 'src/index.ts'],
        [undefined, 'src/index.ts'],
    ])('answers 404 and warns when unprotected, with NODE_ENV=%s and %s', async (env, entryFile) => {
        startedAs(env, entryFile);
        const t = await start();
        const res = await t.get('/metrics');
        expect(res.status).toBe(404);
        expect(res.text).not.toContain('http_requests');
        expect(t.log.Warn).toHaveBeenCalledTimes(1);
        expect(t.log.Warn.mock.calls[0][0]).toMatch(/\/metrics.*404.*token.*allow/s);
    });

    it.each([{}, { token: '' }, { token: undefined }])('serves localhost in development without protection (%j)', async (options) => {
        const t = await start(options);
        expect((await t.get('/metrics')).status).toBe(200);
        expect(t.log.Warn).not.toHaveBeenCalled();
        expect(t.log.Info.mock.calls[0][0]).toMatch(/localhost only.*token.*allow/s);
    });

    it('refuses other machines in development, whatever they claim', async () => {
        const t = await start({ before: remotePeer });
        for (const init of [undefined, { headers: { 'X-Forwarded-For': '127.0.0.1' } }]) {
            const res = await t.get('/metrics', init);
            expect(res.status).toBe(403);
            expect(res.text).toMatch(/token.*allow/);
        }
    });

    // Behind a proxy or a tunnel on this machine everyone connects from localhost.
    it.each([
        ['Forwarded', 'for=203.0.113.7'],
        ['Via', '1.1 proxy'],
        ['X-Forwarded-For', '203.0.113.7'],
        ['X-Forwarded-Host', 'shop.example'],
        ['X-Forwarded-Proto', 'https'],
        ['X-Real-IP', '203.0.113.7'],
        ['CF-Connecting-IP', '203.0.113.7'],
        ['True-Client-IP', '203.0.113.7'],
        ['Host', 'shop.example'],
        ['Host', 'localhost.shop.example:3000'],
        ['Host', '127.0.0.1.shop.example'],
    ])('refuses in development what came through a proxy (%s: %s)', async (header, value) => {
        const t = await start();
        expect(await scrapeStatus(t.port, { [header]: value })).toBe(403);
    });

    it.each(['localhost', 'LocalHost:3000', '127.0.0.1:80', '[::1]', '[::1]:3000'])('knows the names of this machine (%s)', async (host) => {
        const t = await start();
        expect(await scrapeStatus(t.port, { Host: host })).toBe(200);
    });

    it.each(['production', 'development'])('requires the token when one is set (%s)', async (env) => {
        startedAs(env);
        const t = await start({ token: TOKEN, before: remotePeer });
        expect((await t.get('/metrics', bearer(TOKEN))).status).toBe(200);
        expect((await t.get('/metrics', bearer(TOKEN, 'bearer'))).status).toBe(200);

        const refused = [undefined, bearer(''), bearer('x'), bearer(TOKEN + 'x'), bearer(TOKEN.slice(1)), bearer(TOKEN.toUpperCase()), bearer(TOKEN, 'Basic')];
        for (const init of refused) {
            const res = await t.get('/metrics', init);
            expect(res.status).toBe(401);
            expect(res.headers.get('www-authenticate')).toBe('Bearer');
            expect(res.text).not.toContain('http_requests');
        }
        expect((await t.get(`/metrics?token=${TOKEN}`)).status).toBe(401);
        expect(t.log.Warn).not.toHaveBeenCalled();
    });

    it('accepts a token with surrounding whitespace, as read from a file', async () => {
        startedAs('production');
        const t = await start({ token: `${TOKEN}\n` });
        expect((await t.get('/metrics', bearer(TOKEN))).status).toBe(200);
    });

    it.each(['', '   ', undefined])('stays closed in production when the token option is blank (%j)', async (token) => {
        startedAs('production');
        const t = await start({ token, allow: () => true });
        expect((await t.get('/metrics', bearer(''))).status).toBe(404);
        expect((await t.get('/metrics')).status).toBe(404);
        expect(t.log.Warn.mock.calls[0][0]).toMatch(/`token`.*blank/);
    });

    it('lets `allow` decide, and only a real `true` passes', async () => {
        startedAs('production');
        const answers: [string, any][] = [
            ['true', () => true],
            ['async true', async () => true],
            ['false', () => false],
            ['truthy', () => 'yes'],
            ['nothing', () => undefined],
            ['async false', async () => false],
        ];
        const seen: Record<string, number> = {};
        for (const [name, allow] of answers) seen[name] = (await (await start({ allow })).get('/metrics')).status;
        expect(seen).toEqual({ true: 200, 'async true': 200, false: 403, truthy: 403, nothing: 403, 'async false': 403 });
    });

    it('denies access and logs when `allow` throws or rejects', async () => {
        startedAs('production');
        const boom = new Error('lookup failed');
        for (const allow of [() => { throw boom; }, () => Promise.reject(boom)]) {
            const t = await start({ allow });
            const res = await t.get('/metrics');
            expect(res.status).toBe(403);
            expect(res.text).not.toContain('lookup failed');
            expect(t.log.Error).toHaveBeenCalledWith(expect.any(String), { error: boom });
        }
    });

    it('requires both when token and allow are set, checking the token first', async () => {
        startedAs('production');
        const allow = jest.fn((req: Request) => req.query.ok === '1');
        const t = await start({ token: TOKEN, allow });
        expect((await t.get('/metrics?ok=1')).status).toBe(401);
        expect(allow).not.toHaveBeenCalled();
        expect((await t.get('/metrics', bearer(TOKEN))).status).toBe(403);
        expect((await t.get('/metrics?ok=1', bearer(TOKEN))).status).toBe(200);
    });

    it('never measures itself, not even refused scrapes', async () => {
        const t = await start({ token: TOKEN });
        await t.get('/x');
        for (let i = 0; i < 3; i++) await t.get('/metrics', bearer(TOKEN));
        await t.get('/metrics');
        await t.get('/METRICS/');
        const { text } = await t.get('/metrics', bearer(TOKEN));
        const series = text.split('\n').filter((line) => /^http_requests_(total|in_flight)\{/.test(line));
        expect(series).toEqual(['http_requests_total{method="GET",route="/x",status="200"} 1', 'http_requests_in_flight{method="GET",route="/x"} 0']);
    });

    it('sends the headers Prometheus expects, also for HEAD', async () => {
        const t = await start();
        for (const method of ['GET', 'HEAD']) {
            const res = await t.get('/metrics', { method });
            expect(res.status).toBe(200);
            expect(res.headers.get('content-type')).toBe('text/plain; version=0.0.4; charset=utf-8');
            expect(res.headers.get('cache-control')).toBe('no-store');
            expect(res.text === '').toBe(method === 'HEAD');
        }
    });

    it('can live at another path', async () => {
        const t = await start({ path: '/internal/prom' });
        expect((await t.get('/internal/prom')).status).toBe(200);
        expect((await t.get('/metrics')).status).toBe(404);
    });

    it('answers 500 without crashing when a project metric cannot be collected', async () => {
        const t = await start();
        const error = new Error('database is down');
        new Gauge({ name: 'queue_length', help: 'Queue length', registers: [t.extension.registry], collect: () => Promise.reject(error) });
        const res = await t.get('/metrics');
        expect(res.status).toBe(500);
        expect(res.text).not.toContain('database is down');
        expect(t.log.Error).toHaveBeenCalledWith(expect.any(String), { error });
        expect((await t.get('/x')).status).toBe(200);
    });

    it('warns when it hides a route folder of the project', async () => {
        const t = await startApp(pkg, ({ folder }) => {
            folder('/Metrics', (r) => r.get('/', ok));
            folder('/metrics-of-sales', (r) => r.get('/', ok));
        });
        expect(t.log.Warn).toHaveBeenCalledTimes(1);
        expect(t.log.Warn.mock.calls[0][0]).toMatch(/\/Metrics/);
        expect((await t.get('/metrics-of-sales')).text).toBe('ok');
    });
});
