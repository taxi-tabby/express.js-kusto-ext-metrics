import type { Express } from 'express';
import { collectDefaultMetrics, Registry } from '@prometheus-io/client';
import { MetricsEndpoint, Protection, protectionFor } from './endpoint';
import { HttpMetrics } from './httpMetrics';
import { MetricsOptions, ResolvedOptions, resolveOptions } from './options';
import { trackMounts } from './routeTracker';
import type { KustoExtension, KustoExtensionInitContext, KustoLog } from './types';

export interface MetricsExtension extends KustoExtension {
    /** Everything registered here is served by the endpoint. Add the project's own metrics to it. */
    readonly registry: Registry;
}

const { version }: { version: string } = require('../package.json');

const instrumentedApps = new WeakSet<object>();

export function metrics(options: MetricsOptions = {}): MetricsExtension {
    const resolved = resolveOptions(options);
    const { path, prefix, buckets, defaultMetrics } = resolved;
    // Not the library's global registry: there, a second metrics() would fail on duplicate names.
    const registry = new Registry();
    const http = new HttpMetrics({ registry, prefix, buckets });
    let initialised = false;

    return {
        name: '@expressjs-kusto/metrics',
        version,
        registry,

        onInit({ app, registerMiddleware, log }: KustoExtensionInitContext): void {
            if (instrumentedApps.has(app)) {
                log.Warn('[kusto-metrics] this app is already measured; ignoring the second initialisation');
                return;
            }
            instrumentedApps.add(app);

            // Starts timers, so not before onInit: the kusto CLI loads activation files too.
            if (defaultMetrics && !initialised) collectDefaultMetrics({ register: registry, prefix });
            initialised = true;

            const protection = protectionFor(resolved);
            // Before the request timer, so that scrapes are not measured.
            app.get(path, new MetricsEndpoint(registry, resolved, protection, log).handler);
            registerMiddleware(http.middleware(log));
            trackMounts(app);
            warnAboutHiddenFolder(app, path, log);
            announce(log, resolved, protection);
        },
    };
}

/**
 * The endpoint comes before the routes, so a route folder with the same path no longer gets its GET requests.
 * This only notices folders that are mounted on the app itself: since core 0.2.11 deeper ones are inside their parent.
 */
function warnAboutHiddenFolder(app: Express, path: string, log: KustoLog): void {
    const use: (...args: any[]) => Express = app.use;
    app.use = function (this: Express, ...args: any[]): Express {
        if (typeof args[0] === 'string' && args[0].toLowerCase() === path.toLowerCase()) {
            log.Warn(`[kusto-metrics] GET ${args[0]} goes to the metrics endpoint, not to the route folder; set \`path\` to move the endpoint`);
        }
        return use.apply(this, args);
    } as Express['use'];
}

function announce(log: KustoLog, { path, tokenBlank }: ResolvedOptions, protection: Protection): void {
    if (protection === 'closed') {
        const reason = tokenBlank ? '`token` is blank; is its environment variable set?' : 'it needs a `token` or an `allow` function';
        log.Warn(`[kusto-metrics] ${path} answers 404: ${reason}`);
    } else if (protection === 'local-only') {
        log.Info(`Metrics served at ${path} to localhost only; a deployed server needs a \`token\` or an \`allow\` function`);
    } else {
        log.Info(`Metrics served at ${path}`);
    }
}
