/**
 * Lazy Monaco loader.
 * Monaco (editor.api) is the largest dependency in the bundle. Loading it with
 * a dynamic import keeps it off the initial critical path so the app shell can
 * paint before the editor code arrives.
 * @module core/editor/monaco-loader
 */

let monacoPromise = null;
let monacoInstance = null;

/**
 * Load Monaco and its Markdown language contribution once.
 * @returns {Promise<Object>} Monaco editor API module
 */
export function loadMonaco() {
    if (!monacoPromise) {
        monacoPromise = Promise.all([
            import('monaco-editor/esm/vs/editor/editor.api'),
            import('monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution')
        ]).then(([monaco]) => {
            monacoInstance = monaco;
            return monaco;
        });
    }
    return monacoPromise;
}

/**
 * Synchronous access to the loaded Monaco module (null before loadMonaco resolves).
 * @returns {Object|null}
 */
export function getMonaco() {
    return monacoInstance;
}
