import type { NextFunction, Request, Response } from 'express';
import { EXPRESS, startApp, stopApps } from './helpers/app';

const ok = (_req: Request, res: Response) => void res.send('ok');

afterEach(stopApps);

describe.each(EXPRESS)('route label on %s', (_name, pkg) => {
    const v4 = pkg === 'express4';

    it('reports a folder parameter as its pattern, whatever the URL holds', async () => {
        const t = await startApp(pkg, ({ folder }) => folder('/rooms/:id', (r) => r.get('/', ok)));
        for (const url of ['/rooms/42', '/rooms/43', '/rooms/lobby?x=1', '/rooms/%ED%95%9C']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x4']);
    });

    it('joins nested folders, slug routes and the root route', async () => {
        const t = await startApp(pkg, ({ folder }) => {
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
        const t = await startApp(pkg, ({ folder }) => folder('/rooms', (r) => r.get('/list', ok)));
        for (const url of ['/rooms/list', '/ROOMS/list', '/rOoMs/LIST', '/rooms/list/']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /rooms/list 200 x4']);
    });

    it('keeps a wildcard folder as one pattern', async () => {
        const pattern = v4 ? '/files/:path*' : '/files/*path';
        const t = await startApp(pkg, ({ folder }) => folder(pattern, (r) => r.get('/', ok)));
        // On Express 4 a mount with this pattern takes at most two segments.
        for (const url of ['/files/a', v4 ? '/files/a/b.txt' : '/files/a/b/c.txt']) await t.get(url);
        expect(await t.requests()).toEqual([`GET ${pattern} 200 x2`]);
    });

    it('keeps a failing route under its own label', async () => {
        const t = await startApp(pkg, ({ folder }) => {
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
        const t = await startApp(pkg, ({ folder }) => {
            folder('/rooms/:id', (r) => r.get('/', ok), guard);
            folder('/other', (r) => r.get('/', ok), guard);
        });
        for (const url of ['/rooms/1', '/rooms/1?deny=1', '/rooms/2?fail=1', '/rooms/2/secret/path?deny=1', '/other?fail=1']) await t.get(url);
        expect(await t.requests()).toEqual([
            'GET /other 500 x1',
            'GET /rooms/:id 200 x1',
            'GET /rooms/:id 401 x1',
            'GET /rooms/:id 500 x1',
            'GET /rooms/:id/* 401 x1',
        ]);
    });

    it('puts every unmatched request under one label', async () => {
        const t = await startApp(pkg, ({ folder }) => folder('/rooms/:id', (r) => r.get('/', ok), (_q: Request, _s: Response, next: NextFunction) => next()));
        for (let i = 0; i < 20; i++) await t.get(`/${Math.random().toString(36)}/${i}`);
        for (const url of ['/rooms/1/nope', '/rooms/2/nope/deeper', '/']) await t.get(url);
        expect(await t.requests()).toEqual(['GET unmatched 404 x23']);
    });

    it('treats the core NOTFOUND handler as unmatched, but not a wildcard route', async () => {
        const notFound = v4 ? '*' : '/{*notFound}';
        const wildcard = v4 ? '*' : '/*wildcard';
        const answer404 = (_req: Request, res: Response) => void res.status(404).send('Not found');
        const t = await startApp(pkg, ({ folder }) => {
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
        const t = await startApp(pkg, ({ folder }) => {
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

    it('reports routes and routers attached to the app itself', async () => {
        const t = await startApp(pkg, ({ app, express }) => {
            app.get('/healthz', ok);
            const sub = express();
            sub.get('/users/:id', ok);
            app.use('/admin/:tenant', sub);
            app.use('/assets', (_req, res) => void res.send('file'));
        });
        for (const url of ['/healthz', '/admin/a/users/1', '/admin/b/users/2', '/assets/x.js', '/assets/y.css']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /admin/:tenant/users/:id 200 x2', 'GET /assets/* 200 x2', 'GET /healthz 200 x1']);
    });

    it('marks the unknown part of a router nested inside a route file with *', async () => {
        const t = await startApp(pkg, ({ express, folder }) => {
            const nested = express.Router();
            nested.get('/detail', ok);
            nested.get('/fail', () => {
                throw new Error('boom');
            });
            folder('/rooms/:id', (r) => r.use('/seats/:seat', nested));
        });
        for (const url of ['/rooms/1/seats/2/detail', '/rooms/3/seats/4/detail', '/rooms/5/seats/6/fail']) await t.get(url);
        expect(await t.requests()).toEqual(['GET /rooms/:id/*/detail 200 x2', 'GET /rooms/:id/*/fail 500 x1']);
    });

    it('accepts every path form that Express accepts', async () => {
        const t = await startApp(pkg, ({ app, folder }) => {
            folder(['/a/:x', ['/b/:y']], (r) => r.get(['/one', '/two'], ok));
            folder(/^\/re-(\d+)/, (r) => r.get(/^\/n(\d+)$/, ok));
            app.use([(_req: Request, _res: Response, next: NextFunction) => next()]);
        });
        for (const url of ['/a/1/one', '/a/2/two', '/b/3/one', '/re-12/n34']) await t.get(url);
        expect(await t.requests()).toEqual([
            String.raw`GET /^\/re-(\d+)//^\/n(\d+)$/ 200 x1`,
            'GET /a/:x(/one|/two) 200 x2',
            'GET /b/:y(/one|/two) 200 x1',
        ]);
    });

    it('keeps the label of the route that responded when it also calls next()', async () => {
        const t = await startApp(pkg, ({ folder }) => {
            folder('/rooms/:id', (r) =>
                r.get('/', (_req, res, next) => {
                    res.send('ok');
                    next();
                }),
            );
            folder('/rooms/:other', () => {}, (_req: Request, _res: Response, next: NextFunction) => next());
        });
        await t.get('/rooms/1');
        expect(await t.requests()).toEqual(['GET /rooms/:id 200 x1']);
    });

    it('does not blame a folder for an error raised after leaving it', async () => {
        const t = await startApp(pkg, ({ app, folder }) => {
            folder('/rooms/:id', (r) => r.get('/', ok));
            app.use((_req, _res, next) => next(Object.assign(new Error('no such page'), { status: 404 })));
        });
        await t.get('/rooms/1/nope');
        expect(await t.requests()).toEqual(['GET unmatched 404 x1']);
    });

    it('counts a request once when the app hands it back to itself', async () => {
        const t = await startApp(pkg, ({ app, folder }) => {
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
        const t = await startApp(pkg, ({ folder }) => folder('/rooms/:id', (r) => r.get('/', ok)));
        expect((await t.get('/rooms/%zz')).status).toBe(400);
        expect(await t.requests()).toEqual(['GET unmatched 400 x1']);
    });

    it('bounds the method label', async () => {
        const t = await startApp(pkg, ({ folder }) => folder('/rooms/:id', (r) => r.all('/', ok)));
        for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'PROPFIND', 'PURGE', 'LOCK']) await t.get('/rooms/1', { method });
        expect(await t.requests()).toEqual(
            ['DELETE', 'GET', 'HEAD', 'PATCH', 'POST', 'PUT'].map((method) => `${method} /rooms/:id 200 x1`).concat('OTHER /rooms/:id 200 x3').sort(),
        );
    });

    it('leaves req.route usable for the application', async () => {
        const seen: unknown[] = [];
        const t = await startApp(pkg, ({ app, folder }) => {
            app.use((req, res, next) => {
                seen.push(req.route);
                res.on('finish', () => seen.push(req.route.path));
                next();
            });
            folder('/rooms/:id', (r) =>
                r.get('/x', (req, res) => {
                    seen.push(req.route.path, 'route' in req, req.baseUrl);
                    res.send('ok');
                }),
            );
        });
        await t.get('/rooms/1/x');
        await t.requests();
        expect(seen).toEqual([undefined, '/x', true, '/rooms/1', '/x']);
    });
});
