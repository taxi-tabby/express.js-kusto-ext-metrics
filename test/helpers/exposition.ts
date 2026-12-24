/**
 * Strict reader for the Prometheus text format 0.0.4
 * (https://prometheus.io/docs/instrumenting/exposition_formats/).
 * It throws on anything a scraper could reject or misread, so parsing the output is the validation.
 */

export interface Sample {
    name: string;
    labels: Record<string, string>;
    value: number;
}

export interface Family {
    name: string;
    type: string;
    help: string;
    samples: Sample[];
}

const TYPES: Record<string, string[]> = {
    counter: [''],
    gauge: [''],
    untyped: [''],
    histogram: ['_bucket', '_sum', '_count'],
    summary: ['', '_sum', '_count'],
};
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const NUMBER = /^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|inf|nan)$/i;

export function parseExposition(text: string): Map<string, Family> {
    if (!text.endsWith('\n')) throw new Error('the last line must end with a line feed');
    const families = new Map<string, Family>();
    const seenSeries = new Set<string>();
    let current: Family | undefined;

    text.slice(0, -1).split('\n').forEach((line, index) => {
        const fail = (why: string): never => {
            throw new Error(`line ${index + 1}: ${why}: ${line}`);
        };
        if (line === '') return;

        if (line.startsWith('#')) {
            const meta = /^# (HELP|TYPE) (\S+) (.*)$/.exec(line);
            if (!meta) return; // plain comment
            const [, keyword, name, rest] = meta;
            if (!METRIC_NAME.test(name)) fail('invalid metric name');
            if (current?.name !== name) {
                if (families.has(name)) fail('lines of one metric must form a single group');
                current = { name, type: '', help: '', samples: [] };
                families.set(name, current);
            }
            if (current.samples.length > 0) fail(`${keyword} must come before the samples`);
            if (keyword === 'HELP') {
                if (current.help) fail('second HELP');
                current.help = unescape(rest, /[\\n]/, fail);
            } else {
                if (current.type) fail('second TYPE');
                if (!TYPES[rest]) fail('unknown type');
                current.type = rest;
            }
            return;
        }

        const sample = parseSample(line, fail);
        if (!current?.type) return fail('sample without a TYPE');
        const { type, name } = current;
        if (!TYPES[type].some((suffix) => sample.name === name + suffix)) fail(`does not belong to ${type} ${name}`);
        const series = `${sample.name}${JSON.stringify(Object.entries(sample.labels).sort())}`;
        if (seenSeries.has(series)) fail('duplicate series');
        seenSeries.add(series);
        if (type === 'counter' && !(sample.value >= 0)) fail('a counter cannot be negative');
        current.samples.push(sample);
    });

    for (const family of families.values()) if (family.type === 'histogram') checkHistogram(family);
    return families;
}

function unescape(raw: string, allowed: RegExp, fail: (why: string) => never): string {
    return raw.replace(/\\(.?)/g, (_all, char: string) => {
        if (!allowed.test(char)) fail(`invalid escape \\${char}`);
        return char === 'n' ? '\n' : char;
    });
}

function parseSample(line: string, fail: (why: string) => never): Sample {
    const head = /^([a-zA-Z_:][a-zA-Z0-9_:]*)/.exec(line);
    if (!head) return fail('invalid metric name');
    const labels: Record<string, string> = {};
    let rest = line.slice(head[1].length);

    if (rest.startsWith('{')) {
        rest = rest.slice(1);
        while (!rest.startsWith('}')) {
            const pair = /^([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"(,|(?=\}))/.exec(rest);
            if (!pair) return fail('malformed labels');
            if (pair[1] in labels) fail(`label ${pair[1]} appears twice`);
            labels[pair[1]] = unescape(pair[2], /[\\n"]/, fail);
            rest = rest.slice(pair[0].length);
        }
        rest = rest.slice(1);
    }

    const tail = /^ (\S+)(?: (-?\d+))?$/.exec(rest);
    if (!tail || !NUMBER.test(tail[1])) return fail('malformed value');
    const word = tail[1].toLowerCase().replace('+', '');
    const value = word === 'inf' ? Infinity : word === '-inf' ? -Infinity : Number(tail[1]);
    return { name: head[1], labels, value };
}

function checkHistogram(family: Family): void {
    const groups = new Map<string, { buckets: [number, number][]; count?: number; sum?: number }>();
    for (const { name, labels, value } of family.samples) {
        const { le, ...own } = labels;
        const key = JSON.stringify(Object.entries(own).sort());
        const group = groups.get(key) ?? { buckets: [] };
        groups.set(key, group);
        if (name.endsWith('_bucket')) group.buckets.push([le === '+Inf' ? Infinity : Number(le), value]);
        else if (name.endsWith('_count')) group.count = value;
        else group.sum = value;
    }
    for (const [key, { buckets, count, sum }] of groups) {
        const where = `${family.name}${key}`;
        if (count === undefined || sum === undefined) throw new Error(`${where}: _sum and _count are required`);
        buckets.forEach(([bound, value], i) => {
            if (Number.isNaN(bound)) throw new Error(`${where}: bucket without a valid le`);
            if (i > 0 && (bound <= buckets[i - 1][0] || value < buckets[i - 1][1])) throw new Error(`${where}: buckets must be cumulative`);
        });
        const last = buckets[buckets.length - 1];
        if (last?.[0] !== Infinity || last[1] !== count) throw new Error(`${where}: the +Inf bucket must equal _count`);
    }
}
