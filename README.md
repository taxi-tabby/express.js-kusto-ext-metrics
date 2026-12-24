# @expressjs-kusto/metrics

Prometheus metrics for the [Express.js-Kusto](https://github.com/taxi-tabby/express.js-kusto) framework.
One activation file adds a protected `/metrics` endpoint with request counts, latency and errors for every route.

> **Not published to npm yet.**

```
http_requests_total{method="GET",route="/rooms/:id",status="200"} 1042
http_requests_total{method="GET",route="/rooms/:id",status="500"} 3
http_request_duration_seconds_bucket{le="0.05",method="GET",route="/rooms/:id",status="200"} 1029
http_requests_in_flight{method="GET",route="/rooms/:id"} 2
```

`/rooms/41` and `/rooms/42` both count as `/rooms/:id`. Values from real URLs never become labels, so visitors
cannot grow the number of time series.

## Requirements

- Node.js 22, 24, or 26 and later. This is what the Prometheus client library supports; the framework itself also
  runs on Node.js 20.
- An Express.js-Kusto project with the `src/app/extensions/` folder, on Express 4 or 5.

## Setup

```bash
npm install @expressjs-kusto/metrics
```

Until it is on npm, build the package yourself: in a clone of this repository run `npm install`, `npm run build` and
`npm pack`, then `npm install <path to the .tgz>` in your project.

Create `src/app/extensions/metrics.ts`:

```ts
import { metrics } from '@expressjs-kusto/metrics';

export default metrics({ token: process.env.METRICS_TOKEN });
```

Put a long random token into the environment of the server, for example from `openssl rand -hex 32`:

```bash
METRICS_TOKEN=...
```

Try it:

```bash
curl -H "Authorization: Bearer $METRICS_TOKEN" http://localhost:3000/metrics
```

## Who can read the metrics

They reveal your routes, traffic and process details, so the endpoint is closed until you protect it.

| | In development | On any other server |
|---|---|---|
| `token`, `allow` or both are set | all of them must pass | all of them must pass |
| neither is set | localhost only | `404`, with a warning at boot |
| `token` is passed but blank | localhost only, or what `allow` decides | `404`, with a warning at boot, even if `allow` is set |

"In development" means that the server runs from its TypeScript sources with `NODE_ENV=development`. That is `npm run dev`,
but also `npm start` if your `.env` says so, as the framework's template does. A build never counts as development.

> **Set a token before you put a development server behind a proxy.** Through a proxy on the same machine, everyone looks
> like localhost. Requests that carry a forwarding header or ask for another host name are refused, but a bare
> `proxy_pass` of nginx sends neither.

- **`token`** is accepted only as `Authorization: Bearer <token>`, never in the URL, where it would end up in logs.
  It is compared in constant time. A wrong token gets `401`.
- **`allow`** receives the Express request and must return `true`, or a promise of it. Anything else gets `403`. If
  it throws, access is denied and the error is logged.
- The endpoint runs before the project's own middleware, so an app-wide login neither protects nor blocks it.

To allow by address, look at the connection:

```ts
const prometheus = ['10.0.0.5', '::ffff:10.0.0.5']; // the second form is what a server that also listens on IPv6 sees

export default metrics({ allow: (req) => prometheus.includes(req.socket.remoteAddress ?? '') });
```

Do not use `req.ip` for this unless a proxy always sits in front of the server. With `TRUST_PROXY` on, a client that
connects directly can choose it by sending `X-Forwarded-For`.

## Metrics

| Name | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status` |
| `http_request_duration_seconds` | histogram | `method`, `route`, `status` |
| `http_requests_in_flight` | gauge | `method`, `route` |
| `process_*`, `nodejs_*` | | CPU, memory, event loop and garbage collection |

**`route`**

| What happened | Label |
|---|---|
| A route answered or failed | its pattern: `/rooms/:id`, `/files/*path` |
| Something else that belongs to a path did: `middleware.ts` or `STATIC()` of a folder, a proxy | that path: `/rooms/:id`, or `/rooms/:id/*` for a deeper URL |
| Something without a path did: app-wide middleware, `STATIC()` of the root folder | `unmatched` |
| Nothing matched, or `NOTFOUND()` answered | `unmatched` |

If a route passes a request on with `next()`, the request keeps that route's label until another route, or something else
that belongs to a path, takes it.

**`method`** is `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` or `OPTIONS`, and `OTHER` for anything else.

**`status`** is the code that was sent. `499` means that the connection closed before there was one. A stream that is cut
off later keeps the code it started with.

Every response is counted once, when it ends. If recording fails, the response is not affected and the first failure is
logged. Requests to the endpoint itself are not counted.

## Your own metrics

Register them in the extension's `registry`:

```ts
// src/app/extensions/metrics.ts
import { Counter, metrics } from '@expressjs-kusto/metrics';

const extension = metrics({ token: process.env.METRICS_TOKEN });

export const ordersPlaced = new Counter({
    name: 'orders_placed_total',
    help: 'Orders placed.',
    labelNames: ['kind'],
    registers: [extension.registry], // without this line the metric is not served
});

export default extension;
```

```ts
// src/app/routes/orders/route.ts
import { ordersPlaced } from '@app/extensions/metrics';

ordersPlaced.inc({ kind: 'gift' });
```

`Counter`, `Gauge`, `Histogram`, `Summary` and `Registry` come from
[`@prometheus-io/client`](https://github.com/prometheus/client_js), the successor of `prom-client`. Import them from this
package so that both use the same version. Do not use ids, names or other user input as label values: every new value
is a new time series.

## Options

| Option | Default | |
|---|---|---|
| `path` | `/metrics` | Path of the endpoint. A route folder with the same path no longer gets its `GET` requests. |
| `token` | | See [Who can read the metrics](#who-can-read-the-metrics). |
| `allow` | | `(req) => boolean \| Promise<boolean>` |
| `buckets` | `0.005` to `10` in 11 steps | Upper bounds of the duration histogram, in seconds, ascending. |
| `defaultMetrics` | `true` | Include `process_*` and `nodejs_*`. |
| `prefix` | | Put in front of every name above, for example `shop_`. Your own metrics keep the names you give them. |

An invalid option stops the boot with a message that says what is wrong.

## Prometheus

```yaml
scrape_configs:
  - job_name: my-app
    metrics_path: /metrics
    scheme: https # http if Prometheus reaches the server directly
    authorization:
      credentials_file: /etc/prometheus/my-app-token
    static_configs:
      - targets: ['app.example.com']
```

Queries to start with:

```promql
# Requests per second, by route
sum by (route) (rate(http_requests_total[5m]))

# Share of requests that failed, by route
sum by (route) (rate(http_requests_total{status=~"5.."}[5m]))
  / sum by (route) (rate(http_requests_total[5m]))

# 95th percentile of the latency, by route
histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket[5m])))
```

## Difference from `kusto monitor`

The framework has its own `/__kusto/metrics`, which feeds the `kusto monitor` terminal dashboard. Both can run at the same
time; while the dashboard is open, its polling shows up here as a route of its own.

| | `/__kusto/metrics` | This extension |
|---|---|---|
| For | watching a development server | monitoring production |
| Available | in development, from localhost | wherever you allow it |
| Format | JSON snapshot of recent requests | Prometheus text, collected over time |

## Limits

- **Time starts at this extension.** What runs before it is not included, and files from `public/` are not counted because
  the framework serves them first.
- **Extensions load in file name order.** Requests that an earlier extension answers are not counted. If that matters, name
  this file so that it comes first, for example `00-metrics.ts`.
- **Patterns come from watching `use()`** on Express's routers. A mount that could not be watched, for example inside a
  router from another copy of Express, appears as `*`. In a router's `stack`, handlers with a path are proxies of your
  functions.
- **One process, one set of numbers.** With Node.js cluster or PM2 cluster mode every worker counts for itself, and a
  scrape reaches only one of them. Give each process its own port and scrape them all. The same goes for several servers
  behind a load balancer.
- **Streams count when they end.** Long downloads and server-sent events are in flight until then and land in the highest
  buckets, so leave those routes out of latency queries.
- **Of a WebSocket, only the opening request is measured**, and only if it passes through Express. Connections of
  [`@expressjs-kusto/socket`](https://github.com/taxi-tabby/express.js-kusto-ext-socket) count as `101` when they open.
  With `express-ws` nobody answers that request: it is in flight until the connection closes and then counts as `499`,
  under a route of its own that ends in `/.websocket`. Libraries that attach to the server itself, such as Socket.IO, are
  not seen.
- **Series add up.** Each combination of method, route and status takes one series for the counter and 14 for the
  histogram. Pass fewer `buckets` if you have many routes.

## License

MIT
