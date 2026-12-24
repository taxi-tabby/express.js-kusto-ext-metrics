import * as http from 'http';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { EXPRESS, LAYOUTS, Setup, startApp as start, StartOptions, stopApps } from './helpers/app';

const ok = (_req: Request, res: Response) => void res.send('ok');

afterEach(stopApps);

const setups = EXPRESS.flatMap(([name, pkg]) => LAYOUTS.map((layout) => [name, layout, pkg] as const));

describe.each(setups)('route label on %s with %s folders', (_name, layout, pkg) => {
    const v4 = pkg === 'express4';
    const startApp = (configure: (setup: Setup) => void, options?: StartOptions) => start(pkg, configure, { layout, ...options });

    it('reports a folder parameter as its pattern, whatever the URL holds', async () => {
        const t = await startApp(({ folder }) => folder('/rooms/:id', (r) => r.get('/', ok)));
        for (const url of ['/rooms/42', '/rooms/43', '/rooms/lobby?x=1', '/rooms/%ED%95%9C']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x4']);
    });

    it('joins nested folders, slug routes and the root route', async () => {
        const t = await startApp(({ folder }) => {
            folder('/rooms/:id/messages/:messageId', (r) => r.get('/', ok));
            folder('/rooms', (r) => {
                r.get('/:id', ok);
                r.get('/', ok);
            });
            folder('/', (r) => r.get('/', ok));
        });
        for (const url of ['/rooms/1/messages/2', '/rooms/1', '/rooms', '/']) await t.get(url);
        expect(await t.requests()).toEqual([
            'GET / 200 x1',
            'GET /rooms 200 x1',
            'GET /rooms/:id 200 x1',
            'GET /rooms/:id/messages/:messageId 200 x1',
        ]);
    });

    it('does not split a route by letter case or a trailing slash', async () => {
        const t = await startApp(({ folder }) => folder('/rooms', (r) => r.get('/list', ok)));
        for (const url of ['/rooms/list', '/ROOMS/list', '/rOoMs/LIST', '/rooms/list/']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /rooms/list 200 x4']);
    });

    it('keeps a wildcard folder as one pattern', async () => {
        const pattern = v4 ? '/files/:path*' : '/files/*path';
        const t = await startApp(({ folder }) => {
            folder(`${pattern}/info`, (r) => r.get('/', ok));
            folder(pattern, (r) => r.get('/', ok));
        });
        // On Express 4 a mount with this pattern takes at most two segments.
        for (const url of ['/files/a', v4 ? '/files/a/b.txt' : '/files/a/b/c.txt', '/files/a/b/info']) await t.get(url);
        expect(await t.requests()).toEqual([`GET ${pattern} 200 x2`, `GET ${pattern}/info 200 x1`]);
    });

    it('keeps a failing route under its own label', async () => {
        const t = await startApp(({ folder }) => {
            folder('/rooms/:id', (r) => {
                r.get('/throw', () => {
                    throw new Error('boom');
                });
                r.get('/later', async (_req, _res, next) => {
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    next(Object.assign(new Error('conflict'), { status: 409 }));
                });
                if (!v4) r.get('/reject', () => Promise.reject(new Error('boom')));
            });
            folder('/', (r) => r.get('/throw', ok));
        });
        for (const url of ['/rooms/1/throw', '/rooms/2/throw', '/rooms/1/later', ...(v4 ? [] : ['/rooms/1/reject'])]) await t.get(url);
        expect(await t.requests()).toEqual([
            'GET /rooms/:id/later 409 x1',
            ...(v4 ? [] : ['GET /rooms/:id/reject 500 x1']),
            'GET /rooms/:id/throw 500 x2',
        ]);
    });

    it('keeps folder middleware that answers or fails before the route under the folder', async () => {
        const guard = (req: Request, res: Response, next: NextFunction) => {
            if (req.query.deny) return void res.status(401).end();
            next(req.query.fail ? new Error('guard is down') : undefined);
        };
        const t = await startApp(({ folder }) => {
            folder('/rooms/:id', (r) => r.get('/', ok), guard);
            folder('/other', (r) => r.get('/', ok), guard);
            if (!v4) folder('/async', (r) => r.get('/', ok), () => Promise.reject());
        });
        const urls = ['/rooms/1', '/rooms/1?deny=1', '/rooms/2?fail=1', '/rooms/2/secret/path?deny=1', '/other?fail=1', ...(v4 ? [] : ['/async'])];
        for (const url of urls) await t.get(url);
        expect(await t.requests()).toEqual([
            ...(v4 ? [] : ['GET /async 500 x1']),
            'GET /other 500 x1',
            'GET /rooms/:id 200 x1',
            'GET /rooms/:id 401 x1',
            'GET /rooms/:id 500 x1',
            'GET /rooms/:id/* 401 x1',
        ]);
    });

    it('puts every unmatched request under one label', async () => {
        const t = await startApp(({ folder }) => folder('/rooms/:id', (r) => r.get('/', ok), (_q: Request, _s: Response, next: NextFunction) => next()));
        for (let i = 0; i < 20; i++) await t.get(`/${Math.random().toString(36)}/${i}`);
        for (const url of ['/rooms/1/nope', '/rooms/2/nope/deeper', '/']) await t.get(url);
        expect(await t.requests()).toEqual(['GET unmatched 404 x23']);
    });

    it('treats the core NOTFOUND handler as unmatched, but not a wildcard route', async () => {
        const notFound = v4 ? '*' : '/{*notFound}';
        const wildcard = v4 ? '*' : '/*wildcard';
        const answer404 = (_req: Request, res: Response) => void res.status(404).send('Not found');
        const t = await startApp(({ folder }) => {
            folder('/rooms/:id', (r) => {
                r.get('/', ok);
                r.all(notFound, answer404);
            });
            folder('/docs', (r) => r.get(wildcard, ok));
            folder('/', (r) => r.all(notFound, answer404));
        });
        for (const url of ['/rooms/1', '/rooms/1/nope', '/nope', '/docs/a/b']) await t.get(url);
        expect(await t.requests()).toEqual([
            `GET ${v4 ? '/docs/*' : '/docs/*wildcard'} 200 x1`,
            'GET /rooms/:id 200 x1',
            'GET unmatched 404 x2',
        ]);
    });

    it('credits the folder that answered when several match the URL', async () => {
        const t = await startApp(({ folder }) => {
            folder('/rooms/:roomIdentifier', (r) => r.post('/', ok));
            folder('/rooms/special', (r) => {
                r.get('/', (_req, _res, next) => next());
                r.get('/own', ok);
            });
            folder('/rooms/:id', (r) => r.get('/', ok));
        });
        for (const url of ['/rooms/special', '/rooms/special/own', '/rooms/7']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x2', 'GET /rooms/special/own 200 x1']);
    });

    it('credits the folder that takes over from a route that passed the request on', async () => {
        const pass = (_req: Request, _res: Response, next: NextFunction) => next();
        const deny = (_req: Request, res: Response) => void res.status(403).end();
        const t = await startApp(({ folder }) => {
            folder('/rooms/:id', (r) => r.get('/', pass));
            folder('/:any/vip', (r) => r.get('/', ok), deny);
        });
        await t.get('/rooms/vip');
        expect(await t.requests()).toEqual(['GET /:any/vip 403 x1']);
    });

    it('reports routes and routers attached to the app itself', async () => {
        const t = await startApp(({ app, express }) => {
            app.get('/healthz', ok);
            const sub = express();
            sub.get('/users/:id', ok);
            app.use('/admin/:tenant', sub);
            app.use('/assets', (_req, res) => void res.send('file'));
        });
        for (const url of ['/healthz', '/admin/a/users/1', '/admin/b/users/2', '/assets/x.js', '/assets/y.css']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /admin/:tenant/users/:id 200 x2', 'GET /assets/* 200 x2', 'GET /healthz 200 x1']);
    });

    it('follows routers inside a route file', async () => {
        const t = await startApp(({ express, folder }) => {
            const seats = express.Router();
            seats.get('/detail', ok);
            seats.get('/fail', () => {
                throw new Error('boom');
            });
            const rows = express.Router().use('/seats/:seat', seats);
            folder('/rooms/:id', (r) => r.use(express.Router().use('/rows/:row', rows)));
        });
        for (const url of ['/rooms/1/rows/2/seats/3/detail', '/rooms/4/rows/5/seats/6/detail', '/rooms/7/rows/8/seats/9/fail']) await t.get(url);
        expect(await t.requests()).toEqual([
            'GET /rooms/:id/rows/:row/seats/:seat/detail 200 x2',
            'GET /rooms/:id/rows/:row/seats/:seat/fail 500 x1',
        ]);
    });

    it('keeps following a request that an app inside a route file passes on', async () => {
        const t = await startApp(({ express, folder }) =>
            folder('/rooms/:id', (r) => {
                r.use(express().get('/panel', ok));
                r.get('/detail', ok);
            }),
        );
        for (const url of ['/rooms/1/panel', '/rooms/1/detail']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /rooms/:id/detail 200 x1', 'GET /rooms/:id/panel 200 x1']);
    });

    it('labels what the root folder has mounted at a path', async () => {
        const t = await startApp(({ folder }) =>
            folder('/', (r) => {
                r.use('/assets', (req, res, next) => (req.url.startsWith('/missing') ? next() : void res.send('file')));
                r.use('/api', (_req, res) => void res.status(502).send('upstream is down'));
                r.all(v4 ? '*' : '/{*notFound}', (_req, res) => void res.status(404).send('Not found'));
            }),
        );
        for (const url of ['/assets/a.css', '/assets/missing.css', '/api/x', '/api']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /api 502 x1', 'GET /api/* 502 x1', 'GET /assets/* 200 x1', 'GET unmatched 404 x1']);
    });

    it('marks the mounts of a router it has not watched with *', async () => {
        // From another copy of Express, or put together before the extension was loaded.
        let Router: any;
        jest.isolateModules(() => ({ Router } = require(pkg)));
        const unwatched = Router().use('/seats/:seat', Router().get('/detail', ok));
        const t = await startApp(({ folder }) => folder('/rooms/:id', (r) => r.use(unwatched)));
        for (const url of ['/rooms/1/seats/2/detail', '/rooms/3/seats/4/detail']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /rooms/:id/*/detail 200 x2']);
    });

    const failing: Record<string, RequestHandler> = {
        throws: () => {
            throw new Error('boom');
        },
        'calls next(error)': (_req, _res, next) => next(new Error('boom')),
        ...(!v4 && { rejects: () => Promise.reject(new Error('boom')) }),
    };
    it.each(Object.entries(failing))('forgets the mounts of a failure that an error handler recovers from (%s)', async (_how, fail) => {
        const recover = (_err: unknown, _req: Request, _res: Response, next: NextFunction) => next();
        const t = await startApp(({ app, express }) => {
            const rooms = express.Router();
            rooms.use('/:any/folder', fail);
            rooms.use('/:any/route', fail);
            rooms.use(express.Router().use('/:any/router', fail));
            rooms.use(recover);
            rooms.get('/:id/route', ok);
            rooms.use('/:id', express.Router().get(['/folder', '/router'], ok));
            app.use('/rooms', rooms);
            // The next mount has the same `req.baseUrl` as the one that failed.
            app.use(express.Router().use('/seat:letter', fail));
            app.use(recover);
            app.use('/seats', ok);
            app.use('/halls', express.Router().use('/:any', fail).use(recover));
        });
        for (const url of ['/rooms/1/folder', '/rooms/2/route', '/rooms/3/router', '/seats', '/halls/1']) await t.get(url);
        expect(await t.requests()).toEqual([
            'GET /rooms/:id(/folder|/router) 200 x2',
            'GET /rooms/:id/route 200 x1',
            'GET /seats 200 x1',
            'GET unmatched 404 x1',
        ]);
    });

    it('follows a request that res.sendFile() passes on', async () => {
        // When it fails it calls `req.next`, not the `next` that the handler got.
        const t = await startApp(({ app }) => {
            app.use('/files', (_req, res) => res.sendFile(__dirname)); // a folder, so Express looks further
            app.get('/files/:name', ok);
            app.use('/pages', (_req, res) => res.sendFile(`${__dirname}/missing.html`));
            app.use((_err: unknown, _req: Request, _res: Response, next: NextFunction) => next());
            app.get('/pages/:name', ok);
        });
        for (const url of ['/files/a', '/pages/a']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /files/:name 200 x1', 'GET /pages/:name 200 x1']);
    });

    it('bounds the label of a router that contains itself', async () => {
        const t = await startApp(({ app, express }) => {
            const tree = express.Router();
            tree.get('/', ok);
            tree.use('/child/:n', tree);
            app.use('/tree', tree);
        });
        for (const url of ['/tree', '/tree/child/1', '/tree/child/1/child/2/child/3']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /tree 200 x1', 'GET /tree/child/:n 200 x2']);
    });

    it('accepts every path form that Express accepts', async () => {
        const t = await startApp(({ app, folder }) => {
            folder(['/a/:x', ['/b/:y']], (r) => r.get(['/one', '/two'], ok));
            folder(/^\/re-(\d+)/, (r) => r.get(/^\/n(\d+)$/, ok));
            app.use([(_req: Request, _res: Response, next: NextFunction) => next()]);
        });
        for (const url of ['/a/1/one', '/a/2/two', '/b/3/one', '/re-12/n34']) await t.get(url);
        expect(await t.requests()).toEqual([
            'GET (/a/:x|/b/:y)(/one|/two) 200 x3',
            String.raw`GET /^\/re-(\d+)//^\/n(\d+)$/ 200 x1`,
        ]);
    });

    it('accepts handlers in arrays, as a router does', async () => {
        const pass = (_req: Request, _res: Response, next: NextFunction) => next();
        const t = await startApp(({ app, express }) => {
            // app.use() flattens its arrays first, a router gets them as they are.
            app.use(express.Router().use('/a/:id', [pass, [pass, ok]]).use([pass], [ok]));
        });
        for (const url of ['/a/1', '/b']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /a/:id 200 x1', 'GET unmatched 200 x1']);
    });

    it('reads a request line that holds the full URL', async () => {
        const guard = (req: Request, res: Response, next: NextFunction) => (req.path === '/open' ? next() : void res.status(401).end());
        const t = await startApp(({ folder }) => folder('/rooms/:id', (r) => r.get('/open', ok), guard));
        for (const rest of ['', '/', '?x=/1', '/seats', '/open']) {
            const path = `http://example.com/rooms/1${rest}`; // what a client sends that takes the server for a proxy
            await new Promise((resolve) => http.get({ port: t.port, path }, (res) => res.resume().on('end', resolve)));
        }
        expect(await t.requests()).toEqual(['GET /rooms/:id 401 x3', 'GET /rooms/:id/* 401 x1', 'GET /rooms/:id/open 200 x1']);
    });

    it('ignores what the application itself puts on req.route', async () => {
        const t = await startApp(({ app }) =>
            app.use('/own', (req, res) => {
                req.route = { path: req.path };
                res.send(req.route.path);
            }),
        );
        expect((await t.get('/own/secret')).text).toBe('/secret');
        expect(await t.requests()).toEqual(['GET /own/* 200 x1']);
    });

    it('keeps the label of what responded when it also calls next()', async () => {
        const respondAndGoOn = (_req: Request, res: Response, next: NextFunction) => {
            res.send('ok');
            next();
        };
        const t = await startApp(({ app, folder }) => {
            folder('/rooms/:id', (r) => r.get('/', respondAndGoOn));
            app.get('/health/:id', respondAndGoOn);
            app.get('/health/:other', () => {});
            app.use('/files/:id', respondAndGoOn);
            app.use('/files/:other', () => {});
            app.use('/assets', respondAndGoOn);
        });
        for (const url of ['/rooms/1', '/health/1', '/files/1', '/assets/x.js']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /assets/* 200 x1', 'GET /files/:id 200 x1', 'GET /health/:id 200 x1', 'GET /rooms/:id 200 x1']);
    });

    it("takes next('route') and next('router') for leaving, not for failing", async () => {
        const t = await startApp(({ app, express }) => {
            app.use(express.Router().use('/skip/:how', (req: Request, _res: Response, next: NextFunction) => next(req.params.how)));
            app.use(ok);
        });
        for (const how of ['route', 'router']) await t.get(`/skip/${how}`);
        expect(await t.requests()).toEqual(['GET unmatched 200 x2']);
    });

    it('does not blame a folder for an error raised after leaving it', async () => {
        const t = await startApp(({ app, folder }) => {
            folder('/rooms/:id', (r) => r.get('/', ok));
            app.use((_req, _res, next) => next(Object.assign(new Error('no such page'), { status: 404 })));
        });
        await t.get('/rooms/1/nope');
        expect(await t.requests()).toEqual(['GET unmatched 404 x1']);
    });

    it('counts a request once when the app hands it back to itself', async () => {
        const t = await startApp(({ app, folder }) => {
            folder('/old/:id', (r) =>
                r.get('/', (req, res, next) => {
                    req.url = '/rooms/1';
                    (app as any).handle(req, res, next);
                }),
            );
            folder('/rooms/:id', (r) => r.get('/', ok));
        });
        await t.get('/old/1');
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x1']);
    });

    it('survives a malformed URL', async () => {
        const t = await startApp(({ folder }) => folder('/rooms/:id', (r) => r.get('/', ok)));
        expect((await t.get('/rooms/%zz')).status).toBe(400);
        // Nested, the request is already inside `rooms` when Express decodes the next part.
        expect(await t.requests()).toEqual([layout === 'flat' ? 'GET unmatched 400 x1' : 'GET /rooms/* 400 x1']);
    });

    it('bounds the method label', async () => {
        const t = await startApp(({ folder }) => folder('/rooms/:id', (r) => r.all('/', ok)));
        for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND', 'PURGE', 'LOCK']) await t.get('/rooms/1', { method });
        expect(await t.requests()).toEqual(
            ['DELETE', 'GET', 'HEAD', 'PATCH', 'POST', 'PUT'].map((method) => `${method} /rooms/:id 200 x1`).concat('OTHER /rooms/:id 200 x3').sort(),
        );
    });

    it('leaves req.route as the application knows it', async () => {
        const seen: unknown[] = [];
        const look = (req: Request) => seen.push([req.route?.path, { ...req }.route?.path]);
        const t = await startApp(
            ({ app, folder }) => {
                app.use((req, res, next) => {
                    look(req);
                    res.on('finish', () => look(req));
                    next();
                });
                folder('/rooms/:id', (r) =>
                    r.get('/x', (req, res) => {
                        look(req);
                        res.send('ok');
                    }),
                );
            },
            { before: (app) => app.get('/rooms/:any/x', (_req, _res, next) => next()) },
        );
        await t.get('/rooms/1/x');
        await t.requests();
        expect(seen).toEqual([['/rooms/:any/x', '/rooms/:any/x'], ['/x', '/x'], ['/x', '/x']]);
    });
});
