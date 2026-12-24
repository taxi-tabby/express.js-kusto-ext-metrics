export { metrics } from './extension';
export type { MetricsExtension } from './extension';
export type { MetricsOptions } from './options';

// For the project's own metrics, so that it does not need a second copy of the client library.
export { Counter, Gauge, Histogram, Registry, Summary } from '@prometheus-io/client';

export type {
    KustoExtension,
    KustoRouterContext,
    KustoExtensionInitContext,
    KustoExtensionBuildContext,
    KustoLog,
} from './types';
