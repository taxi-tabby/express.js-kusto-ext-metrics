import * as http from 'http';
import * as net from 'net';
import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import type { Request, Response } from 'express';
import { EXPRESS, startApp, stopApps, TestApp, until } from './helpers/app';

afterEach(stopApps);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A full garbage collection, without starting Node with a flag. */
function collectGarbage(): void {
    setFlagsFromString('--expose-gc');
    runInNewContext('gc')();
}

/** A handler that waits until the test releases it. */
function gate() {
    const waiting: Response[] = [];
    return {
        waiting,
        handler: (_req: Request, res: Response) => void waiting.push(res),
        release: () => waiting.splice(0).forEach((res) => res.send('done')),
    };
}

async function histogram(t: TestApp, route: string) {
    const samples = (await t.scrape()).get('http_request_duration_seconds')!.samples.filter((s) => s.labels.route === route);
    return {
        count: samples.find((s) => s.name.endsWith('_count'))!.value,
        sum: samples.find((s) => s.name.endsWith('_sum'))!.value,
        bounds: samples.filter((s) => s.name.endsWith('_bucket')).map((s) => s.labels.le),
    };
}

describe.each(EXPRESS)('request lifecycle on %s', (_name, pkg) => {
    it('counts a response once in the counter and once in the histogram', async () => {
        const t = await startApp(pkg, ({ folder }) => folder('/rooms/:id', (r) => r.get('/', (_req, res) => void res.json({ ok: true }))));
        for (let i = 0; i < 5; i++) await t.get(`/rooms/${i}`);
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x5']);
        expect((await histogram(t, '/rooms/:id')).count).toBe(5);
    });

    it('measures a streamed response from the arrival of the request to its end', async () => {
        const secondsSince = (start: number) => (performance.now() - start) / 1000;
        let handling!: number;
        const t = await startApp(
            pkg,
            ({ folder }) =>
                folder('/stream', (r) =>
                    r.get('/', async (_req, res) => {
                        const start = performance.now();
                        await sleep(60);
                        res.write('a');
                        await sleep(60);
                        handling = secondsSince(start);
                        res.end('b');
                    }),
                ),
            { buckets: [0.1, 5] },
        );
        const start = performance.now();
        expect((await t.get('/stream')).text).toBe('ab');
        expect(await t.requests()).toEqual(['GET /stream 200 x1']);
        const elapsed = secondsSince(start);
        const { count, sum, bounds } = await histogram(t, '/stream');
        expect(count).toBe(1);
        // Compared with what really passed, because a busy computer can add any delay.
        expect(sum).toBeGreaterThanOrEqual(handling);
        expect(sum).toBeLessThanOrEqual(elapsed);
        expect(bounds).toEqual(['0.1', '5', '+Inf']);
    });

    it('records 499 when the client leaves before a status was sent', async () => {
        const g = gate();
        const t = await startApp(pkg, ({ folder }) => folder('/slow/:id', (r) => r.get('/', g.handler)));
        const req = http.get({ port: t.port, path: '/slow/1' }).on('error', () => {});
        await until(() => g.waiting.length === 1);
        req.destroy();
        expect(await t.requests()).toEqual(['GET /slow/:id 499 x1']);
        g.release(); // answering after the fact must not count again
        expect(await t.requests()).toEqual(['GET /slow/:id 499 x1']);
    });

    it('records the status that was sent when a stream is cut off', async () => {
        const t = await startApp(pkg, ({ folder }) => folder('/events', (r) => r.get('/', (_req, res) => void res.write('data: 1\n\n'))));
        const req = http.get({ port: t.port, path: '/events' }, (res) => res.once('data', () => req.destroy())).on('error', () => {});
        await until(async () => (await t.requests()).length > 0);
        expect(await t.requests()).toEqual(['GET /events 200 x1']);
    });

    it('records the status that went out, not one that was set before or after', async () => {
        const t = await startApp(pkg, ({ folder }) =>
            folder('/set', (r) => {
                r.get('/after-send', (_req, res) => {
                    res.send('ok');
                    res.statusCode = 500;
                });
                r.get('/after-head', (_req, res) => {
                    res.writeHead(404);
                    res.statusCode = 200;
                    res.end();
                });
                r.get('/impossible', (_req, res) => {
                    res.statusCode = 9999;
                    res.end();
                });
            }),
        );
        const statuses = [];
        for (const url of ['/set/after-send', '/set/after-head', '/set/impossible']) statuses.push((await t.get(url)).status);
        expect(statuses).toEqual([200, 404, 500]);
        expect(await t.requests()).toEqual(['GET /set/after-head 404 x1', 'GET /set/after-send 200 x1', 'GET /set/impossible 500 x1']);
    });

    it('shows in-flight requests by route and returns to zero', async () => {
        const g = gate();
        const t = await startApp(pkg, ({ folder }) => folder('/slow/:id', (r) => r.get('/', g.handler)));
        const pending = [t.get('/slow/1'), t.get('/slow/2')];
        await until(() => g.waiting.length === 2);
        expect(await t.inFlight()).toEqual(['GET /slow/:id 2']);
        g.release();
        await Promise.all(pending);
        await until(async () => (await t.inFlight())[0] === 'GET /slow/:id 0');
        expect(await t.inFlight()).toEqual(['GET /slow/:id 0']);
    });

    it('shows a request that has not reached a route yet as unmatched', async () => {
        let proceed!: () => void;
        const t = await startApp(pkg, ({ app, folder }) => {
            app.use((_req, _res, next) => void (proceed = next));
            folder('/rooms/:id', (r) => r.get('/', (_req, res) => void res.send('ok')));
        });
        const pending = t.get('/rooms/1');
        await until(() => proceed !== undefined);
        expect(await t.inFlight()).toEqual(['GET unmatched 1']);
        proceed();
        await pending;
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x1']);
    });

    it('does not lose pipelined requests when the connection dies', async () => {
        const g = gate();
        const t = await startApp(pkg, ({ app, express, folder }) => {
            app.use(express.json());
            folder('/slow/:id', (r) => r.all('/', g.handler));
        });
        const body = '{"a":1}';
        const socket = net.connect(t.port, '127.0.0.1');
        socket.write(
            ['/slow/1', '/slow/2'].map((path) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`).join('') +
                `POST /slow/3 HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
        );
        await until(() => g.waiting.length === 3);
        expect(await t.inFlight()).toEqual(['GET /slow/:id 2', 'POST /slow/:id 1']);
        socket.destroy();
        expect(await t.requests()).toEqual(['GET /slow/:id 499 x2', 'POST /slow/:id 499 x1']);
    });

    it('settles a request whose client left before the extension saw it', async () => {
        let arrived = 0;
        const t = await startApp(pkg, ({ folder }) => folder('/slow', (r) => r.get('/', (_req, res) => void res.send('late'))), {
            before: (app) =>
                app.use((req, _res, next) => {
                    if (req.path !== '/slow') return next();
                    arrived++;
                    req.socket.once('close', () => setTimeout(next, 10));
                }),
        });
        const req = http.get({ port: t.port, path: '/slow' }).on('error', () => {});
        await until(() => arrived === 1);
        req.destroy();
        await until(async () => (await t.requests()).length > 0);
        expect(await t.requests()).toEqual(['GET unmatched 499 x1']);
    });

    it('settles a request that was answered before the extension saw it', async () => {
        let passedOn = 0;
        const t = await startApp(pkg, () => {}, {
            before: (app) =>
                app.use((req, res, next) => {
                    if (req.path !== '/early') return next();
                    res.on('close', () => setTimeout(() => (passedOn++, next()), 10));
                    res.send('early');
                }),
        });
        const agent = new http.Agent({ keepAlive: true });
        await new Promise((resolve) => http.get({ port: t.port, path: '/early', agent }, (res) => res.resume().on('end', resolve)));
        await until(() => passedOn === 1);
        expect(await t.requests()).toEqual(['GET unmatched 200 x1']);
        agent.destroy();
    });

    it.each(['finish', 'close'])('settles on `%s` alone, as with adapters that call the app without a server', async (event) => {
        const t = await startApp(pkg, ({ folder }) => folder('/rooms/:id', (r) => r.get('/', (_req, res) => void res.writeHead(200))));
        const req = Object.assign(new http.IncomingMessage(new net.Socket()), { method: 'GET', url: '/rooms/1' });
        const res = new http.ServerResponse(req);
        t.app(req as any, res as any);
        await until(() => res.headersSent);
        res.emit(event);
        res.emit(event);
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x1']);
    });

    it('records the outcome of a WebSocket handshake that is reported on the response', async () => {
        // The library that takes the connection answers it past `res`, so no header is ever sent there.
        const t = await startApp(pkg, ({ folder }) =>
            folder('/rooms/:id', (r) =>
                r.get('/', (req, res) => {
                    res.statusCode = Number(req.query.status);
                    res.emit('finish');
                    res.emit('close');
                    req.socket.destroy();
                }),
            ),
        );
        for (const status of [101, 503]) await t.get(`/rooms/1?status=${status}`).catch(() => {});
        expect(await t.requests()).toEqual(['GET /rooms/:id 101 x1', 'GET /rooms/:id 503 x1']);
    });

    it('keeps nothing of a finished request while its connection stays open', async () => {
        const responses: { deref(): Response | undefined }[] = [];
        const t = await startApp(pkg, ({ folder }) => folder('/rooms/:id', (r) => r.get('/', (_req, res) => void res.send('ok'))), {
            before: (app) =>
                app.use((_req, res, next) => {
                    responses.push(new (globalThis as any).WeakRef(res));
                    next();
                }),
        });
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        for (let i = 0; i < 3; i++) {
            await new Promise((resolve) => http.get({ port: t.port, path: `/rooms/${i}`, agent }, (res) => res.resume().on('end', resolve)));
        }
        collectGarbage();
        expect(responses[0].deref()).toBeUndefined();
        agent.destroy();
    });

    it('adds one listener per connection, not per request', async () => {
        const listeners: number[] = [];
        const t = await startApp(pkg, ({ app }) => app.get('/x', (req, res) => {
            listeners.push(req.socket.listenerCount('close'));
            res.send('ok');
        }));
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        for (let i = 0; i < 20; i++) {
            await new Promise((resolve) => http.get({ port: t.port, path: '/x', agent }, (res) => res.resume().on('end', resolve)));
        }
        agent.destroy();
        expect(new Set(listeners.slice(1)).size).toBe(1);
        expect(await t.requests()).toEqual(['GET /x 200 x20']);
    });

    it('answers normally when recording fails, and says so once', async () => {
        const t = await startApp(pkg, ({ folder }) => folder('/rooms/:id', (r) => r.get('/', (_req, res) => void res.send('ok'))));
        const counter: any = t.extension.registry.getSingleMetric('http_requests_total');
        counter.inc = () => {
            throw new Error('recording failed');
        };
        for (let i = 0; i < 3; i++) expect(await t.get('/rooms/1')).toMatchObject({ status: 200, text: 'ok' });
        await until(async () => (await t.inFlight())[0] === 'GET /rooms/:id 0');
        expect(t.log.Warn).toHaveBeenCalledTimes(1);
        expect(await t.inFlight()).toEqual(['GET /rooms/:id 0']);
    });

    it('answers normally when a request cannot be tracked, even if logging fails too', async () => {
        const t = await startApp(pkg, ({ app }) => app.get('/x', (_req, res) => void res.send('ok')), {
            before: (app) =>
                app.use((req, res, next) => {
                    if (req.path === '/x') {
                        res.once = () => {
                            throw new Error('no listeners today');
                        };
                    }
                    next();
                }),
        });
        t.log.Warn.mockImplementation(() => {
            throw new Error('logger is down');
        });
        expect(await t.get('/x')).toMatchObject({ status: 200, text: 'ok' });
        expect(t.log.Warn).toHaveBeenCalledTimes(1);
    });
});
