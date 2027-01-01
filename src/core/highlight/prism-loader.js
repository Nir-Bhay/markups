/**
 * On-demand Prism grammar loader.
 *
 * Prism core (`prismjs`) already bundles the markup, css, clike and javascript
 * grammars, so the most common web-dev fences highlight without extra bytes.
 * Every other grammar is fetched from `prismjs/components/*` the first time a
 * fenced code block uses it. Component scripts register on the shared Prism
 * instance as a side effect and expect their dependencies to exist already,
 * so each chain lists dependencies first and the requested grammar last.
 * @module core/highlight/prism-loader
 */

import Prism from 'prismjs';

/** Grammar chains: dependency components first, requested grammar last. */
const GRAMMAR_CHAINS = {
    c: ['c'],
    cpp: ['c', 'cpp'],
    csharp: ['csharp'],
    java: ['java'],
    go: ['go'],
    rust: ['rust'],
    ruby: ['ruby'],
    php: ['markup-templating', 'php'],
    sql: ['sql'],
    yaml: ['yaml'],
    docker: ['docker'],
    ini: ['ini']
};

const GRAMMAR_IMPORTS = {
    c: () => import('prismjs/components/prism-c'),
    cpp: () => import('prismjs/components/prism-cpp'),
    csharp: () => import('prismjs/components/prism-csharp'),
    java: () => import('prismjs/components/prism-java'),
    go: () => import('prismjs/components/prism-go'),
    rust: () => import('prismjs/components/prism-rust'),
    ruby: () => import('prismjs/components/prism-ruby'),
    'markup-templating': () => import('prismjs/components/prism-markup-templating'),
    php: () => import('prismjs/components/prism-php'),
    sql: () => import('prismjs/components/prism-sql'),
    yaml: () => import('prismjs/components/prism-yaml'),
    docker: () => import('prismjs/components/prism-docker'),
    ini: () => import('prismjs/components/prism-ini')
};

// Opening fence line: 3+ backticks or tildes, then the info string's first
// word (the language id GitHub uses). Later words are attributes and ignored.
const FENCE_OPEN_RE = /^[ \t]*(?:`{3,}|~{3,})[ \t]*(\S+)/gm;

/** Loads shared in-flight promises so concurrent renders load a chain once. */
const pendingLoads = new Map();

/**
 * Load a grammar (with its dependencies) if it is not registered yet.
 * @param {string} key Prism language key
 * @returns {Promise<void>}
 */
export function ensurePrismGrammar(key) {
    const chain = GRAMMAR_CHAINS[key];
    if (!chain || Prism.languages[key]) return Promise.resolve();

    let pending = pendingLoads.get(key);
    if (!pending) {
        pending = (async () => {
            for (const name of chain) {
                if (!Prism.languages[name]) await GRAMMAR_IMPORTS[name]();
            }
            if (!Prism.languages[key]) {
                throw new Error(`Prism grammar "${key}" did not register after load`);
            }
        })().catch((error) => {
            pendingLoads.delete(key);
            throw error;
        });
        pendingLoads.set(key, pending);
    }
    return pending;
}

/**
 * Resolve the fence languages of a markdown document to Prism keys that still
 * need to be fetched. Unknown languages (no chain) are ignored: they render
 * as plain text exactly like before.
 * @param {string} markdown
 * @param {Record<string, string>} aliases alias → Prism key map
 * @returns {Set<string>}
 */
export function collectUnregisteredFenceLanguages(markdown, aliases = {}) {
    const keys = new Set();
    if (!markdown) return keys;
    for (const match of markdown.matchAll(FENCE_OPEN_RE)) {
        const raw = match[1].toLowerCase();
        const key = aliases[raw] || raw;
        if (GRAMMAR_CHAINS[key] && !Prism.languages[key]) keys.add(key);
    }
    return keys;
}

/**
 * Ensure every lazily-loaded grammar used by the document's fences is
 * registered before the synchronous marked.parse() runs.
 * @param {string} markdown
 * @param {Record<string, string>} [aliases]
 * @returns {Promise<void>}
 */
export async function ensurePrismLanguages(markdown, aliases = {}) {
    const keys = collectUnregisteredFenceLanguages(markdown, aliases);
    if (keys.size === 0) return;
    await Promise.all([...keys].map((key) => ensurePrismGrammar(key)));
}
