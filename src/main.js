import Storehouse from './utils/storehouse-compat.js';
import { loadMonaco } from './core/editor/monaco-loader.js';
import { marked } from 'marked';
import 'github-markdown-css/github-markdown-light.css';
import { sanitizePreviewHtml, ensurePreviewLinksOpenInNewTab, escapeHtml, sanitizeMarkdownAlt } from './utils/sanitize.js';
import { trackEditorStartOnce, trackExportCompleted } from './utils/productAnalytics.js';
import { initializeTelemetry } from './utils/telemetryBootstrap.js';
import { safeBase64FromArrayBuffer } from './utils/file.js';
import { modesManager } from './features/modes/index.js';
import { setupSpellcheck } from './features/spellcheck/index.js';
import { blankFrontMatterLines, parseFrontMatter, renderFrontMatterCard } from './utils/front-matter.js';

// Monaco is the largest dependency; start fetching it in parallel with page load
// and await it before the editor is created.
let monaco = null;
const monacoReady = loadMonaco();
monacoReady.catch(() => {});

// html2canvas / jspdf — lazy-loaded on first export (P3-T1)
let _html2canvas = null;
let _jsPDF = null;
async function getHtml2Canvas() {
    if (!_html2canvas) {
        const mod = await import('html2canvas');
        _html2canvas = mod.default;
    }
    return _html2canvas;
}
async function getJsPDF() {
    if (!_jsPDF) {
        const mod = await import('jspdf');
        _jsPDF = mod.jsPDF;
    }
    return _jsPDF;
}
// Export-only styles and PDF workbench helpers — lazy-loaded on first export.
let _exportCss = null;
let _pdfPrep = null;
async function getExportCss() {
    if (_exportCss === null) {
        const mod = await import('./styles/export.css?raw');
        _exportCss = mod.default;
    }
    return _exportCss;
}
async function getPdfPrep() {
    if (!_pdfPrep) _pdfPrep = await import('./services/export/pdfPrep.js');
    return _pdfPrep;
}

// Monaco Editor Worker Setup
// The app only creates a Markdown editor, so route every Monaco worker request
// to the lightweight editor worker instead of bundling JSON/CSS/HTML/TS workers.
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';

self.MonacoEnvironment = {
    getWorker() {
        return new editorWorker();
    }
};

// Syntax highlighting
import { markedHighlight } from 'marked-highlight';
import Prism from 'prismjs';

// Import common language support
import 'prismjs/components/prism-javascript';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-css';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-java';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-csharp';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-rust';
import 'prismjs/components/prism-ruby';
import 'prismjs/components/prism-php';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-yaml';
import 'prismjs/components/prism-markdown';
import 'prismjs/components/prism-docker';
import 'prismjs/components/prism-markup'; // HTML, XML, SVG, MathML (Issue #42)
// prism-markup-templating defines tokenizePlaceholders / buildPlaceholders,
// which prism-php and other template grammars require. Loading php without it
// made markup/xml tokenize throw, so ALL code highlighting fell back to plain
// text in the preview ("everything black"). (Issue #42)
import 'prismjs/components/prism-markup-templating';
import 'prismjs/components/prism-ini'; // INI / .gitconfig section highlighting (Issue #44)
import 'prismjs/themes/prism-tomorrow.css';

// Issue #42: prism-markup already covers XML; keep explicit aliases for fences.
Prism.languages.xml = Prism.languages.markup;
Prism.languages.XML = Prism.languages.markup;
Prism.languages.svg = Prism.languages.svg || Prism.languages.markup;
Prism.languages.html = Prism.languages.html || Prism.languages.markup;

// Mermaid is large and optional for ordinary text editing. Load it only when
// a rendered document actually contains a Mermaid fence.
let mermaid = null;
let mermaidLoading = null;
function loadMermaid() {
    if (mermaid) return Promise.resolve(mermaid);
    if (!mermaidLoading) {
        mermaidLoading = import('mermaid').then(({ default: module }) => {
            mermaid = module;
            mermaid.initialize({
                startOnLoad: false,
                theme: document.body.classList.contains('dark-mode') ? 'dark' : 'default',
                suppressErrors: true,
                securityLevel: 'strict'
            });
            return mermaid;
        }).catch(error => {
            mermaidLoading = null;
            throw error;
        });
    }
    return mermaidLoading;
}

// KaTeX for math

// Image resize — dynamically imported after editor init (P3-T1)
import {
    CALLOUT_TYPES,
    toolbarManager,
    wrapSelection,
    wrapSelectionHtml,
    prefixLine,
    insertText,
    insertLink,
    insertImage,
    insertTable,
    getSelection,
    transformSelection,
    clearMarkdownFormatting,
    initToolbarDensity,
    initPremiumToolbarChrome,
} from './features/toolbar/index.js';
import { focusManager } from './features/focus/index.js';
import { typewriterManager } from './features/typewriter/index.js';
import { shareManager, handleIncomingShare } from './services/share/ui.js';
import { initializeImportDialog, openImportDialog } from './features/import/dialog.js';
import { noteStorage } from './core/storage/noteStorage.js';
import { fileTreeStorage, ROOT_FOLDER_ID } from './core/storage/fileTreeStorage.js';
import { runMigration, ensureFileTreeFromNotes } from './core/storage/migration.js';
import { deriveDocumentTitle, extractMarkdownStats } from './utils/markdown-stats.js';
import { createExplorerManager } from './features/explorer/index.js';
import { modal } from './ui/modal/index.js';

// Import debounce utility for performance optimization
import { debounce } from './utils/debounce.js';
import { shouldRenderMermaid, shouldRenderKatex } from './utils/preview-gates.js';
import { createHeadingIdAllocator } from './utils/heading-ids.js';
import { markdownToPlainText, TXT_WARN_BYTES, TXT_PREVIEW_WARN_BYTES } from './services/export/txt.js';

// Import UI components from modular architecture
import { showToast } from './ui/toast/index.js';
import { copyToClipboard } from './utils/clipboard.js';
import { scrollSync } from './utils/scroll-sync.js';
import { processPreviewVideos, stripVideoAttributeBlocks, isEmbeddableVideoUrl } from './utils/video-embed.js';
import { initLivePreviewEdit } from './features/live-preview-edit/index.js';
import { initVideoControls, parseVideoAttributesFromMarkdown } from './features/video-controls/index.js';
import { initImageControls } from './features/image-controls/index.js';
import {
    isNonMarkdownPreviewImage,
    mapDomImagesToMarkdownIndices,
} from './features/image-resize/markdown-sync.js';
import {
    enhanceLabeledVideoLinks,
    normalizeInsertVideoUrl
} from './features/video-discoverability/index.js';
import { appContextMenuManager } from './features/app-context-menu/index.js';
import { editorService } from './core/editor/index.js';
import { createFocusTrap } from './utils/dom.js';
import { validateImageSignature, sanitizeSvgToDataUrl } from './utils/file.js';
import { localMediaStore } from './core/storage/mediaStore.js';
import { initVersionHistory, setHasEdited, stopVersionHistoryPolling } from './features/version-history/index.js';
import { initializeCloudAccount } from './features/cloud/index.js';
import { trackedAddEventListener } from './utils/listener-registry.js';

let lastGlobalErrorToastAt = 0;
const notifyGlobalError = (message) => {
    const now = Date.now();
    if (now - lastGlobalErrorToastAt < 2000) return;
    lastGlobalErrorToastAt = now;
    console.error('[Markups] Unhandled application error:', message);
    setTimeout(() => showToast('Something went wrong. Your current draft is still in memory.', 'error'), 0);
};

window.addEventListener('error', (event) => {
    notifyGlobalError(event.error?.message || event.message || 'Unknown error');
});

window.addEventListener('unhandledrejection', (event) => {
    notifyGlobalError(event.reason?.message || String(event.reason || 'Unknown promise rejection'));
});

// GFM Extensions
import markedAlert from 'marked-alert';
import markedFootnote from 'marked-footnote';
// Emoji shortcode syntax (:smile:) for the preview (Issue #45)
import { markedEmoji } from 'marked-emoji';
import { emojiMarkedOptions } from './utils/emoji-shortcodes.js';
// Note: markdownlint is Node.js only, using custom browser-based linting instead

// Initialize telemetry before the editor loads content. The bootstrap only
// sends sanitized page metadata and skips OAuth/share URLs entirely.
initializeTelemetry();

// Global configuration constants
const APP_CONFIG = {
    MAX_IMAGE_SIZE_MB: 5,
    READING_SPEED_WPM: 200,
    SERVICE_WORKER_UPDATE_INTERVAL_MS: 30 * 60 * 1000, // 30 minutes
    ALLOWED_IMAGE_TYPES: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml']
};

// Global state and constants
let editor;
let isProgrammaticChange = false;
// Actions queued before the editor is ready (e.g. file import) — flushed on EDITOR_READY
let pendingEditorActions = [];
let hasEdited = false;
let isApplyingPreviewEdit = false;
let livePreviewEditController = null;
let videoControlsController = null;
let imageControlsController = null;
let scrollBarSync = true;
let cursorSync = false;
let darkMode = false;
let currentTheme = 'vs';
const TABLE_POPUP_MAX_SIZE = 20;

let goalsData = {
    dailyTarget: 500,
    streak: 0,
    lastGoalDate: null,
    history: {}
};

const localStorageNamespace = 'com.markdownlivepreview';
const localStorageKey = 'last_state';
const localStorageScrollBarKey = 'scroll_bar_settings';
const localStorageCursorSyncKey = 'cursor_sync_settings';
const localStorageDarkModeKey = 'dark_mode_settings';
const localStorageThemeKey = 'theme_settings';
const localStorageDocsKey = 'docs';
const localStorageTocVisibilityKey = 'toc_sidebar_visible';
const localStorageGoalsKey = 'writing_goals';
const localStorageImagesKey = 'image_store';
/** Soft max for imageStore. Unreferenced entries are evicted first; open-tab refs are kept. */
const IMAGE_STORE_MAX_SIZE = 15;
const imageStore = new Map(); // key: imgId, value: base64 data URL or blob: URL
const confirmationMessage = 'Are you sure you want to reset? Your changes will be lost.';

/** Revoke blob: object URLs; data: URLs need no revoke. */
const revokeImageStoreValue = (value) => {
    if (typeof value === 'string' && value.startsWith('blob:')) {
        try {
            URL.revokeObjectURL(value);
        } catch (_) {
            /* ignore */
        }
    }
};

const collectReferencedImageIds = (texts) => {
    const ids = new Set();
    const re = /markups-img:(img_\w+)/g;
    for (const text of texts) {
        if (!text || typeof text !== 'string') continue;
        let match;
        re.lastIndex = 0;
        while ((match = re.exec(text)) !== null) {
            ids.add(match[1]);
        }
    }
    return ids;
};

let deletedNoteImageRefs = new Set();

const refreshDeletedNoteImageRefs = async () => {
    const deletedNotes = await noteStorage.getDeletedNotes();
    if (noteStorage.getLastError()) return false;
    deletedNoteImageRefs = collectReferencedImageIds(deletedNotes.map((note) => note.content));
    return true;
};

let _lastEditorValueForImageRefs = null;

const getOpenDocumentImageRefs = () => {
    const current = editor ? editor.getValue() : null;
    if (current !== _lastEditorValueForImageRefs) {
        _lastEditorValueForImageRefs = current;
    }
    const refs = collectReferencedImageIds([
        ...(Array.isArray(documents) ? documents.map((d) => d.content) : []),
        ...(_lastEditorValueForImageRefs !== null ? [_lastEditorValueForImageRefs] : [])
    ]);
    for (const id of deletedNoteImageRefs) refs.add(id);
    return refs;
};

/**
 * Evict unreferenced images until at/under max.
 * Never evicts images still used by open tabs (avoids broken previews).
 */
const evictImageStoreIfNeeded = (protectKey = null) => {
    while (imageStore.size > IMAGE_STORE_MAX_SIZE) {
        const referenced = getOpenDocumentImageRefs();
        let evicted = false;
        for (const key of imageStore.keys()) {
            if (key === protectKey) continue;
            if (!referenced.has(key)) {
                revokeImageStoreValue(imageStore.get(key));
                imageStore.delete(key);
                evicted = true;
                break;
            }
        }
        if (!evicted) break;
    }
};

/** Set with soft-cap eviction of unreferenced entries. */
const imageStoreSet = (imgId, value) => {
    if (imageStore.has(imgId)) {
        const prev = imageStore.get(imgId);
        if (prev !== value) {
            revokeImageStoreValue(prev);
        }
        imageStore.delete(imgId);
    }
    imageStore.set(imgId, value);
    evictImageStoreIfNeeded(imgId);
};

const imageStoreGet = (imgId) => imageStore.get(imgId);

/** Drop store entries not referenced by any remaining document/editor content. */
const pruneUnreferencedImages = async (extraTexts = []) => {
    // A restored note must be able to resolve local images it references.
    // If Trash cannot be read, keep the cache rather than evicting blindly.
    if (!await refreshDeletedNoteImageRefs()) return false;
    const texts = [
        ...(Array.isArray(documents) ? documents.map((d) => d.content) : []),
        ...(editor ? [editor?.getValue()] : []),
        ...extraTexts
    ];
    const referenced = collectReferencedImageIds(texts);
    for (const id of deletedNoteImageRefs) referenced.add(id);
    let changed = false;
    for (const key of [...imageStore.keys()]) {
        if (!referenced.has(key)) {
            revokeImageStoreValue(imageStore.get(key));
            imageStore.delete(key);
            changed = true;
        }
    }
    return changed;
};

/** After closing a tab, free images only used by that tab's content. */
const cleanupImagesAfterTabClose = (closedContent) => {
    const remainingTexts = [
        ...(Array.isArray(documents) ? documents.map((d) => d.content) : []),
        ...(editor ? [editor?.getValue()] : [])
    ];
    const stillUsed = collectReferencedImageIds(remainingTexts);
    const closedIds = collectReferencedImageIds([closedContent]);
    let changed = false;
    for (const id of closedIds) {
        if (!stillUsed.has(id) && imageStore.has(id)) {
            revokeImageStoreValue(imageStore.get(id));
            imageStore.delete(id);
            changed = true;
        }
    }
    return changed;
};

/** Clear entire image store (revokes blob URLs). */
// eslint-disable-next-line no-unused-vars -- reserved for full-reset / future tooling
const clearImageStore = () => {
    for (const value of imageStore.values()) {
        revokeImageStoreValue(value);
    }
    imageStore.clear();
};
// default welcome content — shown to first-time users, auto-cleared on first real keystroke
const defaultInput = `# Welcome to Markups ✨

> **Your free, powerful Markdown editor** — write, preview, and export beautiful documents right in your browser.

Start typing here to begin — this welcome content will disappear automatically.

---

## What You Can Do

| Feature | How |
|---------|-----|
| **Bold**, *Italic*, ~~Strikethrough~~ | Toolbar buttons or Markdown syntax |
| Headings (H1–H6) | \`# Heading\` or toolbar |
| Bullet & numbered lists | \`- item\` or \`1. item\` |
| Code blocks with syntax highlighting | Triple backticks ${"\`"}${"\`"}${"\`"} |
| Tables | Pipe \`|\` syntax |
| Images & links | Drag-drop or \`![alt](url)\` |
| Math equations (LaTeX) | \`$E=mc^2$\` |
| Diagrams (Mermaid) | Fenced \`mermaid\` blocks |
| Export to PDF, HTML, Word (.doc), PNG | Click **Export** ↗ |
| Multiple tabs | Click **+** in the tab bar |

## Quick Examples

### Code Block

${"\`"}${"\`"}${"\`"}javascript
function greet(name) {
  return \`Hello, \${name}! 👋\`;
}
${"\`"}${"\`"}${"\`"}

### Math

Write math inline or on its own line for an equation. The Markdown guide shows supported syntax and rendering limits.

### Diagram

Select **Diagram** in the toolbar to insert a Mermaid example. It renders in the preview.

### Blockquote

> "The best way to predict the future is to create it." — Abraham Lincoln

---

**Keyboard shortcuts:** \`Ctrl+B\` Bold · \`Ctrl+I\` Italic · \`Ctrl+S\` Save · \`Ctrl+Shift+E\` Export

Happy writing! 🚀
`;

// Flag: true when showing the default welcome content (auto-clear on first real keystroke)
let isShowingWelcome = false;

// ----- Tabs System -----
let documents = [];
let activeDocId = null;
let explorerManager = null;
let backlinksPanel = null;
let backlinksManager = null;
let _localDocsBackupUnavailable = false;
let _documentSaveFailureActive = false;

const mapNoteToDocument = (note, node) => {
    const title = (node.name || note.title || 'Untitled').replace(/\.md$/i, '');
    const content = note.content || '';
    return {
        id: node.id,
        title,
        content,
        lastModified: note.updatedAt || Date.now(),
        noteId: note.id,
        parentId: node.parentId || ROOT_FOLDER_ID,
        // Phase 2.2: a stored title that is neither the H1-derived title nor
        // 'Untitled' was set by hand — keep it locked from auto-derive.
        titleLocked: title !== 'Untitled' && title !== deriveDocumentTitle(content)
    };
};

const ensureAtLeastOneDocument = async () => {
    if (documents.length > 0) return;

    const oldContent = loadLastContent() || defaultInput;
    const created = await noteStorage.createNote({
        title: 'Untitled',
        content: oldContent
    });
    if (!created) return;

    const fileNode = await fileTreeStorage.createNode({
        type: 'file',
        name: created.title || 'Untitled',
        parentId: ROOT_FOLDER_ID,
        noteId: created.id
    });

    documents = [mapNoteToDocument(created, fileNode)];
    activeDocId = fileNode.id;
    if (oldContent === defaultInput) {
        isShowingWelcome = true;
    }
};

const syncTreeFromDocuments = async () => {
    const nodes = await fileTreeStorage.getTree();
    explorerManager?.setNodes(nodes);
    explorerManager?.setSelection(activeDocId);
};

const createFileInSelectedFolder = async () => {
    await addNewTab(explorerManager?.getSelectedFolderId());
};

const initTabs = async () => {
    await runMigration();
    await ensureFileTreeFromNotes();

    const notes = await noteStorage.getAllNotes();
    await fileTreeStorage.initTree(notes);
    const nodes = await fileTreeStorage.getTree();
    const fileNodes = nodes
        .filter((node) => node.type === 'file' && node.noteId)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    const loadedDocs = [];
    for (const node of fileNodes) {
        const note = await noteStorage.getNote(node.noteId);
        if (note) {
            loadedDocs.push(mapNoteToDocument(note, node));
        }
    }
    documents = loadedDocs;
    await ensureAtLeastOneDocument();

    // Restore last-active tab if it still exists; otherwise default to first
    let restoredTabId = null;
    try {
        restoredTabId = localStorage.getItem('markups_last_active_tab');
    } catch (_e) { /* ignore */ }
    const restoredDoc = restoredTabId
        ? documents.find((d) => d.id === restoredTabId)
        : null;
    activeDocId = restoredDoc?.id || documents[0]?.id || null;

    explorerManager = createExplorerManager({
        onOpenFile: (nodeId) => switchTab(nodeId),
        onCreateFile: (folderId) => addNewTab(folderId),
        onCreateFolder: (folderId) => createFolder(folderId),
        onRenameNode: (node, newName) => renameNode(node, newName),
        onDeleteNode: (node) => deleteNode(node),
        onOpenTrash: () => openTrash(),
        onMoveNode: (payload) => moveNodeInTree(payload),
        onLayoutChange: () => {
            if (editor) editor?.layout();
        }
    });
    explorerManager.initialize();

    renderTabs();
    await syncTreeFromDocuments();
    loadActiveDocument();
    setSaveStatus('saved');

    window.__markups_createFile = createFileInSelectedFolder;
};

// Mouse wheel horizontal scroll for tabs
const _setupTabsWheelScroll = () => {
    const tabsList = document.getElementById('tabs-list');
    if (!tabsList) return;

    tabsList.addEventListener('wheel', (e) => {
        // Prevent vertical scroll, enable horizontal scroll with mouse wheel
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.preventDefault();
            tabsList.scrollLeft += e.deltaY * 0.8; // Smooth multiplier
        }
    }, { passive: false });
};

// Rename tab functionality
const startRenameTab = (docId, tabNameElement) => {
    const doc = documents.find(d => d.id === docId);
    if (!doc) return;

    const currentName = doc.title;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = currentName;
    input.className = 'tab-rename-input';

    // Replace tab name with input
    tabNameElement.style.display = 'none';
    tabNameElement.parentNode.insertBefore(input, tabNameElement.nextSibling);
    input.focus();
    input.select();

    let renameCancelled = false;
    const finishRename = () => {
        // Phase 2.2 fix: Escape restores the old name — don't lock or persist.
        if (renameCancelled) return;
        const newName = input.value.trim() || 'Untitled';
        doc.title = newName.replace(/\.md$/i, '').substring(0, 30); // Remove .md if user typed it, limit length
        doc.titleLocked = true; // Phase 2.2: hand-set titles survive auto-derive
        // Phase 2.2 fix: propagate the rename to IDB + tree now (previously
        // localStorage-only until the next debounced save healed it).
        void saveCurrentDoc();
        saveDocsToStorage();
        renderTabs();
    };

    input.addEventListener('blur', finishRename);
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            input.blur();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            renameCancelled = true;
            input.value = currentName; // Restore original name
            input.blur();
        }
    });

    // Prevent click from bubbling to tab
    input.addEventListener('click', (e) => e.stopPropagation());
};

let renderTabs = () => {
    const tabsList = document.getElementById('tabs-list');
    if (!tabsList) return;
    tabsList.innerHTML = '';

    documents.forEach(doc => {
        const tab = document.createElement('button');
        tab.type = 'button';
        tab.className = `header-tab ${doc.id === activeDocId ? 'active' : ''}`;
        tab.dataset.docId = doc.id;
        tab.title = doc.title || 'Untitled';
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', String(doc.id === activeDocId));
        tab.innerHTML = `
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <path d="M14 4.5V14a2 2 0 01-2 2H4a2 2 0 01-2-2V2a2 2 0 012-2h5.5L14 4.5zm-3 0A1.5 1.5 0 019.5 3V1H4a1 1 0 00-1 1v12a1 1 0 001 1h8a1 1 0 001-1V4.5h-2z" />
                </svg>
                <span class="tab-name">${escapeHtml(doc.title || 'Untitled')}</span>
                <span class="tab-close" aria-label="Close tab" title="Close tab">×</span>
            `;

        // Single click to switch tab
        tab.addEventListener('click', (e) => {
            if (!e.target.classList.contains('tab-close') && !e.target.classList.contains('tab-rename-input')) {
                switchTab(doc.id);
            }
        });

        // Double-click to rename
        const tabName = tab.querySelector('.tab-name');
        if (tabName) {
            tabName.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                startRenameTab(doc.id, tabName);
            });
        }

        // Close button
        const tabClose = tab.querySelector('.tab-close');
        if (tabClose) {
            tabClose.addEventListener('click', (e) => {
                e.stopPropagation();
                closeTab(doc.id);
            });
        }

        tabsList.appendChild(tab);
    });

    const activeTab = tabsList.querySelector('.header-tab.active');
    if (activeTab && typeof activeTab.scrollIntoView === 'function') {
        activeTab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
};

const openMarkdownInNewTab = async ({ markdown, title } = {}) => {
    const content = String(markdown ?? '');
    const safeTitle = String(title || deriveDocumentTitle(content) || 'Shared')
        .replace(/[\\/:*?"<>|]+/g, '-')
        .replace(/\.md$/i, '')
        .trim()
        .slice(0, 80) || 'Shared';

    try {
        saveCurrentDoc();
    } catch {
        /* keep going so the shared doc still opens */
    }

    const note = await noteStorage.createNote({
        title: safeTitle,
        content
    });
    if (!note) {
        showToast('Could not create a new tab for the shared document.', 'error');
        return;
    }
    const node = await fileTreeStorage.createNode({
        type: 'file',
        name: note.title,
        parentId: ROOT_FOLDER_ID,
        noteId: note.id
    });
    const newDoc = mapNoteToDocument(note, node);
    documents.push(newDoc);
    window.__markups_documents = documents;
    await syncTreeFromDocuments();
    switchTab(newDoc.id);
    editor?.focus();
    hasEdited = true;
    setHasEdited(true);
    return newDoc;
};

const addNewTab = async (parentFolderId) => {
    const note = await noteStorage.createNote({
        title: 'Untitled',
        content: ''
    });
    if (!note) return;
    const node = await fileTreeStorage.createNode({
        type: 'file',
        name: note.title,
        parentId: parentFolderId || ROOT_FOLDER_ID,
        noteId: note.id
    });
    const newDoc = mapNoteToDocument(note, node);
    documents.push(newDoc);
    window.__markups_documents = documents;
    await syncTreeFromDocuments();
    switchTab(newDoc.id);
};

const switchTab = (id) => {
    if (id === activeDocId) return;

    // Sync preview edits back to Markdown before switching tabs,
    // otherwise Document Mode changes can be lost and image URLs can break.
    try {
        livePreviewEditController?.syncFromPreview();
        saveCurrentDoc();
    } catch {
        // ignore sync/save failures during tab switch
    }

    // Persist last-active tab so we can restore it on next page load
    try {
        localStorage.setItem('markups_last_active_tab', id);
    } catch (_e) { /* ignore quota errors */ }

    activeDocId = id;
    window.__markups_activeDocId = activeDocId;
    renderTabs();
    loadActiveDocument();
};

const closeTab = (id) => {
    if (documents.length <= 1) {
        showToast('Cannot close the last tab', 'warning');
        return;
    }

    if (confirm('Are you sure you want to close this tab?')) {
        const index = documents.findIndex(d => d.id === id);
        const closingDoc = documents[index];

        // Sync Document Mode edits before capturing content / switching tabs,
        // otherwise image refs can still be stale when we prune the store.
        if (id === activeDocId) {
            try {
                livePreviewEditController?.syncFromPreview();
                saveCurrentDoc();
            } catch {
                // ignore sync/save failures during tab close
            }
        }

        // Capture content before removal (use live editor value if closing active tab)
        let closedContent = closingDoc?.content || '';
        if (id === activeDocId && editor) {
            closedContent = editor?.getValue();
        }

        // If closing active tab, switch to another
        if (id === activeDocId) {
            const newIndex = index === 0 ? 1 : index - 1;
            activeDocId = documents[newIndex].id; // Set new active
            window.__markups_activeDocId = activeDocId;
            // loadActiveDocument happens after render
        }

        documents = documents.filter(d => d.id !== id);
        window.__markups_documents = documents;
        // Phase 2.4 fix: prune the dirty-check snapshot or dead entries
        // accumulate over long sessions.
        lastSavedSnapshot.delete(id);
        saveDocsToStorage();

        // Free imageStore entries only referenced by the closed tab
        cleanupImagesAfterTabClose(closedContent);

        renderTabs();
        loadActiveDocument();
    }
};

const createFolder = async (parentFolderId) => {
    await fileTreeStorage.createNode({
        type: 'folder',
        name: 'New Folder',
        parentId: parentFolderId || ROOT_FOLDER_ID
    });
    await syncTreeFromDocuments();
};

const renameNode = async (node, explicitName = '') => {
    const currentLabel = node.type === 'file' ? `${node.name}.md` : node.name;
    const nextName = explicitName || prompt(`Rename ${node.type}:`, currentLabel);
    if (!nextName || !nextName.trim()) return;

    const renamedNode = await fileTreeStorage.renameNode(node.id, nextName.replace(/\.md$/i, ''));
    if (!renamedNode) return;

    if (renamedNode.type === 'file') {
        const docIndex = documents.findIndex((doc) => doc.id === renamedNode.id);
        if (docIndex !== -1) {
            documents[docIndex].title = renamedNode.name;
            documents[docIndex].titleLocked = true; // Phase 2.2: hand-set titles survive auto-derive
            const noteId = documents[docIndex].noteId;
            if (noteId) {
                await noteStorage.updateNote(noteId, { title: renamedNode.name });
            }
            saveDocsToStorage();
            renderTabs();
        }
    }
    await syncTreeFromDocuments();
};

const moveNodeInTree = async ({ draggedNode, targetNode, position, sortMode }) => {
    if (!draggedNode || !targetNode || draggedNode.id === 'root') return;

    const movingIntoFolder = targetNode.type === 'folder';
    const newParentId = movingIntoFolder ? targetNode.id : (targetNode.parentId || ROOT_FOLDER_ID);

    if (draggedNode.type === 'folder' && newParentId === draggedNode.id) return;

    if (draggedNode.parentId !== newParentId) {
        await fileTreeStorage.moveNode(draggedNode.id, newParentId);
    }

    if (sortMode === 'manual' && !movingIntoFolder) {
        const allNodes = await fileTreeStorage.getTree();
        const siblings = allNodes
            .filter((node) => node.parentId === newParentId)
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        const targetIndex = siblings.findIndex((node) => node.id === targetNode.id);
        if (targetIndex !== -1) {
            const toIndex = position === 'before' ? targetIndex : targetIndex + 1;
            // Phase 2.4 fix: a rolled-back transaction must surface — otherwise
            // the UI shows an order the next reload silently reverts.
            const reordered = await fileTreeStorage.reorderNode(draggedNode.id, toIndex);
            if (!reordered) {
                showToast('Could not persist the new order. Please try again.', 'error');
            }
        }
    }

    await syncTreeFromDocuments();
};

const deleteNode = async (node) => {
    const isFolder = node.type === 'folder';
    const allNodes = await fileTreeStorage.getTree();
    const subtreeIds = new Set([node.id]);
    let changed = true;
    while (changed) {
        changed = false;
        for (const item of allNodes) {
            if (!subtreeIds.has(item.id) && subtreeIds.has(item.parentId)) {
                subtreeIds.add(item.id);
                changed = true;
            }
        }
    }
    const descendants = Math.max(0, subtreeIds.size - 1);
    const message = isFolder
        ? `Move folder "${node.name}"${descendants ? ` and its ${descendants} item${descendants === 1 ? '' : 's'}` : ''} to Trash? You can restore it later.`
        : `Move file "${node.name}.md" to Trash? You can restore it later.`;
    if (!confirm(message)) return;

    if (subtreeIds.has(activeDocId)) {
        try {
            livePreviewEditController?.syncFromPreview();
            await saveCurrentDoc();
            const activeDoc = documents.find((doc) => doc.id === activeDocId);
            const savedNote = activeDoc?.noteId ? await noteStorage.getNote(activeDoc.noteId) : null;
            if (!savedNote || savedNote.content !== (editor?.getValue() ?? '') || savedNote.title !== activeDoc.title) {
                showToast('Could not save this document. It remains open; retry before moving it to Trash.', 'error');
                return;
            }
        } catch (error) {
            console.error('Could not save the active document before moving it to Trash:', error);
            showToast('Could not save this document. It remains open; retry before moving it to Trash.', 'error');
            return;
        }
    }

    let result;
    try {
        result = await fileTreeStorage.deleteNodeRecursive(node.id);
    } catch (error) {
        console.error('Could not move the file-tree item to Trash:', error);
        showToast('Could not move this item to Trash. Your notes remain available.', 'error');
        return;
    }
    if (!result.deletedNodeIds.length) return;

    documents = documents.filter((doc) => !result.deletedNodeIds.includes(doc.id));
    // Phase 2.4 fix: prune dirty-check snapshots for deleted docs.
    for (const deletedId of result.deletedNodeIds) {
        lastSavedSnapshot.delete(deletedId);
    }
    if (!documents.some((doc) => doc.id === activeDocId)) {
        activeDocId = documents[0]?.id || null;
    }
    if (!activeDocId) {
        await ensureAtLeastOneDocument();
        activeDocId = documents[0]?.id || null;
    }
    window.__markups_documents = documents;
    window.__markups_activeDocId = activeDocId;
    saveDocsToStorage();
    await pruneUnreferencedImages();
    renderTabs();
    await syncTreeFromDocuments();
    loadActiveDocument();
    showToast('Moved to Trash. Its versions and linked data are kept.', 'success');
};

const openTrash = async () => {
    const list = document.createElement('div');
    list.className = 'trash-list';
    const modalId = modal.open({ title: 'Trash', content: list, size: 'md' });

    const renderTrash = async () => {
        const [roots, linkedDeletedNoteIds, deletedNotes] = await Promise.all([
            fileTreeStorage.getTrashRoots(),
            fileTreeStorage.getTrashNoteIds(),
            noteStorage.getDeletedNotes()
        ]);
        list.replaceChildren();
        const linkedDeletedNoteIdSet = new Set(linkedDeletedNoteIds);
        const entries = [
            ...roots.map((node) => ({ type: 'node', id: node.id, label: node.type === 'file' ? `${node.name}.md` : node.name, deletedAt: node.deletedAt })),
            ...deletedNotes.filter((note) => !linkedDeletedNoteIdSet.has(note.id)).map((note) => ({ type: 'note', id: note.id, label: `${note.title || 'Untitled'}.md`, deletedAt: note.deletedAt }))
        ];

        if (entries.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'trash-empty';
            empty.textContent = 'Trash is empty.';
            list.appendChild(empty);
            return;
        }

        for (const entry of entries) {
            const row = document.createElement('div');
            row.className = 'trash-item';
            const label = document.createElement('div');
            label.className = 'trash-item-label';
            label.append(document.createTextNode(entry.label));
            const date = document.createElement('span');
            date.className = 'trash-item-date';
            date.textContent = entry.deletedAt ? `Moved ${new Date(entry.deletedAt).toLocaleString()}` : 'Moved to Trash';
            label.appendChild(date);
            const restore = document.createElement('button');
            restore.type = 'button';
            restore.className = 'trash-item-restore';
            restore.textContent = 'Restore';
            restore.setAttribute('aria-label', `Restore ${entry.label}`);
            restore.addEventListener('click', async () => {
                restore.disabled = true;
                try {
                    livePreviewEditController?.syncFromPreview();
                    await saveCurrentDoc();
                    if (entry.type === 'node') {
                        const result = await fileTreeStorage.restoreNodeRecursive(entry.id);
                        if (!result) throw new Error('Trash item is no longer available');
                        const allLiveNodes = await fileTreeStorage.getTree();
                        const restoredIds = new Set(result.restoredNodeIds);
                        for (const fileNode of allLiveNodes) {
                            if (!restoredIds.has(fileNode.id) || fileNode.type !== 'file' || !fileNode.noteId) continue;
                            if (documents.some((doc) => doc.id === fileNode.id)) continue;
                            const note = await noteStorage.getNote(fileNode.noteId);
                            if (note) documents.push(mapNoteToDocument(note, fileNode));
                        }
                    } else {
                        const restored = await fileTreeStorage.restoreStandaloneNote(entry.id);
                        if (!restored) throw new Error('Note is no longer available');
                        documents.push(mapNoteToDocument(restored.note, restored.node));
                    }
                    await refreshDeletedNoteImageRefs();
                    window.__markups_documents = documents;
                    saveDocsToStorage();
                    renderTabs();
                    await syncTreeFromDocuments();
                    showToast('Restored from Trash.', 'success');
                    await renderTrash();
                } catch (error) {
                    console.error('Could not restore Trash item:', error);
                    showToast('Could not restore this item. Its saved data is still kept in Trash.', 'error');
                    restore.disabled = false;
                }
            });
            row.append(label, restore);
            list.appendChild(row);
        }
    };

    await renderTrash();
    return modalId;
};

// Phase 2.0: last persisted {content, title} per doc id. Skips the whole
// IDB + localStorage + re-render fan-out when nothing changed since last save.
const lastSavedSnapshot = new Map();

const saveCurrentDoc = async () => {
    const content = editor?.getValue() ?? '';
    const docIndex = documents.findIndex(d => d.id === activeDocId);

    if (docIndex === -1) return;
    const doc = documents[docIndex];

    // Phase 2.2: only auto-derive the title while it was never set by hand.
    const title = doc.titleLocked ? doc.title : deriveDocumentTitle(content);

    // Phase 2.0: dirty-check — no write, no re-render, no indicator flicker.
    const prev = lastSavedSnapshot.get(doc.id);
    if (prev && prev.content === content && prev.title === title) {
        return;
    }

    doc.content = content;
    doc.title = title;
    doc.lastModified = Date.now();
    setSaveStatus('saving');

    const noteId = doc.noteId;
    if (!noteId) {
        lastSavedSnapshot.delete(doc.id);
        setSaveStatus('error');
        if (!_documentSaveFailureActive) {
            showToast('This document is not connected to local storage. Export a backup before leaving.', 'error');
            _documentSaveFailureActive = true;
        }
        return;
    }

    try {
        const updatedNote = await noteStorage.updateNote(noteId, {
            title: doc.title,
            content: doc.content
        });
        if (!updatedNote) {
            throw new Error('Note storage did not confirm the update');
        }
        await fileTreeStorage.renameNode(doc.id, doc.title);
    } catch (error) {
        lastSavedSnapshot.delete(doc.id);
        setSaveStatus('error');
        console.error('Document autosave failed:', error);
        if (!_documentSaveFailureActive) {
            showToast('Save failed. Your changes are still open; press Ctrl+S to retry or export a backup.', 'error');
            _documentSaveFailureActive = true;
        }
        return;
    }

    lastSavedSnapshot.set(doc.id, { content, title });
    _documentSaveFailureActive = false;
    saveDocsToStorage();
    renderTabs(); // Refresh titles
    syncTreeFromDocuments();
    setSaveStatus(editor?.getValue() === content ? 'saved' : 'unsaved');
};

const loadActiveDocument = () => {
    const doc = documents.find(d => d.id === activeDocId);
    if (doc) {
        // Prevent triggering save loop if possible, or accept it
        // editor.setValue triggers onDidChangeModelContent
        // We can set a temporary flag to ignore save? 
        // For simplicity, let it save (no change to content)
        const current = editor?.getValue();
        if (current !== doc.content) {
            editor?.setValue(doc.content);
            editor?.setScrollTop(0);
        }
        setSaveStatus('saved');
    }
};

const saveDocsToStorage = () => {
    const expiredAt = new Date(2099, 1, 1);
    try {
        const saved = Storehouse.setItem(localStorageNamespace, localStorageDocsKey, documents, expiredAt);
        if (saved === false) {
            if (!_localDocsBackupUnavailable) {
                showToast('Browser backup storage is full. Your documents remain in the database; export a backup when possible.', 'warning');
            }
            _localDocsBackupUnavailable = true;
            return false;
        }
        _localDocsBackupUnavailable = false;
        return true;
    } catch (error) {
        console.error('Could not update the local document backup:', error);
        if (!_localDocsBackupUnavailable) {
            showToast('Could not update the browser backup. Your documents remain in the database.', 'warning');
        }
        _localDocsBackupUnavailable = true;
        return false;
    }
};

const debouncedSaveCurrentDoc = debounce(() => {
    void saveCurrentDoc();
}, 1500);

const setupEditor = () => {
    editor = monaco.editor.create(document.querySelector('#editor'), {
        fontSize: 16,
        language: 'markdown',
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        automaticLayout: true,
        scrollbar: {
            vertical: 'visible',
            horizontal: 'visible'
        },
        wordWrap: 'on',
        hover: { enabled: false },
        quickSuggestions: false,
        suggestOnTriggerCharacters: false,
        folding: false
    });

    // Wrap editor.setValue to distinguish programmatic changes from user edits
    const originalSetValue = editor.setValue.bind(editor);
    editor.setValue = (val) => {
        isProgrammaticChange = true;
        // Any programmatic content replace means the pristine welcome content is
        // gone (document load, import, restore). Clear the flag so the next real
        // keystroke does not wipe the loaded document (QA: welcome-wipe).
        if (val !== defaultInput) isShowingWelcome = false;
        originalSetValue(val);
        isProgrammaticChange = false;
    };

    editor?.onDidChangeModelContent((e) => {
        // Count one genuine edit per browser session; do not transmit draft text.
        // Monaco setValue() produces a flush event, which is not a user edit.
        if (!isProgrammaticChange && !isApplyingPreviewEdit && !e.isFlush && e.changes?.length) {
            trackEditorStartOnce();
        }

        // Auto-clear welcome content on first real user keystroke
        if (!isApplyingPreviewEdit && isShowingWelcome && !isProgrammaticChange && e.changes && e.changes.length > 0) {
            const change = e.changes[0];
            // Only a real insertion clears the welcome template.
            // A partial replace, such as a spell suggestion, must keep the rest of the document.
            const isInsertion = change.rangeLength === 0;
            if (change.text.length > 0 && isInsertion) {
                isShowingWelcome = false;
                const typed = change.text;
                editor?.setValue(typed);
                // Place cursor at end of typed text
                const model = editor?.getModel();
                if (model) {
                    const lastLine = model.getLineCount();
                    const lastCol = model.getLineMaxColumn(lastLine);
                    editor?.setPosition({ lineNumber: lastLine, column: lastCol });
                }
                return; // setValue triggers this handler again, but isProgrammaticChange guards it
            }
            // User deleted something — just disable welcome mode
            isShowingWelcome = false;
        }

        const changed = editor?.getValue() !== defaultInput;
        if (changed) {
            hasEdited = true;
            setHasEdited(true);
        }
        if (!isProgrammaticChange && !e.isFlush) {
            setSaveStatus('unsaved');
        }
        const value = editor?.getValue();
        if (!isApplyingPreviewEdit) {
            if (initialPreviewMarkdown !== null && value === initialPreviewMarkdown) {
                initialPreviewMarkdown = null;
                scrollSync.scheduleRebuildAnchors();
            } else {
                initialPreviewMarkdown = null;
                debouncedConvert(value);  // Use debounced version for performance
            }
        }
        debouncedSaveCurrentDoc();
        updateStats(value);
    });

    // Scroll sync (Issue #39): line-anchor map instead of pure ratio
    // Prevents drift on long docs and when <details> sections are collapsed
    const previewElement = document.querySelector('.preview-wrapper');
    scrollSync.initialize(editor, previewElement, {
        contentRoot: document.querySelector('#output'),
        onPreviewScroll: () => {
            updateOutlineScrollProgress();
            updateActiveOutlineItem();
        }
    });
    scrollSync.setEnabled(scrollBarSync);

    // Adopt the live editor into the shared editorService so editor-backed
    // features (AI Writer, selection sync) work in the production entry.
    // The service wires only event-bus listeners — no second editor created.
    editorService.attachEditor(editor);

    // Typewriter Mode: Center cursor + Update cursor position in status bar
    let isCursorSyncing = false;
    editor?.onDidChangeCursorPosition((e) => {
        // Update status bar cursor position
        const cursorPosEl = document.getElementById('cursor-position');
        if (cursorPosEl) {
            const pos = e.position;
            cursorPosEl.querySelector('span').textContent = `Ln ${pos.lineNumber}, Col ${pos.column}`;
        }

        // Phase 3.5: typewriter centering lives solely in the dedicated
        // disposable listener (enterTypewriterMode) — one center per move.

        if (cursorSync && !isCursorSyncing) {
            isCursorSyncing = true;
            const previewElement = document.querySelector('.preview-wrapper');
            if (previewElement) {
                const lineTop = editor?.getTopForLineNumber(e.position.lineNumber);
                const editorHeight = editor?.getScrollHeight();

                if (editorHeight > 0) {
                    const ratio = lineTop / editorHeight;
                    const previewScrollTop = previewElement.scrollHeight * ratio;

                    // Center the line in the preview viewport
                    const targetY = previewScrollTop - (previewElement.clientHeight / 2);
                    previewElement.scrollTop = Math.max(0, targetY);
                }
            }
            setTimeout(() => { isCursorSyncing = false; }, 50);
        }
    });

    return editor;
};

// Configure marked with syntax highlighting
// Issue #42: normalize language ids (GitHub is case-insensitive; Prism keys are lowercase)
const PRISM_LANG_ALIASES = {
    htm: 'markup',
    xhtml: 'markup',
    xml: 'xml',
    svg: 'svg',
    html: 'markup',
    mathml: 'mathml',
    ssml: 'xml',
    atom: 'xml',
    rss: 'xml',
    sh: 'bash',
    shell: 'bash',
    zsh: 'bash',
    console: 'bash',
    js: 'javascript',
    ts: 'typescript',
    py: 'python',
    yml: 'yaml',
    md: 'markdown',
    'c#': 'csharp',
    'c++': 'cpp',
    dockerfile: 'docker',
    text: 'plaintext',
    txt: 'plaintext'
};

function resolvePrismLanguage(lang) {
    if (!lang) return null;
    const normalized = String(lang).trim().toLowerCase();
    const aliased = PRISM_LANG_ALIASES[normalized] || normalized;
    if (Prism.languages[aliased]) return aliased;
    if (Prism.languages[normalized]) return normalized;
    return null;
}

marked.use(markedHighlight({
    langPrefix: 'language-',
    highlight(code, lang) {
        const language = resolvePrismLanguage(lang);
        if (!language) return code;
        try {
            const grammar = Prism.languages[language];
            if (typeof grammar !== 'object') return code;
            return Prism.highlight(code, grammar, language);
        } catch (_e) {
            // Silently fall back for languages with missing dependencies
            return code;
        }
    }
}));

// Configure marked with KaTeX
let katexExtensionPromise = null;
let katexExtensionReady = false;

const containsMathSyntax = (markdown) => {
    const withoutCode = markdown
        .replace(/```[\s\S]*?```/g, '')
        .replace(/`[^`\n]*`/g, '');
    return /\$\$[\s\S]+?\$\$|\$(?!\$)[^$\r\n]+\$|\\\([\s\S]+?\\\)|\\\[[\s\S]+?\\\]/.test(withoutCode);
};

const ensureKatexExtension = () => {
    if (katexExtensionReady) return Promise.resolve();
    if (!katexExtensionPromise) {
        katexExtensionPromise = Promise.all([
            import('marked-katex-extension'),
            import('katex/dist/katex.min.css')
        ]).then(([{ default: markedKatex }]) => {
            marked.use(markedKatex({ throwOnError: false, output: 'html' }));
            katexExtensionReady = true;
        }).catch((error) => {
            katexExtensionPromise = null;
            throw error;
        });
    }
    return katexExtensionPromise;
};

// Configure GFM Extensions
marked.use(markedAlert());
marked.use(markedFootnote());
// Emoji shortcode syntax (:smile:) for the preview (Issue #45)
marked.use(markedEmoji(emojiMarkedOptions));

// Slugify + GFM-style duplicate uniquify for heading IDs / TOC
let allocateHeadingId = createHeadingIdAllocator();

// Track headings for TOC
let tocItems = [];

// Custom renderer for headings with anchor links
const renderer = new marked.Renderer();
renderer.heading = function (token) {
    const headingLevel = token.depth;
    // Strip markdown link syntax [text](url) → text for slug and aria-label
    const plainText = token.text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
    const slug = allocateHeadingId(plainText);
    // Render inline tokens so links/bold/etc. become HTML
    const renderedContent = this.parser.parseInline(token.tokens);

    // Store rendered HTML for TOC so it also shows clickable links
    tocItems.push({ text: renderedContent, level: headingLevel, slug });

    return `
            <h${headingLevel} id="${slug}" class="heading-anchor">
                ${renderedContent}
                <a href="#${slug}" class="anchor-link" aria-label="Link to ${escapeHtml(plainText)}">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                        <path d="M7.775 3.275a.75.75 0 001.06 1.06l1.25-1.25a2 2 0 112.83 2.83l-2.5 2.5a2 2 0 01-2.83 0 .75.75 0 00-1.06 1.06 3.5 3.5 0 004.95 0l2.5-2.5a3.5 3.5 0 00-4.95-4.95l-1.25 1.25zm-4.69 9.64a2 2 0 010-2.83l2.5-2.5a2 2 0 012.83 0 .75.75 0 001.06-1.06 3.5 3.5 0 00-4.95 0l-2.5 2.5a3.5 3.5 0 004.95 4.95l1.25-1.25a.75.75 0 00-1.06-1.06l-1.25 1.25a2 2 0 01-2.83 0z"/>
                    </svg>
                </a>
            </h${headingLevel}>
        `;
};

// Custom image renderer to support {width=X height=Y align=Z} attributes
renderer.image = function (token) {
    const src = token.href || '';
    const alt = token.text || '';
    const title = token.title || '';

    // The preview pass restores any persisted image state after rendering.
    let attrs = `src="${escapeHtml(src)}" alt="${escapeHtml(alt)}"`;
    if (title) {
        attrs += ` title="${escapeHtml(title)}"`;
    }

    return `<img ${attrs}>`;
};

marked.use({ renderer });

// Generate TOC HTML
const generateTOC = () => {
    if (tocItems.length === 0) return '';

    let tocHtml = '<nav class="toc-nav"><h4 class="toc-title">📑 Table of Contents</h4><ul class="toc-list">';
    tocItems.forEach((item) => {
        const indent = (item.level - 1) * 16;
        tocHtml += `<li class="toc-item toc-level-${item.level}" style="padding-left: ${indent}px;">
                <a href="#${item.slug}" class="toc-link">${sanitizePreviewHtml(item.text)}</a>
            </li>`;
    });
    tocHtml += '</ul></nav>';
    return tocHtml;
};

// Update TOC panel
const updateTOC = () => {
    const tocListPanel = document.getElementById('toc-list-panel');
    if (tocListPanel) {
        tocListPanel.innerHTML = generateTOC();
    }

    // Also update the left sidebar outline
    updateOutline();

    // Also update the right TOC sidebar
    updateRightTOC();
};

// Update Right TOC Sidebar (preview mode)
const updateRightTOC = () => {
    const tocList = document.getElementById('toc-list');
    const outputElement = document.querySelector('#output');

    if (!tocList || !outputElement) return;

    // Find all headings in the preview
    const headings = outputElement.querySelectorAll('h1, h2, h3, h4, h5, h6');

    // Clear existing items
    tocList.innerHTML = '';

    if (headings.length === 0) {
        tocList.innerHTML = '<li class="toc-empty">No headings found</li>';
        return;
    }

    headings.forEach((heading, index) => {
        const level = parseInt(heading.tagName.charAt(1));
        const text = heading.textContent.trim();
        const id = heading.id || `heading-${index}`;

        // Ensure heading has an ID for navigation
        if (!heading.id) heading.id = id;

        const li = document.createElement('li');
        li.className = `toc-item level-${level}`;

        const link = document.createElement('a');
        link.className = 'toc-link';
        link.textContent = text;
        link.href = `#${id}`;
        link.setAttribute('data-heading-id', id);

        link.addEventListener('click', (e) => {
            e.preventDefault();

            // Remove active from all items
            tocList.querySelectorAll('.toc-link').forEach(el => el.classList.remove('active'));
            link.classList.add('active');

            // Scroll to heading in preview
            heading.scrollIntoView({ behavior: 'smooth', block: 'start' });

            // Close TOC sidebar on mobile after clicking
            if (window.innerWidth <= 768) {
                const tocSidebar = document.querySelector('.toc-sidebar');
                const mobileOverlay = document.querySelector('#mobile-toc-overlay');
                if (tocSidebar) {
                    tocSidebar.classList.remove('visible');
                    tocSidebar.classList.add('hidden');
                }
                if (mobileOverlay) {
                    mobileOverlay.classList.remove('active');
                }
            }
        });

        li.appendChild(link);
        tocList.appendChild(li);
    });
};

// Update Document Outline (left sidebar)
const updateOutline = () => {
    const outlineList = document.getElementById('outline-list');
    const outlineEmpty = document.getElementById('outline-empty');
    const outputElement = document.querySelector('#output');

    if (!outlineList || !outputElement) return;

    // Find all headings in the preview
    const headings = outputElement.querySelectorAll('h1, h2, h3, h4, h5, h6');

    // Clear existing items
    outlineList.innerHTML = '';

    if (headings.length === 0) {
        // Show empty state
        if (outlineEmpty) outlineEmpty.style.display = 'flex';
        outlineList.style.display = 'none';
        return;
    }

    // Hide empty state, show list
    if (outlineEmpty) outlineEmpty.style.display = 'none';
    outlineList.style.display = 'block';

    headings.forEach((heading, index) => {
        const level = parseInt(heading.tagName.charAt(1));
        const text = heading.textContent.trim();
        const id = heading.id || `heading-${index}`;

        // Ensure heading has an ID for navigation
        if (!heading.id) heading.id = id;

        const li = document.createElement('li');
        const item = document.createElement('a');
        item.className = `outline-item level-${level}`;
        item.textContent = text;
        item.href = `#${id}`;
        item.setAttribute('data-heading-id', id);

        item.addEventListener('click', (e) => {
            e.preventDefault();

            // Remove active from all items
            outlineList.querySelectorAll('.outline-item').forEach(el => el.classList.remove('active'));
            item.classList.add('active');

            // Scroll to heading in preview
            heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });

        li.appendChild(item);
        outlineList.appendChild(li);
    });

    // Update scroll indicator
    updateOutlineScrollProgress();
};

// Update scroll progress in outline
const updateOutlineScrollProgress = () => {
    const previewWrapper = document.querySelector('#preview-wrapper');
    const progressBar = document.querySelector('.outline-scroll-indicator .scroll-progress');

    if (!previewWrapper || !progressBar) return;

    const scrollTop = previewWrapper.scrollTop;
    const scrollHeight = previewWrapper.scrollHeight - previewWrapper.clientHeight;
    const progress = scrollHeight > 0 ? (scrollTop / scrollHeight) * 100 : 0;

    progressBar.style.width = `${Math.min(100, progress)}%`;
};

// Update active item in outline based on scroll position
const updateActiveOutlineItem = () => {
    const previewElement = document.querySelector('#preview');
    const outlineList = document.getElementById('outline-list');
    const outputElement = document.querySelector('#output');

    if (!previewElement || !outlineList || !outputElement) return;

    const headings = outputElement.querySelectorAll('h1, h2, h3, h4, h5, h6');
    if (headings.length === 0) return;

    const _scrollTop = previewElement.scrollTop;
    const threshold = 100; // Offset from top

    let activeHeading = null;

    // Find the heading that's currently visible at the top
    headings.forEach(heading => {
        const rect = heading.getBoundingClientRect();
        const containerRect = previewElement.getBoundingClientRect();
        const relativeTop = rect.top - containerRect.top;

        if (relativeTop <= threshold) {
            activeHeading = heading;
        }
    });

    // Update active class in outline
    if (activeHeading) {
        outlineList.querySelectorAll('.outline-item').forEach(item => {
            item.classList.remove('active');
            if (item.getAttribute('data-heading-id') === activeHeading.id) {
                item.classList.add('active');
            }
        });
    }
};

const setupGoals = () => {
    const saved = Storehouse.getItem(localStorageNamespace, localStorageGoalsKey);
    if (saved) goalsData = saved;

    const btn = document.getElementById('goals-button');
    const modal = document.getElementById('goals-modal');
    const overlay = document.getElementById('goals-modal-overlay');
    const closeBtns = document.querySelectorAll('.close-goals');
    const saveBtn = document.getElementById('save-goals-btn');
    const input = document.getElementById('daily-goal-input');

    let goalsModalFocusTrap = null;

    const openModal = () => {
        modal.style.display = 'block';
        if (overlay) overlay.style.display = 'block';
        updateGoalProgress(editor?.getValue());
        goalsModalFocusTrap?.deactivate();
        goalsModalFocusTrap = createFocusTrap(modal, { onEscape: () => closeModal() });
        goalsModalFocusTrap.activate();
    };

    const closeModal = () => {
        goalsModalFocusTrap?.deactivate();
        goalsModalFocusTrap = null;
        modal.style.display = 'none';
        if (overlay) overlay.style.display = 'none';
    };

    if (input) {
        input.value = goalsData.dailyTarget;
        input.addEventListener('change', (e) => {
            goalsData.dailyTarget = parseInt(e.target.value) || 500;
            saveGoals();
            updateGoalProgress(editor?.getValue());
        });
    }

    if (btn) {
        btn.addEventListener('click', openModal);
    }

    // All close buttons
    closeBtns.forEach(closeBtn => {
        closeBtn.addEventListener('click', closeModal);
    });

    // Save button
    if (saveBtn) {
        saveBtn.addEventListener('click', () => {
            goalsData.dailyTarget = parseInt(input?.value) || 500;
            saveGoals();
            closeModal();
            showToast('Goals saved!', 'success');
        });
    }

    // Click overlay to close
    if (overlay) {
        overlay.addEventListener('click', closeModal);
    }

    // Listen for content changes
    editor?.onDidChangeModelContent(() => {
        updateGoalProgress(editor?.getValue());
    });
};

const updateGoalProgress = (content) => {
    // Phase 3.3: canonical word count — same stripped count as footer/toolbar.
    const wordCount = extractMarkdownStats(content || '').words;

    const progressBar = document.getElementById('goal-progress-bar');
    const goalText = document.getElementById('goal-text');
    const streakDisplay = document.getElementById('streak-count');

    if (progressBar && goalText) {
        const percentage = Math.min((wordCount / goalsData.dailyTarget) * 100, 100);
        progressBar.style.width = percentage + '%';
        goalText.textContent = `${wordCount} / ${goalsData.dailyTarget} words`;

        if (percentage >= 100) {
            progressBar.style.backgroundColor = 'gold';
            // Trigger check
            const today = new Date().toDateString();
            if (goalsData.lastGoalDate !== today) {
                checkDailyGoal(wordCount);
            }
        } else {
            progressBar.style.backgroundColor = 'var(--success-color)';
        }
    }

    if (streakDisplay) {
        streakDisplay.textContent = goalsData.streak;
    }
};

const checkDailyGoal = (count) => {
    const today = new Date().toDateString();

    if (goalsData.lastGoalDate !== today && count >= goalsData.dailyTarget) {
        goalsData.streak++;
        goalsData.lastGoalDate = today;
        goalsData.history[today] = count;
        saveGoals();
        showToast('🎉 Daily Goal Reached!', 'success');
    }
};

const saveGoals = () => {
    const expiredAt = new Date(2099, 1, 1);
    Storehouse.setItem(localStorageNamespace, localStorageGoalsKey, goalsData, expiredAt);
};

// ----- Linter System -----
let linterDebounceTimer;

const setupLinter = () => {
    const lintBtn = document.getElementById('lint-button');
    const lintPanel = document.getElementById('lint-panel');
    const closeBtn = document.querySelector('.close-lint');

    const openPanel = () => {
        lintPanel.classList.remove('hidden');
        lintBtn?.classList.add('active');
        runLinter();
    };

    const closePanel = () => {
        lintPanel.classList.add('hidden');
        lintBtn?.classList.remove('active');
    };

    if (lintBtn && lintPanel) {
        lintBtn.addEventListener('click', () => {
            const isHidden = lintPanel.classList.contains('hidden');
            if (isHidden) {
                openPanel();
            } else {
                closePanel();
            }
        });
    }

    if (closeBtn) {
        closeBtn.addEventListener('click', closePanel);
    }

    // Run linter on change (debounced)
    editor?.onDidChangeModelContent(() => {
        clearTimeout(linterDebounceTimer);
        linterDebounceTimer = setTimeout(() => {
            // Only run if panel is visible
            if (lintPanel && !lintPanel.classList.contains('hidden')) {
                runLinter();
            }
        }, 1000);
    });
};

// Simple browser-based markdown linter
const runLinter = () => {
    const content = blankFrontMatterLines(editor?.getValue() ?? '') ?? '';
    const lines = content.split('\n');
    const issues = [];

    lines.forEach((line, index) => {
        const lineNumber = index + 1;

        // Check for trailing spaces (MD009)
        if (line.match(/\s+$/) && !line.match(/\s{2}$/)) {
            issues.push({
                lineNumber,
                ruleNames: ['MD009', 'no-trailing-spaces'],
                errorDescription: 'Trailing spaces'
            });
        }

        // Check for multiple blank lines (MD012)
        if (index > 0 && line === '' && lines[index - 1] === '') {
            issues.push({
                lineNumber,
                ruleNames: ['MD012', 'no-multiple-blanks'],
                errorDescription: 'Multiple consecutive blank lines'
            });
        }

        // Check for hard tabs (MD010)
        if (line.includes('\t')) {
            issues.push({
                lineNumber,
                ruleNames: ['MD010', 'no-hard-tabs'],
                errorDescription: 'Hard tabs found'
            });
        }

        // Check for missing space after header (MD018)
        if (line.match(/^#+[^#\s]/)) {
            issues.push({
                lineNumber,
                ruleNames: ['MD018', 'no-missing-space-atx'],
                errorDescription: 'No space after hash in header'
            });
        }

        // Check for multiple spaces after header hash (MD019)
        if (line.match(/^#+\s{2,}/)) {
            issues.push({
                lineNumber,
                ruleNames: ['MD019', 'no-multiple-space-atx'],
                errorDescription: 'Multiple spaces after hash in header'
            });
        }

        // Check for missing blank line before header (MD022)
        if (line.match(/^#{1,6}\s/) && index > 0 && lines[index - 1].trim() !== '') {
            issues.push({
                lineNumber,
                ruleNames: ['MD022', 'blanks-around-headings'],
                errorDescription: 'Headers should be surrounded by blank lines'
            });
        }
    });

    updateLintUI(issues);
    updateEditorMarkers(issues);
};

const updateLintUI = (issues) => {
    const list = document.getElementById('lint-list');
    const btn = document.getElementById('lint-button');
    if (!list) return;
    list.innerHTML = '';

    // Remove existing badge
    if (btn) {
        const existingBadge = btn.querySelector('.badge');
        if (existingBadge) existingBadge.remove();
    }

    if (issues.length === 0) {
        list.innerHTML = '<div style="padding:16px; color:var(--accent-success); text-align:center;"><svg width="20" height="20" style="margin-bottom:8px; display:block; margin:0 auto 8px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>No issues found!</div>';
    } else {
        // Add badge to button
        if (btn) {
            const badge = document.createElement('span');
            badge.className = 'badge';
            badge.textContent = issues.length > 99 ? '99+' : issues.length;
            btn.appendChild(badge);
        }

        issues.forEach(issue => {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'lint-item';
            item.innerHTML = `
                    <span class="lint-line">L${issue.lineNumber}</span>
                    <span class="lint-msg">${escapeHtml(issue.ruleNames[1] || issue.ruleNames[0])}: ${escapeHtml(issue.errorDescription)}</span>
                `;
            item.addEventListener('click', () => {
                editor?.revealLineInCenter(issue.lineNumber);
                editor?.setPosition({ lineNumber: issue.lineNumber, column: 1 });
                editor?.focus();
            });
            list.appendChild(item);
        });
    }
};

const updateEditorMarkers = (issues) => {
    if (!monaco) return;
    const markers = issues.map(issue => ({
        severity: monaco.MarkerSeverity.Warning,
        message: issue.errorDescription,
        startLineNumber: issue.lineNumber,
        startColumn: 1,
        endLineNumber: issue.lineNumber,
        endColumn: 1000
    }));
    monaco.editor?.setModelMarkers(editor?.getModel(), "markdownlint", markers);
};

// ----- Search System -----
let currentSearchQuery = '';
let editorSearchDecorations = []; // Track Monaco editor search decorations
let currentMatchIndex = -1; // Track which match is currently selected
let allMatches = []; // Array of all match elements

const getEditorSearchMatches = () => {
    const model = editor?.getModel();
    if (!model || !currentSearchQuery) return [];
    return model.findMatches(currentSearchQuery, false, false, false, null, true);
};

let openSearchOverlay = (_opts) => {};

const setupSearch = () => {
    const searchBtn = document.getElementById('search-btn');
    const searchOverlay = document.getElementById('search-overlay');
    const searchInput = document.getElementById('search-input');
    const searchClose = document.getElementById('search-close');
    const searchPrev = document.getElementById('search-prev');
    const searchNext = document.getElementById('search-next');
    const matchCountEl = document.getElementById('search-match-count');
    const replaceRow = document.getElementById('search-replace-row');
    const replaceInput = document.getElementById('replace-input');
    const replaceOneBtn = document.getElementById('replace-one-btn');
    const replaceAllBtn = document.getElementById('replace-all-btn');

    if (!searchBtn || !searchOverlay || !searchInput) {
        console.warn('Search elements not found');
        return;
    }

    const setReplaceMode = (enabled) => {
        if (replaceRow) replaceRow.classList.toggle('hidden', !enabled);
        searchOverlay.setAttribute('aria-label', enabled ? 'Find and replace in document' : 'Search in document');
    };

    openSearchOverlay = ({ replace = false } = {}) => {
        searchOverlay.classList.remove('hidden');
        setReplaceMode(replace);
        searchInput.focus();
        searchInput.select();
    };

    // Toggle search overlay on button click - always use custom overlay for both panes
    searchBtn.addEventListener('click', () => {
        const isOpen = !searchOverlay.classList.contains('hidden');
        const replaceVisible = replaceRow && !replaceRow.classList.contains('hidden');
        if (isOpen && !replaceVisible) {
            clearSearch();
            return;
        }
        openSearchOverlay({ replace: false });
    });

    // Close search overlay
    if (searchClose) {
        searchClose.addEventListener('click', () => {
            clearSearch();
        });
    }

    const clearSearch = () => {
        searchOverlay.classList.add('hidden');
        setReplaceMode(false);
        currentSearchQuery = '';
        searchInput.value = '';
        if (replaceInput) replaceInput.value = '';
        currentMatchIndex = -1;
        allMatches = [];
        if (matchCountEl) matchCountEl.textContent = '';
        // Clear editor decorations
        editorSearchDecorations = editor?.deltaDecorations(editorSearchDecorations, []);
        debouncedConvert(editor?.getValue()); // Re-render without highlights (debounced for performance)
    };

    const syncSearchQueryFromInput = () => {
        currentSearchQuery = searchInput.value || '';
    };

    const replaceCurrentOccurrence = () => {
        syncSearchQueryFromInput();
        if (!editor || !currentSearchQuery) {
            showToast('Enter text to find first', 'info', 1500);
            return;
        }
        const matches = getEditorSearchMatches();
        if (matches.length === 0) {
            showToast('No matches to replace', 'info', 1500);
            return;
        }
        const idx = Math.min(Math.max(currentMatchIndex, 0), matches.length - 1);
        const match = matches[idx];
        const replacement = replaceInput ? replaceInput.value : '';
        isProgrammaticChange = true;
        try {
            editor.executeEdits('find-replace', [{ range: match.range, text: replacement }]);
            isShowingWelcome = false;
        } finally {
            isProgrammaticChange = false;
        }
        editor.setPosition({
            lineNumber: match.range.startLineNumber,
            column: match.range.startColumn + replacement.length
        });
        editor.revealLineInCenter(match.range.startLineNumber);
        debouncedConvert(editor.getValue());
        highlightEditorMatches();
        updateMatchCount();
    };

    const replaceAllOccurrences = () => {
        syncSearchQueryFromInput();
        if (!editor || !currentSearchQuery) {
            showToast('Enter text to find first', 'info', 1500);
            return;
        }
        const matches = getEditorSearchMatches();
        if (matches.length === 0) {
            showToast('No matches to replace', 'info', 1500);
            return;
        }
        const replacement = replaceInput ? replaceInput.value : '';
        const count = matches.length;
        const edits = matches.slice().reverse().map((match) => ({ range: match.range, text: replacement }));
        isProgrammaticChange = true;
        try {
            editor.executeEdits('find-replace-all', edits);
            isShowingWelcome = false;
        } finally {
            isProgrammaticChange = false;
        }
        showToast(`Replaced ${count} ${count === 1 ? 'match' : 'matches'}`, 'success', 1800);
        debouncedConvert(editor.getValue());
        highlightEditorMatches();
        updateMatchCount();
    };

    if (replaceOneBtn) {
        replaceOneBtn.addEventListener('click', replaceCurrentOccurrence);
    }
    if (replaceAllBtn) {
        replaceAllBtn.addEventListener('click', replaceAllOccurrences);
    }
    if (replaceInput) {
        replaceInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                replaceAllOccurrences();
            } else if (e.key === 'Enter') {
                e.preventDefault();
                replaceCurrentOccurrence();
            } else if (e.key === 'Escape') {
                clearSearch();
            }
        });
    }

    // Handle search input
    searchInput.addEventListener('input', (e) => {
        currentSearchQuery = e.target.value;
        currentMatchIndex = -1; // Reset to first match when search term changes
        debouncedConvert(editor?.getValue());
        highlightEditorMatches();
        updateMatchCount();
    });

    // Handle Enter key to find next
    searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            clearSearch();
        }
        if (e.key === 'Enter') {
            goToNextMatch();
        }
    });

    // Navigation button handlers
    if (searchPrev) {
        searchPrev.addEventListener('click', () => {
            goToPreviousMatch();
        });
    }

    if (searchNext) {
        searchNext.addEventListener('click', () => {
            goToNextMatch();
        });
    }

    // Keyboard navigation for up/down arrows (when search overlay is visible)
    trackedAddEventListener(document, 'keydown', (e) => {
        // Only navigate if search overlay is visible
        if (searchOverlay.classList.contains('hidden')) return;
        if (e.target === replaceInput) return;

        if (e.key === 'ArrowUp') {
            e.preventDefault();
            goToPreviousMatch();
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            goToNextMatch();
        }
    });

    // Keyboard shortcut Ctrl+F - open custom search overlay
    trackedAddEventListener(document, 'keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
            e.preventDefault();
            openSearchOverlay({ replace: false });
        }
    });
};

// Highlight matches in Monaco editor using decorations
const highlightEditorMatches = () => {
    if (!editor) return;
    if (!currentSearchQuery) {
        editorSearchDecorations = editor?.deltaDecorations(editorSearchDecorations, []);
        return;
    }

    const model = editor?.getModel();
    if (!model) return;

    const matches = model.findMatches(currentSearchQuery, false, false, false, null, true);
    const decorations = matches.map(match => ({
        range: match.range,
        options: {
            className: 'editor-search-highlight',
            overviewRuler: { color: '#fbbf24', position: 1 }
        }
    }));

    editorSearchDecorations = editor?.deltaDecorations(editorSearchDecorations, decorations);
};

// Get all current match elements
const getMatchElements = () => {
    return Array.from(document.querySelectorAll('#output .search-highlight'));
};

// Navigate to a specific match index
const navigateToMatch = (index) => {
    allMatches = getMatchElements();
    if (allMatches.length === 0) return;
    
    // Ensure index is within bounds
    index = Math.max(0, Math.min(index, allMatches.length - 1));
    
    // Remove current highlight from old match
    allMatches.forEach((match, i) => {
        if (i === currentMatchIndex) {
            match.classList.remove('current');
        }
    });
    
    // Add current highlight to new match
    currentMatchIndex = index;
    if (allMatches[currentMatchIndex]) {
        allMatches[currentMatchIndex].classList.add('current');
        // Auto-scroll to current match
        allMatches[currentMatchIndex].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    
    updateMatchCount();
    updateNavigationUI();
};

// Navigate to next match
const goToNextMatch = () => {
    allMatches = getMatchElements();
    if (allMatches.length === 0) return;
    
    let nextIndex = currentMatchIndex + 1;
    // Wrap around to first match
    if (nextIndex >= allMatches.length) {
        nextIndex = 0;
    }
    
    navigateToMatch(nextIndex);
};

// Navigate to previous match
const goToPreviousMatch = () => {
    allMatches = getMatchElements();
    if (allMatches.length === 0) return;
    
    let prevIndex = currentMatchIndex - 1;
    // Wrap around to last match
    if (prevIndex < 0) {
        prevIndex = allMatches.length - 1;
    }
    
    navigateToMatch(prevIndex);
};

// Update navigation button states and counter display
const updateNavigationUI = () => {
    const searchPrev = document.getElementById('search-prev');
    const searchNext = document.getElementById('search-next');
    const matchCountEl = document.getElementById('search-match-count');
    
    allMatches = getMatchElements();
    const totalMatches = allMatches.length;
    const hasMatches = totalMatches > 0;
    
    // Update button disabled states
    if (searchPrev) searchPrev.disabled = !hasMatches;
    if (searchNext) searchNext.disabled = !hasMatches;
    
    // Update counter display with "X of Y" format
    if (matchCountEl) {
        if (hasMatches) {
            const displayIndex = currentMatchIndex >= 0 ? currentMatchIndex + 1 : 1;
            matchCountEl.textContent = `${displayIndex} of ${totalMatches}`;
        } else {
            matchCountEl.textContent = 'No matches';
        }
    }
};

// Update match count display
const updateMatchCount = () => {
    const matchCountEl = document.getElementById('search-match-count');
    if (!matchCountEl) return;

    if (!currentSearchQuery) {
        matchCountEl.textContent = '';
        return;
    }

    // Count preview matches
    const previewMatches = document.querySelectorAll('.search-highlight').length;
    // Count editor matches
    const model = editor?.getModel();
    const editorMatches = model ? model.findMatches(currentSearchQuery, false, false, false, null, true).length : 0;
    const totalMatches = Math.max(previewMatches, editorMatches);

    // Initialize with first match if matches exist and no match selected
    if (totalMatches > 0 && currentMatchIndex < 0) {
        navigateToMatch(0);
    } else if (totalMatches === 0) {
        currentMatchIndex = -1;
        updateNavigationUI();
    }
};

const highlightText = () => {
    if (!currentSearchQuery) return;
    // Skip highlight when preview pane is hidden (code-only mode)
    if (getCurrentViewMode() === 'code') return;
    const root = document.querySelector('#output');
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);

    nodes.forEach(node => {
        const text = node.nodeValue;
        if (text.toLowerCase().includes(currentSearchQuery.toLowerCase())) {
            const fragment = document.createDocumentFragment();
            let lastIdx = 0;
            const regex = new RegExp(currentSearchQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');

            text.replace(regex, (match, idx) => {
                fragment.appendChild(document.createTextNode(text.substring(lastIdx, idx)));
                const mark = document.createElement('mark');
                mark.className = 'search-highlight';
                mark.textContent = match;
                fragment.appendChild(mark);
                lastIdx = idx + match.length;
                return match;
            });
            fragment.appendChild(document.createTextNode(text.substring(lastIdx)));
            node.parentNode.replaceChild(fragment, node);
        }
    });
};

// Convert generation token — drops stale RAF/deferred work when typing continues
let _convertToken = 0;
let initialPreviewMarkdown = null;

/**
 * Walk markdown and return start line (1-based) + type for each top-level block.
 * Used to assign accurate data-source-line values (not just heading interpolation).
 * @param {string} markdown
 * @returns {{ line: number, type: string }[]}
 */
function extractMarkdownBlockStarts(markdown) {
    const lines = String(markdown || '').split('\n');
    const blocks = [];
    let i = 0;

    const isBlank = (line) => !String(line || '').trim();
    const isHeading = (line) => /^#{1,6}\s+/.test(line);
    const isFence = (line) => /^```/.test(line);
    const isTable = (line) => /^\s*\|/.test(line);
    const isHr = (line) => /^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
    const isList = (line) => /^\s*(?:[-*+]|\d+\.)\s+/.test(line);
    const isQuote = (line) => /^>\s?/.test(line);
    const isDetailsOpen = (line) => /^<details\b/i.test(line.trim());

    while (i < lines.length) {
        const line = lines[i];
        if (isBlank(line)) {
            i++;
            continue;
        }

        if (isHeading(line)) {
            blocks.push({ line: i + 1, type: 'heading' });
            i++;
            continue;
        }

        if (isFence(line)) {
            blocks.push({ line: i + 1, type: 'code' });
            i++;
            while (i < lines.length && !isFence(lines[i])) i++;
            if (i < lines.length) i++;
            continue;
        }

        if (isHr(line)) {
            blocks.push({ line: i + 1, type: 'hr' });
            i++;
            continue;
        }

        if (isTable(line)) {
            blocks.push({ line: i + 1, type: 'table' });
            while (i < lines.length && (isTable(lines[i]) || isBlank(lines[i]))) {
                if (isBlank(lines[i])) {
                    let j = i + 1;
                    while (j < lines.length && isBlank(lines[j])) j++;
                    if (j >= lines.length || !isTable(lines[j])) break;
                }
                i++;
            }
            continue;
        }

        if (isList(line)) {
            blocks.push({ line: i + 1, type: 'list' });
            while (i < lines.length) {
                if (isBlank(lines[i])) {
                    let j = i + 1;
                    while (j < lines.length && isBlank(lines[j])) j++;
                    if (j >= lines.length || (!isList(lines[j]) && !/^\s{2,}\S/.test(lines[j]))) break;
                    i = j;
                    continue;
                }
                if (isList(lines[i]) || /^\s{2,}\S/.test(lines[i])) {
                    i++;
                    continue;
                }
                break;
            }
            continue;
        }

        if (isQuote(line)) {
            blocks.push({ line: i + 1, type: 'quote' });
            while (i < lines.length && (isQuote(lines[i]) || isBlank(lines[i]))) {
                if (isBlank(lines[i])) {
                    let j = i + 1;
                    while (j < lines.length && isBlank(lines[j])) j++;
                    if (j >= lines.length || !isQuote(lines[j])) break;
                }
                i++;
            }
            continue;
        }

        if (isDetailsOpen(line)) {
            blocks.push({ line: i + 1, type: 'details' });
            while (i < lines.length && !/<\/details>/i.test(lines[i])) i++;
            if (i < lines.length) i++;
            continue;
        }

        blocks.push({ line: i + 1, type: 'paragraph' });
        i++;
        while (i < lines.length && !isBlank(lines[i])) {
            if (
                isHeading(lines[i]) ||
                isFence(lines[i]) ||
                isHr(lines[i]) ||
                isTable(lines[i]) ||
                isList(lines[i]) ||
                isQuote(lines[i]) ||
                isDetailsOpen(lines[i])
            ) {
                break;
            }
            i++;
        }
    }

    return blocks;
}

function blockTypeFromElement(el) {
    const tag = el.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'pre' || el.matches?.('.mermaid, .mermaid-diagram, .mermaid-error')) return 'code';
    if (tag === 'table') return 'table';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'blockquote') return 'quote';
    if (tag === 'hr') return 'hr';
    if (tag === 'details') return 'details';
    return 'paragraph';
}

/** Block "family" of a rendered top-level element, in the scanner's vocabulary. */
function elementBlockScanType(el) {
    const tag = el.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'pre' || el.matches?.('.mermaid, .mermaid-diagram, .mermaid-error')) return 'code';
    if (tag === 'table') return 'table';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'blockquote' || el.classList?.contains('markdown-alert')) return 'quote';
    if (tag === 'hr') return 'hr';
    if (tag === 'details') return 'details';
    return 'paragraph';
}

/**
 * Annotate preview block elements with data-source-line attributes.
 * Prefer exact heading IDs, then sequential markdown-block matching so
 * tables/paragraphs get real start lines (fixes section misalignment).
 * (Issue #39)
 */
function annotateSourceLines(outputElement, markdown) {
    if (!outputElement || !markdown) return;

    const lines = markdown.split('\n');
    const mdBlocks = extractMarkdownBlockStarts(markdown);

    const headingLineMap = new Map();
    for (let i = 0; i < lines.length; i++) {
        const match = /^(#{1,6})\s+(.+)$/.exec(lines[i]);
        if (!match) continue;
        const plainText = match[2]
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/[*_`~]/g, '')
            .trim();
        const slug = plainText.toLowerCase()
            .replace(/[^\w\s-]/g, '')
            .replace(/[\s_-]+/g, '-')
            .replace(/^-+|-+$/g, '');
        if (slug && !headingLineMap.has(slug)) {
            headingLineMap.set(slug, i + 1);
        }
    }

    const allBlocks = Array.from(outputElement.querySelectorAll(
        'h1, h2, h3, h4, h5, h6, pre, p, table, ul, ol, blockquote, hr, div.mermaid, details, .preview-video'
    )).filter((el) => {
        if ((el.tagName === 'UL' || el.tagName === 'OL') && el.parentElement?.closest('li')) {
            return false;
        }
        return true;
    });

    outputElement.querySelectorAll('[data-source-line]').forEach((el) => {
        el.removeAttribute('data-source-line');
    });

    allBlocks.forEach((el) => {
        const tag = el.tagName.toLowerCase();
        if (/^h[1-6]$/.test(tag) && el.id && headingLineMap.has(el.id)) {
            el.setAttribute('data-source-line', String(headingLineMap.get(el.id)));
        }
    });

    // Primary pass: pair each top-level rendered block with its scanned source
    // block so the source line is precise instead of estimated from geometry.
    // This is what keeps Document Mode write-back on the right range.
    // Anything unmatched falls through to the sequential + geometry passes.
    let scanCursor = 0;
    Array.from(outputElement.children).forEach((el) => {
        if (el.hasAttribute('data-source-line')) return;
        const want = elementBlockScanType(el);
        for (let j = scanCursor; j < mdBlocks.length; j++) {
            if (mdBlocks[j].type === want) {
                el.setAttribute('data-source-line', String(mdBlocks[j].line));
                scanCursor = j + 1;
                return;
            }
        }
    });

    let mdIndex = 0;
    for (const el of allBlocks) {
        if (el.hasAttribute('data-source-line')) {
            const line = parseInt(el.getAttribute('data-source-line'), 10);
            while (mdIndex < mdBlocks.length && mdBlocks[mdIndex].line < line) mdIndex++;
            if (mdIndex < mdBlocks.length && mdBlocks[mdIndex].line === line) mdIndex++;
            continue;
        }

        const want = blockTypeFromElement(el);
        let found = -1;
        for (let j = mdIndex; j < mdBlocks.length; j++) {
            const t = mdBlocks[j].type;
            if (t === want) {
                found = j;
                break;
            }
            if (t === 'heading' && want !== 'heading') break;
        }

        if (found === -1 && mdIndex < mdBlocks.length) {
            const t = mdBlocks[mdIndex].type;
            if (want === 'paragraph' && t === 'paragraph') found = mdIndex;
        }

        if (found !== -1) {
            el.setAttribute('data-source-line', String(mdBlocks[found].line));
            mdIndex = found + 1;
        }
    }

    const known = [];
    allBlocks.forEach((el) => {
        if (el.hasAttribute('data-source-line')) {
            known.push({
                el,
                line: parseInt(el.getAttribute('data-source-line'), 10)
            });
        }
    });
    known.sort((a, b) => a.line - b.line);

    allBlocks.forEach((el) => {
        if (el.hasAttribute('data-source-line')) return;

        const elTop = el.getBoundingClientRect().top;
        let beforeAnchor = null;
        let afterAnchor = null;
        for (const anchor of known) {
            const anchorTop = anchor.el.getBoundingClientRect().top;
            if (anchorTop <= elTop + 1) beforeAnchor = anchor;
            else {
                afterAnchor = anchor;
                break;
            }
        }

        let estimatedLine = 1;
        if (beforeAnchor && afterAnchor) {
            const beforeTop = beforeAnchor.el.getBoundingClientRect().top;
            const afterTop = afterAnchor.el.getBoundingClientRect().top;
            const ratio = afterTop > beforeTop
                ? (elTop - beforeTop) / (afterTop - beforeTop)
                : 0.5;
            estimatedLine = Math.round(
                beforeAnchor.line + ratio * (afterAnchor.line - beforeAnchor.line)
            );
        } else if (beforeAnchor) {
            estimatedLine = beforeAnchor.line + 1;
        }

        el.setAttribute('data-source-line', String(Math.max(1, estimatedLine)));
    });
}

/**
 * Replace Mermaid's bomb/"Syntax error in text" SVG with a compact note so
 * invalid diagrams fail locally without looking like a document crash.
 * @param {HTMLElement} root
 */
const normalizeMermaidPreviewErrors = (root) => {
    if (!root) return;
    root.querySelectorAll('.mermaid').forEach((node) => {
        const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (!/Syntax error in text/i.test(text) && !/Parse error on line/i.test(text)) {
            return;
        }
        const note = document.createElement('div');
        note.className = 'mermaid-error';
        note.setAttribute('role', 'status');
        note.textContent = 'Mermaid diagram could not be rendered (syntax error). The rest of the document is unaffected.';
        node.replaceWith(note);
    });
};

// Render markdown text as html
// The text renderer stays synchronous; KaTeX is loaded only when math is present.
// DOM writes and secondary UI work still happen in requestAnimationFrame below.
const convert = async (markdown) => {
    const token = ++_convertToken;

    // Reset TOC items and heading-id allocator each render (GFM uniquify)
    tocItems = [];
    allocateHeadingId = createHeadingIdAllocator();

    // Resolve image store references to actual data URLs before rendering
    const resolvedMarkdown = resolveImageReferences(markdown, true);

    // Strip persisted image attributes before rendering to prevent raw metadata from showing in preview
    let renderableMarkdown = resolvedMarkdown.replace(/(!\[[^\]]*\]\([^)]+\))\s*\{[^}]*\}/g, '$1');
    renderableMarkdown = stripVideoAttributeBlocks(renderableMarkdown);

    const parsedFrontMatter = currentSettings.preview.frontMatterCard !== false
        ? parseFrontMatter(renderableMarkdown)
        : null;
    const frontMatterCardHtml = parsedFrontMatter
        ? renderFrontMatterCard(parsedFrontMatter.frontMatter)
        : '';
    if (parsedFrontMatter) renderableMarkdown = blankFrontMatterLines(renderableMarkdown);

    // Document Mode needs the original markdown (with attrs) for serialization.
    // Preview Mode uses renderableMarkdown (attrs stripped) for clean rendering.
    const documentModeMarkdown = resolvedMarkdown;

    if (shouldRenderKatex(currentSettings) && containsMathSyntax(renderableMarkdown)) {
        try {
            await ensureKatexExtension();
        } catch (error) {
            console.error('KaTeX could not be loaded; leaving math source visible:', error);
        }
        if (token !== _convertToken) return;
    }

    const html = marked.parse(renderableMarkdown);
    const localBlobImageUrls = [...collectReferencedImageIds([markdown])]
        .map((id) => imageStoreGet(id))
        .filter((url) => typeof url === 'string' && url.startsWith('blob:'));
    const sanitized = sanitizePreviewHtml(html, { LOCAL_BLOB_IMAGE_URLS: localBlobImageUrls });

    // Paint preview on next frame so the editor stays responsive after debounce
    requestAnimationFrame(() => {
        if (token !== _convertToken) return;

        const outputElement = document.querySelector('#output');
        if (!outputElement) return;

        // Capture the CURRENT live <video> nodes so a re-render of the SAME player
        // (user typing elsewhere) reuses the already-loaded element instead of
        // building a fresh one. Re-inserting the live node means NO network
        // re-fetch and NO player flicker on every keystroke.
        //
        // Key strategy (works for both <video> direct-URL/GitHub-attachment AND
        // <iframe> YouTube/Vimeo): data-source-line is the primary key (stable
        // when typing doesn't add/remove lines before the player). data-video-url
        // (the *original* markdown URL the user wrote, NOT the provider's embed URL)
        // is the fallback so a line-shift doesn't kill reuse. The iframe's own src
        // is also stored (provider embed URL) as a last-resort key.
        const reuseVideoElements = new Map();
        const captureMedia = (media, getLine) => {
            const line = getLine(media);
            const wrap = media.closest?.('.preview-video');
            const originalUrl = wrap?.dataset?.videoUrl || media.dataset?.videoUrl || null;
            const embedSrc = media.getAttribute('src') || null;
            if (line && !reuseVideoElements.has(line)) reuseVideoElements.set(line, media);
            if (originalUrl && !reuseVideoElements.has(originalUrl)) reuseVideoElements.set(originalUrl, media);
            if (embedSrc && !reuseVideoElements.has(embedSrc)) reuseVideoElements.set(embedSrc, media);
        };
        outputElement.querySelectorAll('.preview-video video').forEach((v) => {
            captureMedia(v, (m) => m.parentElement?.dataset?.sourceLine || m.closest?.('.preview-video')?.dataset?.sourceLine);
        });
        // Also capture live <iframe> nodes (YouTube / Vimeo embeds). The wrapper
        // DIV.preview-video--embed carries both data-source-line AND data-video-url
        // (the *original* markdown URL), which is what tryReplaceWithVideo passes
        // back as `url`. Keying off data-video-url means the URL fallback key
        // matches the lookup key in tryReplaceWithVideo.
        outputElement.querySelectorAll('.preview-video iframe').forEach((f) => {
            const wrap = f.closest?.('.preview-video');
            captureMedia(f, () => wrap?.dataset?.sourceLine);
        });

        outputElement.innerHTML = frontMatterCardHtml + sanitized;

        // Feature 2: Custom CSS injection
        injectCustomCss(outputElement);

        // Gate KaTeX rendering: strip katex-rendered HTML when the setting is off.
        // markedKatex is registered globally, so we remove its output from the
        // preview DOM instead of unregistering the extension.
        if (!shouldRenderKatex(currentSettings)) {
            outputElement.querySelectorAll('.katex, .katex-display').forEach((el) => {
                el.remove();
            });
        }

        normalizeCodeLanguageClasses(outputElement);

        // Issue #39: Annotate preview elements with data-source-line
        // so scroll-sync can map editor lines to preview elements accurately
        annotateSourceLines(outputElement, renderableMarkdown);

        // Issue #24 Fix: Process images to prevent broken image layout shift
        processPreviewImages(outputElement);

        // Issue #40: Embed video URLs / GitHub video attachments / YouTube-Vimeo
        // Parse attrs from the original markdown (renderableMarkdown has blocks stripped).
        const videoMode = currentSettings?.preview?.videoMode || 'smart';
        processPreviewVideos(
            outputElement,
            videoMode,
            parseVideoAttributesFromMarkdown(documentModeMarkdown || markdown || ''),
            reuseVideoElements
        );

        // Issue #40 UX: labeled video links stay as links — offer one-click “Show as video”
        enhanceLabeledVideoLinks(outputElement, {
            videoMode,
            getMarkdown: () => editor?.getValue() || '',
            onMarkdownChange: applyMarkdownFromPreviewEdit,
            showToast
        });

        // Re-apply media/layout controls and contenteditable state after every preview render.
        videoControlsController?.refresh(outputElement);
        imageControlsController?.refresh(outputElement);
        livePreviewEditController?.refresh(outputElement);

        // External links / media URLs open in a new tab (keep #anchors in-page).
        ensurePreviewLinksOpenInNewTab(outputElement);

        // Defer Mermaid / TOC / highlights so first paint isn't blocked
        requestAnimationFrame(() => {
            if (token !== _convertToken) return;

            const mermaidBlocks = shouldRenderMermaid(currentSettings)
                ? outputElement.querySelectorAll('pre code.language-mermaid')
                : [];
            if (mermaidBlocks.length > 0) {
                mermaidBlocks.forEach(block => {
                    const pre = block.parentElement;
                    const code = block.textContent;
                    const div = document.createElement('div');
                    div.className = 'mermaid';
                    div.setAttribute('role', 'img');
                    div.setAttribute('aria-label', 'Diagram');
                    div.textContent = code;
                    // Keep the diagram source so a full serialize can rebuild the
                    // fence instead of dumping rendered SVG/CSS into Markdown.
                    div.dataset.mermaidCode = code;
                    pre.replaceWith(div);
                });

                loadMermaid().then(renderer => {
                    if (token !== _convertToken) return;
                    return renderer.run({ nodes: outputElement.querySelectorAll('.mermaid') });
                }).then(() => {
                    if (token !== _convertToken) return;
                    normalizeMermaidPreviewErrors(outputElement);
                    annotateSourceLines(outputElement, renderableMarkdown);
                    scrollSync.scheduleRebuildAnchors();
                }).catch(() => {
                    if (token !== _convertToken) return;
                    normalizeMermaidPreviewErrors(outputElement);
                    scrollSync.scheduleRebuildAnchors();
                });
            }

            addCodeCopyButtons();

            // Yield once more before TOC/search highlight traversal
            setTimeout(() => {
                if (token !== _convertToken) return;
                updateTOC();
                highlightText();
                updateNavigationUI();
                // Issue #39: rebuild editor↔preview line anchors after render
                scrollSync.scheduleRebuildAnchors();
            }, 0);
        });
    });
};

// Create debounced version of convert for performance (300ms delay)
// This prevents blocking the main thread on every keystroke
const debouncedConvert = debounce((markdown) => {
    convert(markdown);
}, 300);

const updatePreview = () => {
    if (!editor) return;
    convert(editor?.getValue());
};

const injectCustomCss = (outputElement) => {
    const css = localStorage.getItem('markups_custom_css');
    let style = outputElement.querySelector('#markups-user-css');
    if (!css) {
        if (style) style.remove();
        return;
    }
    if (!style) {
        style = document.createElement('style');
        style.id = 'markups-user-css';
        outputElement.appendChild(style);
    }
    style.textContent = css;
};

const applyMarkdownFromPreviewEdit = (markdown) => {
    if (!editor || typeof markdown !== 'string' || markdown === editor?.getValue()) return;

    const model = editor.getModel?.();
    isApplyingPreviewEdit = true;

    try {
        if (model && typeof model.getFullModelRange === 'function') {
            editor.pushUndoStop?.();
            editor?.executeEdits('live-preview-edit', [{
                range: model.getFullModelRange(),
                text: markdown,
                forceMoveMarkers: true
            }]);
            editor.pushUndoStop?.();
        } else {
            editor?.setValue(markdown);
        }
    } finally {
        isApplyingPreviewEdit = false;
    }

    hasEdited = true;
    setHasEdited(true);
    updateStats(markdown);
};

const setupLivePreviewEdit = () => {
    livePreviewEditController = initLivePreviewEdit({
        output: '#output',
        toggle: '#live-preview-edit-toggle',
        markdownToggle: '#markdown-mode-toggle',
        getSourceMarkdown: () => editor?.getValue() || '',
        onMarkdownChange: applyMarkdownFromPreviewEdit,
        showToast
    });
};

const setupVideoControls = () => {
    videoControlsController = initVideoControls({
        output: '#output',
        getMarkdown: () => editor?.getValue() || '',
        onMarkdownChange: (markdown) => {
            applyMarkdownFromPreviewEdit(markdown);
        },
        showToast
    });
};

const setupImageControls = () => {
    imageControlsController = initImageControls({
        output: '#output',
        getMarkdown: () => editor?.getValue() || '',
        onMarkdownChange: (markdown) => {
            applyMarkdownFromPreviewEdit(markdown);
        },
        showToast
    });
};

// Add GitHub-style language badge + copy button to code blocks (Issue #42 polish)
// Lowercase language-* classes so ```XML matches Prism + CSS like ```xml
const normalizeCodeLanguageClasses = (root) => {
    if (!root?.querySelectorAll) return;
    root.querySelectorAll('code[class*="language-"]').forEach((codeEl) => {
        codeEl.className = codeEl.className.replace(
            /language-([\w#+-]+)/gi,
            (_, lang) => `language-${String(lang).toLowerCase()}`
        );
    });
};

const addCodeCopyButtons = () => {
    const codeBlocks = document.querySelectorAll('#output pre');
    codeBlocks.forEach((pre) => {
        if (pre.querySelector('.code-block-header') || pre.querySelector('.code-copy-btn')) return;

        const codeEl = pre.querySelector('code');
        const langMatch = codeEl?.className?.match(/language-([\w#+-]+)/i);
        const langLabel = langMatch ? langMatch[1].toLowerCase() : 'text';

        const header = document.createElement('div');
        header.className = 'code-block-header';

        const badge = document.createElement('span');
        badge.className = 'code-lang-badge';
        badge.textContent = langLabel;

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'code-copy-btn';
        copyBtn.textContent = 'Copy';
        copyBtn.title = 'Copy code';
        copyBtn.setAttribute('aria-label', 'Copy code to clipboard');

        const copyStatus = document.createElement('span');
        copyStatus.className = 'copy-status';
        copyStatus.setAttribute('aria-live', 'polite');
        copyBtn.appendChild(copyStatus);

        copyBtn.addEventListener('click', async () => {
            const code = codeEl?.textContent || pre.textContent || '';
            try {
                const ok = await copyToClipboard(code);
                if (!ok) throw new Error('copy failed');
                copyBtn.textContent = '';
                copyStatus.textContent = 'Copied!';
                copyBtn.setAttribute('aria-label', 'Copied to clipboard');
                copyBtn.classList.add('copied');
                setTimeout(() => {
                    copyBtn.textContent = 'Copy';
                    copyStatus.textContent = '';
                    copyBtn.setAttribute('aria-label', 'Copy code to clipboard');
                    copyBtn.classList.remove('copied');
                }, 1800);
            } catch {
                copyBtn.textContent = '';
                copyStatus.textContent = 'Failed';
                copyBtn.setAttribute('aria-label', 'Copy failed');
                setTimeout(() => {
                    copyBtn.textContent = 'Copy';
                    copyStatus.textContent = '';
                    copyBtn.setAttribute('aria-label', 'Copy code to clipboard');
                }, 1500);
            }
        });

        header.appendChild(badge);
        header.appendChild(copyBtn);
        pre.style.position = 'relative';
        pre.insertBefore(header, pre.firstChild);
    });
};

// Reset input text
const reset = () => {
    const changed = editor?.getValue() !== defaultInput;
    if (hasEdited || changed) {
        const confirmed = window.confirm(confirmationMessage);
        if (!confirmed) {
            return;
        }
    }
    isShowingWelcome = true;
    presetValue(defaultInput);
    document.querySelectorAll('.column').forEach((element) => {
        element.scrollTo({ top: 0 });
    });
    showToast('Editor reset to default content', 'info');
};

const presetValue = (value, { focus = true } = {}) => {
    editor?.setValue(value);
    editor?.revealPosition({ lineNumber: 1, column: 1 });
    if (focus) editor?.focus();
    hasEdited = false;
    setHasEdited(false);
};

// ----- sync scroll position -----

const initScrollBarSync = (settings) => {
    const checkbox = document.querySelector('#sync-scroll-checkbox');
    checkbox.checked = settings;
    scrollBarSync = settings;
    scrollSync.setEnabled(settings);

    // Sync toolbar button visual state with loaded settings
    const scrollSyncBtn = document.querySelector('#scroll-sync-button');
    if (scrollSyncBtn) {
        scrollSyncBtn.classList.toggle('active', scrollBarSync);
    }

    checkbox.addEventListener('change', (event) => {
        const checked = event.currentTarget.checked;
        scrollBarSync = checked;
        scrollSync.setEnabled(checked);
        saveScrollBarSettings(checked);

        // Keep toolbar button in sync when checkbox is toggled
        if (scrollSyncBtn) {
            scrollSyncBtn.classList.toggle('active', checked);
        }
    });
};

const initCursorSync = (settings) => {
    const checkbox = document.querySelector('#sync-preview-cursor-checkbox');
    if (!checkbox) return;
    checkbox.checked = settings;
    cursorSync = settings;

    checkbox.addEventListener('change', (event) => {
        const checked = event.currentTarget.checked;
        cursorSync = checked;
        saveCursorSyncSettings(checked);
    });
};

const _enableScrollBarSync = () => {
    scrollBarSync = true;
    scrollSync.setEnabled(true);
};

const _disableScrollBarSync = () => {
    scrollBarSync = false;
    scrollSync.setEnabled(false);
};

// ----- toast / clipboard -----
// showToast + copyToClipboard imported from modular APIs (ui/toast, utils/clipboard)

const copyMarkdownToClipboard = async () => {
    const mdContent = editor?.getValue();
    const ok = await copyToClipboard(mdContent);
    showToast(ok ? 'Markdown copied to clipboard!' : 'Failed to copy Markdown', ok ? 'success' : 'error');
};

const notifyCopied = () => {
    showToast('Markdown copied to clipboard!', 'success');
};

const copyHTMLToClipboard = async () => {
    const htmlContent = document.querySelector('#output')?.innerHTML || '';
    const ok = await copyToClipboard(htmlContent);
    showToast(ok ? 'HTML copied to clipboard!' : 'Failed to copy HTML', ok ? 'success' : 'error');
};

// ----- stats utils -----

const updateStats = (rawText) => {
    const text = blankFrontMatterLines(rawText) ?? '';
    const { words: wordCount, characters: charCount, paragraphs } = extractMarkdownStats(text);

    // Calculate reading time (configurable words per minute)
    const readingTime = Math.ceil(wordCount / APP_CONFIG.READING_SPEED_WPM) || 0;

    // Count sentences (approximate)
    const sentences = text.split(/[.(!?)]+/).filter(s => s.trim().length > 0).length;

    // Count headings
    const headings = (text.match(/^#{1,6}\s/gm) || []).length;

    // Update footer stats
    const wordCountEl = document.querySelector('#word-count');
    const charCountEl = document.querySelector('#char-count');
    const readingTimeEl = document.querySelector('#reading-time');

    if (wordCountEl) wordCountEl.textContent = `Words: ${wordCount}`;
    if (charCountEl) charCountEl.textContent = `Chars: ${charCount}`;
    if (readingTimeEl) readingTimeEl.textContent = `Reading: ${readingTime} min`;

    // Update header stats
    const wordCountHeader = document.querySelector('#word-count-header');
    const charCountHeader = document.querySelector('#char-count-header');
    const readingTimeHeader = document.querySelector('#reading-time-header');

    if (wordCountHeader) wordCountHeader.textContent = `${wordCount} words`;
    if (charCountHeader) charCountHeader.textContent = `${charCount} chars`;
    if (readingTimeHeader) readingTimeHeader.textContent = `${readingTime} min read`;

    // Update modal stats if open
    const modal = document.getElementById('stats-modal');
    if (modal && modal.style.display === 'block') {
        document.querySelector('#stat-words').textContent = wordCount.toLocaleString();
        document.querySelector('#stat-chars').textContent = charCount.toLocaleString();
        document.querySelector('#stat-paragraphs').textContent = paragraphs.toLocaleString();
        document.querySelector('#stat-sentences').textContent = sentences.toLocaleString();
        document.querySelector('#stat-headings').textContent = headings.toLocaleString();
        document.querySelector('#stat-reading-time').textContent = `${readingTime} min`;
    }
};

// Breadcrumb: shows current heading path in status bar
const getHeadingBeforeLine = (markdown, lineNumber) => {
    const lines = markdown.split('\n');
    const stack = [];

    for (let i = 0; i <= lineNumber && i < lines.length; i++) {
        const line = lines[i];
        const match = line.match(/^(#{1,6})\s+(.+)$/);
        if (match) {
            const level = match[1].length;
            const text = match[2].trim();
            while (stack.length && stack[stack.length - 1].level >= level) {
                stack.pop();
            }
            stack.push({ level, text });
        }
    }

    return stack;
};

const updateBreadcrumb = (editor) => {
    const el = document.querySelector('#breadcrumb-path');
    if (!el) return;

    try {
        const model = editor.getModel();
        if (!model) {
            el.textContent = '';
            return;
        }

        const text = model.getValue();
        const position = editor.getPosition();
        if (!position) {
            el.textContent = '';
            return;
        }

        // Monaco line numbers are 1-based, but our helper uses 0-based index
        const offset = position.lineNumber - 1;
        const sections = getHeadingBeforeLine(text, offset);

        if (sections.length === 0) {
            el.textContent = '';
            return;
        }

        el.textContent = sections.map(s => s.text).join(' › ');
    } catch {
        el.textContent = '';
    }
};

const setupBreadcrumb = (editor) => {
    if (!editor) return;

    let debounceTimer = null;
    const scheduleUpdate = () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => updateBreadcrumb(editor), 80);
    };

    editor.onDidChangeCursorPosition(scheduleUpdate);
    editor.onDidChangeModelContent(scheduleUpdate);
    updateBreadcrumb(editor);
};

const setupStatsButton = () => {
    const statsBtn = document.querySelector("#stats-button");
    const modal = document.querySelector("#stats-modal");
    const overlay = document.querySelector("#stats-modal-overlay");
    const closeBtn = modal?.querySelector("#stats-close");
    const closeBtnFooter = modal?.querySelector("#stats-close-btn");

    let statsModalFocusTrap = null;

    const openModal = () => {
        if (modal) modal.style.display = "block";
        if (overlay) overlay.style.display = "block";
        // Force update stats when opening
        const text = editor?.getValue();
        updateStats(text);
        if (modal) {
            statsModalFocusTrap?.deactivate();
            statsModalFocusTrap = createFocusTrap(modal, { onEscape: () => closeModal() });
            statsModalFocusTrap.activate();
        }
    };

    const closeModal = () => {
        statsModalFocusTrap?.deactivate();
        statsModalFocusTrap = null;
        if (modal) modal.style.display = "none";
        if (overlay) overlay.style.display = "none";
    };

    if (statsBtn) {
        statsBtn.addEventListener('click', (e) => {
            e.preventDefault();
            openModal();
        });
    }

    if (closeBtn) {
        closeBtn.addEventListener('click', closeModal);
    }

    if (closeBtnFooter) {
        closeBtnFooter.addEventListener('click', closeModal);
    }

    // Click overlay to close
    if (overlay) {
        overlay.addEventListener('click', closeModal);
    }

    // Click outside modal to close
    trackedAddEventListener(window, 'click', (event) => {
        if (event.target === modal) {
            closeModal();
        }
    });
};

// ----- templates -----

const TEMPLATES = {
    readme: {
        title: 'Project README',
        icon: '📘',
        description: 'Standard README with installation, usage, and license sections.',
        content: `# Project Title

> A brief description of your project.

## Features
- Feature 1
- Feature 2
- Feature 3

## Installation
\`\`\`bash
npm install my-project
\`\`\`

## Usage
\`\`\`javascript
const myProject = require('my-project');
myProject.start();
\`\`\`

## License
MIT
`
    },
    cv: {
        title: 'CV / Resume',
        icon: '📄',
        description: 'Professional resume layout with experience and skills.',
        content: `# Your Name
*Software Engineer*
email@example.com | [LinkedIn](https://linkedin.com) | [GitHub](https://github.com)

## Summary
Experienced developer with a passion for building scalable web applications.

## Experience
**Senior Developer** | *Company Name*
*2020 - Present*
- Led a team of 5 developers
- Improved performance by 30%

## Skills
- JavaScript, React, Node.js
- Python, Django
- SQL, MongoDB

## Education
**BS Computer Science** | *University Name*
*2016 - 2020*
`
    },
    blog: {
        title: 'Blog Post',
        icon: '✍️',
        description: 'Article structure with headers, lists, and code blocks.',
        content: `# Blog Post Title
*By Author Name | Jan 1, 2024*

![Cover Image](https://via.placeholder.com/800x400)

## Introduction
Hook the reader with an interesting opening.

## Main Point
Explain your concept here.

### Key Takeaway
1. Point one
2. Point two
3. Point three

> "Quote to emphasize a point."

## Conclusion
Wrap up your thoughts.
`
    },
    meeting: {
        title: 'Meeting Notes',
        icon: '📅',
        description: 'Structure for agendas, attendees, and action items.',
        content: `# Meeting: [Topic]
**Date:** Jan 1, 2024
**Attendees:** Person A, Person B, Person C

## Agenda
1. Review last week's progress
2. Discuss new features
3. Plan next sprint

## Notes
- Key discussion point
- Decision made

## Action Items
- [ ] Person A: Task 1
- [ ] Person B: Task 2
`
    }
};

const setupTemplatesButton = () => {
    const templatesBtn = document.querySelector("#templates-button");
    const modal = document.querySelector("#templates-modal");
    const overlay = document.querySelector("#templates-modal-overlay");
    const closeBtns = document.querySelectorAll(".close-templates");
    const grid = document.querySelector("#templates-grid");

    let templatesModalFocusTrap = null;

    const openModal = () => {
        if (modal) modal.style.display = "block";
        if (overlay) overlay.style.display = "block";
        if (modal) {
            templatesModalFocusTrap?.deactivate();
            templatesModalFocusTrap = createFocusTrap(modal, { onEscape: () => closeModal() });
            templatesModalFocusTrap.activate();
        }
    };

    const closeModal = () => {
        templatesModalFocusTrap?.deactivate();
        templatesModalFocusTrap = null;
        if (modal) modal.style.display = "none";
        if (overlay) overlay.style.display = "none";
    };

    // Populate grid once
    if (grid && grid.children.length === 0) {
        Object.entries(TEMPLATES).forEach(([_key, template]) => {
            const card = document.createElement('button');
            card.type = 'button';
            card.className = 'template-card';
            card.innerHTML = `
                    <div class="template-icon">${template.icon}</div>
                    <div class="template-title">${escapeHtml(template.title)}</div>
                    <div class="template-desc">${escapeHtml(template.description)}</div>
                `;

            card.addEventListener('click', () => {
                if (confirm('This will overwrite your current editor content. Continue?')) {
                    editor?.setValue(template.content);
                    editor?.revealPosition({ lineNumber: 1, column: 1 });
                    closeModal();
                    showToast(`Template "${template.title}" loaded!`, 'success');
                }
            });

            grid.appendChild(card);
        });
    }

    if (templatesBtn) {
        templatesBtn.addEventListener('click', (e) => {
            e.preventDefault();
            openModal();
        });
    }

    // All close buttons
    closeBtns.forEach(closeBtn => {
        closeBtn.addEventListener('click', closeModal);
    });

    // Click overlay to close
    if (overlay) {
        overlay.addEventListener('click', closeModal);
    }

    // Click outside modal to close
    trackedAddEventListener(window, 'click', (event) => {
        if (event.target === modal) {
            closeModal();
        }
    });
};

// ----- snippets -----

const SNIPPETS = {
    table: {
        title: 'Table',
        icon: '📊',
        content: `
| Header 1 | Header 2 |
| -------- | -------- |
| Cell 1   | Cell 2   |
| Cell 3   | Cell 4   |
`
    },
    alertNote: {
        title: 'Alert: Note',
        icon: 'ℹ️',
        content: `> [!NOTE]
> This is a note alert.
`
    },
    alertWarning: {
        title: 'Alert: Warning',
        icon: '⚠️',
        content: `> [!WARNING]
> This is a warning alert.
`
    },
    mermaidGraph: {
        title: 'Mermaid: Flowchart',
        icon: '🔄',
        content: `\`\`\`mermaid
graph TD
    A[Start] --> B{Condition}
    B -->|Yes| C[OK]
    B -->|No| D[Error]
\`\`\`
`
    },
    mermaidSeq: {
        title: 'Mermaid: Sequence',
        icon: '⏱️',
        content: `\`\`\`mermaid
sequenceDiagram
    Alice->>Bob: Hello Bob, how are you?
    Bob-->>Alice: I am good thanks!
\`\`\`
`
    },
    math: {
        title: 'Math Block',
        icon: '∑',
        content: `$$
\\int_0^\\infty x^2 dx
$$
`
    },
    checklist: {
        title: 'Checklist',
        icon: '☑️',
        content: `- [ ] Task 1
- [x] Task 2
- [ ] Task 3
`
    }
};

const setupSnippetsButton = () => {
    const dropdown = document.querySelector("#snippets-dropdown");

    if (dropdown && dropdown.children.length === 0) {
        Object.entries(SNIPPETS).forEach(([_key, snippet]) => {
            const item = document.createElement('div');
            item.className = 'dropdown-item';
            item.innerHTML = `
                    <span class="dropdown-icon">${snippet.icon}</span>
                    <span>${escapeHtml(snippet.title)}</span>
                `;

            item.addEventListener('click', () => {
                const selection = editor?.getSelection();
                const text = snippet.content;
                const op = { range: selection, text: text, forceMoveMarkers: true };
                editor?.executeEdits("my-source", [op]);
                editor?.focus();
                showToast(`Snippet "${snippet.title}" inserted!`, 'success');
            });

            dropdown.appendChild(item);
        });
    }
};

// AI Writer — lazy-loaded on first click, same pattern as app.js:52-58.
// The button and panel are present in index.html but main.js had no handler.
let _aiWriterManager = null;
async function getAiWriterManager() {
    if (!_aiWriterManager) {
        try {
            const mod = await import('./features/ai-writer/index.js');
            _aiWriterManager = mod.aiWriterManager;
            _aiWriterManager.initialize();
        } catch (err) {
            console.warn('AI Writer load error:', err);
            showToast('AI Writer failed to load', 'error', 3000);
        }
    }
    return _aiWriterManager;
}


// Browser-style file tabs between the brand and header actions.
// Files come from the same document list as the file explorer; folders stay in the sidebar.
const setupHeaderQuickTabs = () => {
    const addBtn = document.getElementById('header-quicktab-new');
    if (addBtn) {
        addBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            createFileInSelectedFolder();
        });
    }
    _setupTabsWheelScroll();
};

const setupAiWriterButton = () => {
    const aiWriterBtn = document.querySelector("#ai-writer-button");
    if (!aiWriterBtn || aiWriterBtn.dataset.aiSetup === 'true') return;
    aiWriterBtn.dataset.aiSetup = 'true';

    aiWriterBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        const alreadyLoaded = !!_aiWriterManager;
        const manager = await getAiWriterManager();
        if (!manager) return;
        // initialize() may restore a previously open panel; don't immediately toggle it closed.
        if (alreadyLoaded) {
            manager.toggle();
            return;
        }
        if (!manager.visible) manager.show();
    });
};

const positionToolbarDropdown = (sheet, trigger) => {
    const rect = trigger.getBoundingClientRect();
    sheet.style.top = `${Math.round(rect.bottom + 8)}px`;
    sheet.style.bottom = 'auto';

    if (window.innerWidth <= 480) {
        sheet.style.left = '4px';
        sheet.style.right = '4px';
    } else {
        sheet.style.left = 'auto';
        sheet.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
    }
};

const setupCalloutDropdown = () => {
    const trigger = document.getElementById('callout-dropdown-btn');
    const sheet = document.getElementById('callout-dropdown-sheet');

    if (!trigger || !sheet) return;

    const setOpen = (isOpen) => {
        sheet.classList.toggle('active', isOpen);
        trigger.setAttribute('aria-expanded', String(isOpen));
        sheet.setAttribute('aria-hidden', String(!isOpen));

        if (isOpen) {
            positionToolbarDropdown(sheet, trigger);
        }
    };

    const renderMenu = () => {
        if (sheet.dataset.ready === 'true') return;

        const grid = document.createElement('div');
        grid.className = 'toolbar-overflow-grid';

        const section = document.createElement('div');
        section.className = 'toolbar-overflow-section';
        section.textContent = 'Callouts';
        grid.appendChild(section);

        CALLOUT_TYPES.forEach(({ type, label, icon, color }) => {
            const item = document.createElement('button');
            item.type = 'button';
            item.className = 'toolbar-overflow-item';
            item.dataset.action = `callout-${type}`;
            item.title = label;
            item.setAttribute('aria-label', label);
            item.style.setProperty('--callout-accent', color);
            item.innerHTML = `
                <span class="callout-dropdown-badge" aria-hidden="true">${icon}</span>
                <span class="callout-dropdown-label">${escapeHtml(label)}</span>
            `;

            item.addEventListener('click', (e) => {
                e.stopPropagation();
                setOpen(false);
                const selection = getSelection() || 'Content here';
                insertText(`\n> [!${type.toUpperCase()}]\n> ${selection}\n`);
            });

            grid.appendChild(item);
        });

        sheet.innerHTML = '';
        sheet.appendChild(grid);
        sheet.dataset.ready = 'true';
    };

    trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        renderMenu();
        setOpen(!sheet.classList.contains('active'));
    });

    trackedAddEventListener(document, 'click', (e) => {
        if (!sheet.contains(e.target) && e.target !== trigger) {
            setOpen(false);
        }
    });

    trackedAddEventListener(window, 'resize', () => {
        if (sheet.classList.contains('active')) {
            positionToolbarDropdown(sheet, trigger);
        }
    });
};

// ----- download utils -----

const downloadMarkdown = async () => {
    let content;
    try { content = await localMediaStore.portableMarkdown(editor?.getValue() ?? '', imageStore); }
    catch (error) { showToast(error.message, 'error'); return; }
    const filename = getExportFilename('md');
    const blob = new Blob([content], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast(`Downloaded: ${filename}`, 'success');
        trackExportCompleted('md');
};

const exportToPDF = async () => {
    showToast('Generating PDF...', 'info', 2000);
    let workbench = null;
    try {
        const { createExportWorkbench, convertMermaidSvgsToImages, pickExportTimeoutMs, renderWorkbenchToPdf, raceExportJob, destroyExportWorkbench } = await getPdfPrep();
        const element = document.querySelector('#output');
        if (!element) throw new Error('Output element not found');
        const filename = getExportFilename('pdf');
        workbench = createExportWorkbench(element, { widthCss: '7in' });
        const svgStats = await convertMermaidSvgsToImages(workbench);
        if (svgStats.skipped > 0 && svgStats.converted === 0 && svgStats.total > 0) {
            convertSVGsToImages(workbench);
        }
        const [html2canvas, JsPDF] = await Promise.all([getHtml2Canvas(), getJsPDF()]);
        const contentHeight = Math.max(workbench.scrollHeight, element.scrollHeight || 0);
        const pdf = await raceExportJob(
            renderWorkbenchToPdf(workbench, {
                html2canvas,
                JsPDF,
                format: 'letter',
                orientation: 'portrait',
                margin: [0.75, 0.75, 0.75, 0.75],
                scale: 2,
                quality: 0.98,
                pageNumbers: false
            }),
            { timeoutMs: pickExportTimeoutMs(contentHeight), label: 'PDF export' }
        );
        destroyExportWorkbench(workbench);
        workbench = null;
        pdf.save(filename);
        showToast(`PDF exported: ${filename}`, 'success');
        trackExportCompleted('pdf');
    } catch (_) {
        destroyExportWorkbench(workbench);
        showToast('Failed to export PDF', 'error');
    }
};

const exportToHTML = async () => {
    const title = getActiveDocTitle();
    const filename = getExportFilename('html');
    const exportCss = await getExportCss();
    let content;
    try { content = await getPortablePreviewHtml(); }
    catch (error) { showToast(error?.message || 'Could not prepare images for HTML export.', 'error'); return; }
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${exportCss}</style>
<style>
    body {
        background: #ffffff;
        color: #24292e;
    }
    .markdown-body {
        box-sizing: border-box;
        min-width: 200px;
        max-width: 980px;
        margin: 0 auto;
        padding: 45px;
    }
    @media (max-width: 767px) {
        .markdown-body {
            padding: 15px;
        }
    }
    @media print {
        .markdown-body {
            max-width: none;
            padding: 20px;
        }
    }
    pre {
        background: #2d2d2d;
        border-radius: 6px;
        padding: 16px;
        overflow-x: auto;
    }
    code {
        font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
    }
    img {
        max-width: 100%;
        height: auto;
    }
    table {
        border-collapse: collapse;
        width: 100%;
    }
    th, td {
        border: 1px solid #dfe2e5;
        padding: 8px 12px;
    }
    blockquote {
        border-left: 4px solid #dfe2e5;
        padding-left: 16px;
        color: #6a737d;
        margin: 16px 0;
    }
</style>
</head>
<body class="markdown-body">
${content}
</body>
</html>`;

    const blob = new Blob([html], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`HTML exported: ${filename}`, 'success');
        trackExportCompleted('html');
};

const exportToDOCX = async () => {
    const title = getActiveDocTitle();
    const filename = getExportFilename('doc');
    let content;
    try { content = await getPortablePreviewHtml(); }
    catch (error) { showToast(error?.message || 'Could not prepare images for Word export.', 'error'); return; }
    const html = `<!DOCTYPE html>
<html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
<head>
<meta charset='utf-8'>
<title>${title}</title>
<style>
    body { font-family: Calibri, Arial, sans-serif; font-size: 11pt; line-height: 1.6; }
    h1 { font-size: 24pt; color: #333; }
    h2 { font-size: 18pt; color: #444; }
    h3 { font-size: 14pt; color: #555; }
    pre, code { font-family: Consolas, monospace; background: #f4f4f4; padding: 2px 4px; }
    pre { padding: 10px; border: 1px solid #ddd; }
    table { border-collapse: collapse; width: 100%; }
    th, td { border: 1px solid #ccc; padding: 8px; }
    blockquote { border-left: 3px solid #ccc; padding-left: 10px; color: #666; }
</style>
</head>
<body>
${content}
</body>
</html>`;

    const blob = new Blob([html], { type: 'application/msword' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Word (.doc) exported: ${filename}`, 'success');
        trackExportCompleted('doc');
};

// Export as Plain Text
const exportToTXT = () => {
    // Phase 3.2: shares the canonical converter with the modal + preview —
    // quick export output always matches what the modal produces.
    const content = editor?.getValue() ?? '';
    const plainText = markdownToPlainText(content, {
        wordWrap: document.getElementById('export-word-wrap')?.checked ?? true,
        includeFrontmatter: document.getElementById('export-frontmatter')?.checked ?? false,
        title: getActiveDocTitle(),
        dateStr: new Date().toISOString().split('T')[0]
    });

    const filename = getExportFilename('txt');
    const blob = new Blob([plainText], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`Text exported: ${filename}`, 'success');
        trackExportCompleted('txt');
};

// Export as PNG Image
const exportToPNG = async () => {
    showToast('Generating image...', 'info', 2000);
    try {
        const { captureSubtreeCanvas } = await getPdfPrep();
        const html2canvas = await getHtml2Canvas();
        const element = document.querySelector('#output');

        const canvas = await captureSubtreeCanvas(html2canvas, element, {
            scale: 2,
            backgroundColor: '#ffffff'
        });
        const link = document.createElement('a');
        link.download = getExportFilename('png');
        link.href = canvas.toDataURL('image/png');
        link.click();
        showToast('Image exported successfully!', 'success');
        trackExportCompleted('png');
    } catch (_) {
        showToast('Failed to export image', 'error');
    }
};

// Print document
const printDocument = async () => {
    const exportCss = await getExportCss();
    const content = document.getElementById('output').innerHTML;
    const title = getActiveDocTitle();
    const printWindow = window.open('', '_blank');
    printWindow.document.write(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>${escapeHtml(title)}</title>
            <style>${exportCss}</style>
            <style>
                body { padding: 20px; }
                .markdown-body { max-width: 800px; margin: 0 auto; }
                @media print {
                    body { padding: 0; }
                    .markdown-body { max-width: none; }
                }
            </style>
        </head>
        <body class="markdown-body">
            ${content}
        </body>
        </html>
    `);
    printWindow.document.close();
    printWindow.focus();
    setTimeout(() => {
        printWindow.print();
        printWindow.close();
    }, 500);
};

// Helper: Get active document title
const getActiveDocTitle = () => {
    const doc = documents.find(d => d.id === activeDocId);
    return doc ? doc.title : 'Untitled';
};

// Helper: Generate export filename with extension
const getExportFilename = (ext) => {
    const title = getActiveDocTitle();
    // Sanitize filename: remove invalid characters
    const sanitized = title.replace(/[<>:"/\\|?*]/g, '').trim() || 'document';
    return `${sanitized}.${ext}`;
};

const setupAdditionalExportButtons = () => {
    const btnHtml = document.getElementById('export-html-button');
    const btnDocx = document.getElementById('export-docx-button');
    const btnTxt = document.getElementById('export-txt-button');
    const btnPng = document.getElementById('export-png-button');
    const btnPrint = document.getElementById('print-button');

    if (btnHtml) btnHtml.addEventListener('click', (e) => { e.preventDefault(); exportToHTML(); });
    if (btnDocx) btnDocx.addEventListener('click', (e) => { e.preventDefault(); exportToDOCX(); });
    if (btnTxt) btnTxt.addEventListener('click', (e) => { e.preventDefault(); exportToTXT(); });
    if (btnPng) btnPng.addEventListener('click', (e) => { e.preventDefault(); exportToPNG(); });
    if (btnPrint) btnPrint.addEventListener('click', (e) => { e.preventDefault(); printDocument(); });
};

// ==================== EXPORT MODAL ====================
let currentExportFormat = 'pdf';
/** Active PDF/PNG export abort controller (cancel closes this). */
let activeExportAbort = null;
let exportModalZoom = 0.9;
let exportPreviewDebounceTimer = null;

const scheduleExportPreviewUpdate = (format, includeSize = true, delay = 150) => {
    if (exportPreviewDebounceTimer) {
        clearTimeout(exportPreviewDebounceTimer);
    }

    exportPreviewDebounceTimer = setTimeout(() => {
        updateExportPreview(format);
        if (includeSize) {
            estimateFileSize(format);
        }
    }, delay);
};

const setupExportModal = () => {
    const modal = document.getElementById('export-modal');
    const overlay = document.getElementById('export-modal-overlay');
    const closeBtn = document.getElementById('export-modal-close');
    const cancelBtn = document.getElementById('export-cancel-btn');
    const confirmBtn = document.getElementById('export-confirm-btn');
    const formatBtns = document.querySelectorAll('.export-format-btn');
    const headerExportBtn = document.getElementById('export-btn');

    if (!modal) return;

    // Header Export button opens the modal
    headerExportBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        openExportModal();
    });

    // Format button click handlers
    formatBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            const format = btn.dataset.format;
            if (!format) return;

            // Handle immediate actions
            if (format === 'copy-md') {
                copyMarkdownToClipboard();
                return;
            }
            if (format === 'copy-html') {
                copyHTMLToClipboard();
                return;
            }
            if (format === 'reset') {
                closeExportModal();
                reset();
                return;
            }

            // Set active format
            formatBtns.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentExportFormat = format;

            // Persist format choice
            try { localStorage.setItem('markups_export_format', format); } catch (_) { /* ignore */ }

            updateExportUI(format);
            updateExportPreview(format);
        });
    });

    // Close handlers
    const closeHandler = () => {
        closeExportModal();
    };

    closeBtn?.addEventListener('click', closeHandler);
    cancelBtn?.addEventListener('click', closeHandler);
    overlay?.addEventListener('click', closeHandler);
    document.getElementById('export-loading-cancel')?.addEventListener('click', () => {
        cancelActiveExport('user-cancel');
        updateExportProgress(
            parseInt(document.getElementById('export-loading-progress-bar')?.style.width || '0', 10) || 0,
            'Cancelling export...'
        );
    });

    // Escape key to close
    trackedAddEventListener(document, 'keydown', (e) => {
        if (e.key === 'Escape' && modal.classList.contains('active')) {
            closeExportModal();
        }
    });

    // Confirm button — keep modal open during export for progress visibility
    confirmBtn?.addEventListener('click', () => {
        if (confirmBtn.classList.contains('exporting')) return; // prevent double-click
        confirmBtn.classList.add('exporting');
        executeExport(currentExportFormat);
    });

    // Zoom controls for PNG
    document.getElementById('zoom-in-btn')?.addEventListener('click', () => {
        exportModalZoom = Math.min(exportModalZoom + 0.1, 1.5);
        updateZoom();
    });

    document.getElementById('zoom-out-btn')?.addEventListener('click', () => {
        exportModalZoom = Math.max(exportModalZoom - 0.1, 0.5);
        updateZoom();
    });

    document.getElementById('zoom-fit-btn')?.addEventListener('click', () => {
        exportModalZoom = 0.9;
        updateZoom();
    });

    // Auto-update preview when options change
    setupExportOptionListeners();
};

const updateZoom = () => {
    const pngContainer = document.getElementById('png-container');
    if (pngContainer) {
        pngContainer.style.transform = `scale(${exportModalZoom})`;
    }
};

// Setup listeners for all export options to auto-update preview
const setupExportOptionListeners = () => {
    // PDF options
    const pdfOptions = ['export-paper-size', 'export-orientation', 'export-page-numbers', 'export-header-footer'];
    pdfOptions.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', () => {
                if (currentExportFormat === 'pdf') {
                    scheduleExportPreviewUpdate('pdf');
                }
            });
        }
    });

    // HTML options
    const htmlOptions = ['export-html-theme', 'export-include-css', 'export-minify-html'];
    htmlOptions.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', () => {
                if (currentExportFormat === 'html') {
                    scheduleExportPreviewUpdate('html');
                }
            });
        }
    });

    // PNG options
    const pngOptions = ['export-image-width', 'export-resolution', 'export-transparent-bg', 'export-include-shadow'];
    pngOptions.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            const eventType = el.type === 'text' ? 'input' : 'change';
            el.addEventListener(eventType, () => {
                if (currentExportFormat === 'png') {
                    scheduleExportPreviewUpdate('png');
                }
            });
        }
    });

    // TXT options
    const txtOptions = ['export-word-wrap', 'export-frontmatter'];
    txtOptions.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', () => {
                if (currentExportFormat === 'txt') {
                    scheduleExportPreviewUpdate('txt');
                }
            });
        }
    });

    // Print options
    const printOptions = ['print-paper-size', 'print-orientation', 'print-margins', 'print-scale'];
    printOptions.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('change', () => {
                if (currentExportFormat === 'print') {
                    scheduleExportPreviewUpdate('print', false);
                }
            });
        }
    });

    const printScaleEl = document.getElementById('print-scale');
    if (printScaleEl) {
        printScaleEl.addEventListener('change', () => {
            if (printScaleEl.value !== 'custom') return;

            const currentCustom = printScaleEl.dataset.customScale || '100';
            const input = window.prompt('Enter custom print scale (%) between 50 and 200', currentCustom);

            if (input === null) {
                // User canceled; revert to fit
                printScaleEl.value = 'fit';
                scheduleExportPreviewUpdate('print', false);
                return;
            }

            const parsed = parseInt(input, 10);
            if (Number.isNaN(parsed)) {
                printScaleEl.value = 'fit';
                showToast('Invalid scale. Using Fit to page.', 'warning', 1800);
                scheduleExportPreviewUpdate('print', false);
                return;
            }

            const clamped = Math.min(200, Math.max(50, parsed));
            printScaleEl.dataset.customScale = String(clamped);
            showToast(`Custom print scale set to ${clamped}%`, 'info', 1600);
            scheduleExportPreviewUpdate('print', false);
        });
    }

    // Refresh button
    document.getElementById('export-refresh-btn')?.addEventListener('click', () => {
        updateExportPreview(currentExportFormat);
        estimateFileSize(currentExportFormat);
        showToast('Preview refreshed!', 'info', 1500);
    });
};

const openExportModal = () => {
    const modal = document.getElementById('export-modal');
    const overlay = document.getElementById('export-modal-overlay');

    if (!modal || !overlay) return;

    // Reset loading state
    const loadingOverlay = document.getElementById('export-loading-overlay');
    if (loadingOverlay) loadingOverlay.classList.add('hidden');

    // Reset export button state
    const confirmBtn = document.getElementById('export-confirm-btn');
    if (confirmBtn) confirmBtn.classList.remove('exporting');

    // Restore last-used format or default to PDF
    let savedFormat = 'pdf';
    try { savedFormat = localStorage.getItem('markups_export_format') || 'pdf'; } catch (_) { /* ignore */ }
    const validFormats = ['pdf', 'html', 'markdown', 'docx', 'txt', 'png', 'print'];
    currentExportFormat = validFormats.includes(savedFormat) ? savedFormat : 'pdf';

    document.querySelectorAll('.export-format-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.format === currentExportFormat);
    });

    updateExportUI(currentExportFormat);
    updateExportPreview(currentExportFormat);

    // Show modal
    modal.classList.add('active');
    overlay.classList.add('active');

    exportModalFocusTrap?.deactivate();
    exportModalFocusTrap = createFocusTrap(modal, {
        onEscape: () => closeExportModal()
    });
    exportModalFocusTrap.activate();
};

const closeExportModal = () => {
    const modal = document.getElementById('export-modal');
    const overlay = document.getElementById('export-modal-overlay');
    const loadingOverlay = document.getElementById('export-loading-overlay');
    const confirmBtn = document.getElementById('export-confirm-btn');

    // Abort in-flight PDF/PNG so closing the modal actually stops the job.
    cancelActiveExport('modal-closed');

    exportModalFocusTrap?.deactivate();
    exportModalFocusTrap = null;

    modal?.classList.remove('active');
    overlay?.classList.remove('active');
    loadingOverlay?.classList.add('hidden');
    if (confirmBtn) confirmBtn.classList.remove('exporting');

    // Reset success icon for next use
    const successIcon = loadingOverlay?.querySelector('.export-loading-success-icon');
    const spinner = loadingOverlay?.querySelector('.export-loading-spinner');
    if (successIcon) successIcon.style.display = 'none';
    if (spinner) spinner.style.display = '';
};

const updateExportUI = (format) => {
    // Hide all option panels
    document.querySelectorAll('.export-options').forEach(el => el.classList.add('hidden'));

    // Hide all previews
    document.querySelectorAll('.export-preview').forEach(el => el.classList.add('hidden'));

    // Show relevant options
    const optionsId = `${format}-options`;
    document.getElementById(optionsId)?.classList.remove('hidden');

    // Update button text and icon
    const btnText = document.getElementById('export-btn-text');
    const btnIcon = document.getElementById('export-btn-icon');
    const previewLabel = document.getElementById('preview-label');

    const formatConfig = {
        pdf: { text: 'Export PDF', icon: 'picture_as_pdf', label: '' },
        html: { text: 'Export HTML', icon: 'html', label: 'HTML Preview' },
        markdown: { text: 'Download Markdown', icon: 'download', label: 'Markdown file' },
        docx: { text: 'Export Word (.doc)', icon: 'description', label: 'Word-compatible HTML' },
        txt: { text: 'Export Text', icon: 'text_snippet', label: 'Plain Text Preview' },
        png: { text: 'Export Image', icon: 'image', label: 'Image Preview' },
        print: { text: 'Print Document', icon: 'print', label: 'Print Preview' }
    };

    const config = formatConfig[format] || formatConfig.pdf;
    if (btnText) btnText.textContent = config.text;
    if (btnIcon) btnIcon.textContent = config.icon;

    // Calculate approximate page count for PDF/print
    if (format === 'pdf' || format === 'print') {
        const outputEl = document.getElementById('output');
        if (outputEl) {
            const contentHeight = outputEl.scrollHeight;
            // A4 at ~96 DPI ≈ 842px printable height with margins ≈ 700px
            const pageHeight = 700;
            const approxPages = Math.max(1, Math.ceil(contentHeight / pageHeight));
            if (previewLabel) previewLabel.textContent = `Previewing 1 of ~${approxPages} page${approxPages > 1 ? 's' : ''}`;
        }
    } else {
        if (previewLabel) previewLabel.textContent = config.label;
    }

    // Estimate file size
    estimateFileSize(format);
};

const updateExportPreview = (format) => {
    const content = document.getElementById('output').innerHTML;
    const title = getActiveDocTitle();
    const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

    // Update filename and date
    const filenameEl = document.getElementById('page-filename');
    const dateEl = document.getElementById('page-date');
    const urlEl = document.getElementById('browser-url-text');

    if (filenameEl) filenameEl.textContent = `${title}.md`;
    if (dateEl) dateEl.textContent = today;
    if (urlEl) urlEl.textContent = `file:///Documents/${title}.html`;

    // Get PDF/Print options
    const showPageNumbers = document.getElementById('export-page-numbers')?.checked ?? true;
    const showHeaderFooter = document.getElementById('export-header-footer')?.checked ?? false;

    // Show appropriate preview
    if (format === 'pdf' || format === 'print') {
        document.getElementById('pdf-preview')?.classList.remove('hidden');
        const pageContent = document.getElementById('export-page-content');
        const pageFooter = document.querySelector('.page-footer');
        const pageHeader = document.querySelector('.page-header');

        if (pageContent) {
            pageContent.innerHTML = `<div class="markdown-body">${content}</div>`;
        }

        // Toggle page number visibility
        if (pageFooter) {
            pageFooter.style.display = showPageNumbers ? 'flex' : 'none';
        }

        // Toggle header visibility
        if (pageHeader) {
            pageHeader.style.display = showHeaderFooter ? 'flex' : 'none';
        }
    } else if (format === 'html') {
        document.getElementById('html-preview')?.classList.remove('hidden');
        const htmlContent = document.getElementById('html-preview-content');
        const theme = document.getElementById('export-html-theme')?.value || 'light';

        if (htmlContent) {
            // Apply theme to preview
            htmlContent.className = 'browser-content';
            if (theme === 'dark') {
                htmlContent.style.backgroundColor = '#1e1e1e';
                htmlContent.style.color = '#d4d4d4';
            } else {
                htmlContent.style.backgroundColor = '#ffffff';
                htmlContent.style.color = '#24292f';
            }
            htmlContent.innerHTML = `<div class="markdown-body">${content}</div>`;
        }
    } else if (format === 'txt') {
        document.getElementById('txt-preview')?.classList.remove('hidden');
        const txtContent = document.getElementById('txt-preview-content');
        const wordWrap = document.getElementById('export-word-wrap')?.checked ?? true;
        const includeFrontmatter = document.getElementById('export-frontmatter')?.checked ?? false;

        if (txtContent) {
            // Phase 3.2: preview renders through the same canonical converter
            // as the download — what you approve is what you get.
            const raw = editor?.getValue() || '';
            if (raw.length > TXT_PREVIEW_WARN_BYTES) {
                showToast('Document is very large; TXT preview may be slow', 'warning');
            }
            const plainText = markdownToPlainText(raw, {
                wordWrap,
                includeFrontmatter,
                title,
                // ISO date keeps preview identical to the downloaded file.
                dateStr: new Date().toISOString().split('T')[0]
            });

            txtContent.textContent = plainText;
            txtContent.style.whiteSpace = wordWrap ? 'pre-wrap' : 'pre';
        }
    } else if (format === 'png') {
        document.getElementById('png-preview')?.classList.remove('hidden');
        const pngContent = document.getElementById('png-preview-content');
        const pngContainer = document.getElementById('png-container');
        const transparentBg = document.getElementById('export-transparent-bg')?.checked ?? false;
        const includeShadow = document.getElementById('export-include-shadow')?.checked ?? true;

        if (pngContent) {
            pngContent.innerHTML = `<div class="markdown-body">${content}</div>`;
        }

        // Apply styling to preview based on options
        if (pngContainer) {
            if (transparentBg) {
                pngContainer.style.background = 'repeating-conic-gradient(#e0e0e0 0% 25%, #ffffff 0% 50%) 50% / 20px 20px';
            } else {
                pngContainer.style.background = '#ffffff';
            }

            if (includeShadow) {
                pngContainer.style.boxShadow = '0 10px 40px rgba(0,0,0,0.15)';
            } else {
                pngContainer.style.boxShadow = 'none';
            }
        }
    } else if (format === 'markdown' || format === 'docx') {
        // Show PDF preview as placeholder
        document.getElementById('pdf-preview')?.classList.remove('hidden');
        const pageContent = document.getElementById('export-page-content');
        const pageFooter = document.querySelector('.page-footer');
        const pageHeader = document.querySelector('.page-header');

        if (pageContent) {
            pageContent.innerHTML = `<div class="markdown-body">${content}</div>`;
        }

        // Hide header/footer for markdown/docx preview
        if (pageFooter) pageFooter.style.display = 'none';
        if (pageHeader) pageHeader.style.display = 'none';
    }
};

const estimateFileSize = (format) => {
    const content = editor?.getValue() || '';
    const htmlContent = document.getElementById('output').innerHTML;
    let estimatedSize = 0;

    switch (format) {
        case 'markdown':
            estimatedSize = new Blob([content]).size;
            break;
        case 'txt':
            estimatedSize = new Blob([content]).size * 0.7;
            break;
        case 'html':
            estimatedSize = new Blob([htmlContent]).size + 5000; // CSS overhead
            break;
        case 'pdf':
            estimatedSize = new Blob([htmlContent]).size * 3; // PDF is larger
            break;
        case 'docx':
            estimatedSize = new Blob([htmlContent]).size * 1.5;
            break;
        case 'png':
            estimatedSize = new Blob([htmlContent]).size * 10; // Images are larger
            break;
        case 'print':
            estimatedSize = 0; // N/A for print
            break;
    }

    const sizeEl = document.getElementById('export-file-size');
    if (sizeEl) {
        if (format === 'print') {
            sizeEl.textContent = 'N/A';
        } else if (estimatedSize < 1024) {
            sizeEl.textContent = `${estimatedSize} B`;
        } else if (estimatedSize < 1024 * 1024) {
            sizeEl.textContent = `${(estimatedSize / 1024).toFixed(1)} KB`;
        } else {
            sizeEl.textContent = `${(estimatedSize / (1024 * 1024)).toFixed(1)} MB`;
        }
    }
};

const cancelActiveExport = (reason = 'cancelled') => {
    if (activeExportAbort) {
        try {
            activeExportAbort.abort(reason);
        } catch (_) { /* ignore */ }
        activeExportAbort = null;
    }
};

const showExportLoading = (text = 'Generating your file...', progress = 30) => {
    const overlay = document.getElementById('export-loading-overlay');
    const textEl = document.getElementById('export-loading-text');
    const progressEl = document.getElementById('export-loading-progress-bar');
    const spinner = overlay?.querySelector('.export-loading-spinner');
    const successIcon = overlay?.querySelector('.export-loading-success-icon');
    const cancelBtn = document.getElementById('export-loading-cancel');

    if (overlay) overlay.classList.remove('hidden');
    if (textEl) textEl.textContent = text;
    if (progressEl) progressEl.style.width = `${progress}%`;
    if (spinner) spinner.style.display = '';
    if (successIcon) successIcon.style.display = 'none';
    if (cancelBtn) {
        cancelBtn.hidden = false;
        cancelBtn.disabled = false;
    }
};

const updateExportProgress = (progress, text) => {
    const progressEl = document.getElementById('export-loading-progress-bar');
    const textEl = document.getElementById('export-loading-text');

    if (progressEl) progressEl.style.width = `${progress}%`;
    if (textEl && text) textEl.textContent = text;
};

const hideExportLoading = ({ success = true, text = 'Complete!', closeModal = true, delay = 900 } = {}) => {
    const overlay = document.getElementById('export-loading-overlay');
    const spinner = overlay?.querySelector('.export-loading-spinner');
    const successIcon = overlay?.querySelector('.export-loading-success-icon');
    const confirmBtn = document.getElementById('export-confirm-btn');
    const cancelBtn = document.getElementById('export-loading-cancel');

    if (!overlay) return;

    if (cancelBtn) cancelBtn.hidden = true;

    if (!success) {
        if (spinner) spinner.style.display = '';
        if (successIcon) successIcon.style.display = 'none';
        updateExportProgress(0, text || 'Ready');
        overlay.classList.add('hidden');
        if (confirmBtn) confirmBtn.classList.remove('exporting');
        return;
    }

    updateExportProgress(100, text);

    // Show success icon instead of spinner
    if (spinner) spinner.style.display = 'none';
    if (!successIcon) {
        const icon = document.createElement('div');
        icon.className = 'export-loading-success-icon';
        icon.innerHTML = '<span class="material-symbols-outlined">check</span>';
        const content = overlay.querySelector('.export-loading-content');
        if (content) content.insertBefore(icon, content.firstChild);
    } else {
        successIcon.style.display = 'flex';
    }

    setTimeout(() => {
        overlay.classList.add('hidden');
        if (spinner) spinner.style.display = '';
        const si = overlay.querySelector('.export-loading-success-icon');
        if (si) si.style.display = 'none';
        if (confirmBtn) confirmBtn.classList.remove('exporting');
        if (closeModal) closeExportModal();
    }, delay);
};

const failExportLoading = (text = 'Export failed') => {
    hideExportLoading({ success: false, text, closeModal: false });
};

const executeExport = (format) => {
    switch (format) {
        case 'pdf':
            exportToPDFWithOptions();
            break;
        case 'html':
            exportToHTMLWithOptions();
            break;
        case 'markdown':
            downloadMarkdownWithOptions();
            break;
        case 'docx':
            exportToDOCXWithOptions();
            break;
        case 'txt':
            exportToTXTWithOptions();
            break;
        case 'png':
            exportToPNGWithOptions();
            break;
        case 'print':
            printDocumentWithOptions();
            break;
    }
};

/**
 * Synchronous SVG rasterizer kept for callers that cannot await.
 * Prefer convertMermaidSvgsToImages() for accurate Mermaid export.
 */
const convertSVGsToImages = (container) => {
    const svgSet = new Set([
        ...container.querySelectorAll('.mermaid > svg, .mermaid-diagram > svg'),
        ...container.querySelectorAll(':scope > svg')
    ]);

    const stats = { total: svgSet.size, converted: 0, skipped: 0, errors: 0 };
    if (!svgSet.size) return stats;

    for (const svg of svgSet) {
        try {
            if (!svg.parentNode) { stats.skipped++; continue; }

            const vb = svg.getAttribute('viewBox');
            const attrW = parseFloat(svg.getAttribute('width') || '0');
            const attrH = parseFloat(svg.getAttribute('height') || '0');
            let width = attrW, height = attrH;
            if ((!width || !height) && vb) {
                const parts = vb.split(/[\s,]+/).map(Number);
                if (parts.length === 4) { width = width || parts[2]; height = height || parts[3]; }
            }
            width = Math.max(1, Math.round(width || 400));
            height = Math.max(1, Math.round(height || 300));

            const svgClone = svg.cloneNode(true);
            svgClone.setAttribute('width', String(width));
            svgClone.setAttribute('height', String(height));
            if (!svgClone.getAttribute('xmlns')) {
                svgClone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
            }
            const svgData = new XMLSerializer().serializeToString(svgClone);
            if (/<script[\s>]/i.test(svgData)) { stats.skipped++; continue; }
            const svgDataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgData);

            const canvas = document.createElement('canvas');
            canvas.width = width * 2;
            canvas.height = height * 2;
            const ctx = canvas.getContext('2d');
            if (!ctx) { stats.skipped++; continue; }

            const tmpImg = new Image(width, height);
            tmpImg.src = svgDataUrl;
            if (!tmpImg.complete || !tmpImg.naturalWidth) {
                stats.skipped++;
                continue;
            }

            ctx.scale(2, 2);
            ctx.drawImage(tmpImg, 0, 0, width, height);

            const imgEl = document.createElement('img');
            imgEl.src = canvas.toDataURL('image/png');
            imgEl.style.maxWidth = '100%';
            imgEl.style.height = 'auto';
            svg.parentNode.replaceChild(imgEl, svg);
            stats.converted++;
        } catch (e) {
            console.warn('SVG conversion skipped:', e);
            stats.errors++;
            stats.skipped++;
        }
    }
    return stats;
};

// Enhanced export functions with options
const exportToPDFWithOptions = async () => {
    let workbench = null;
    const abort = new AbortController();
    activeExportAbort = abort;
    const { signal } = abort;
    const { createExportWorkbench, convertMermaidSvgsToImages, pickHtml2CanvasScale, pickExportTimeoutMs, renderWorkbenchToPdf, raceExportJob, destroyExportWorkbench } = await getPdfPrep();

    try {
        const paperSize = document.getElementById('export-paper-size')?.value || 'letter';
        const orientation = document.getElementById('export-orientation')?.value || 'portrait';
        const pageNumbers = document.getElementById('export-page-numbers')?.checked ?? true;
        const headerFooter = document.getElementById('export-header-footer')?.checked ?? false;

        showExportLoading('Preparing PDF document...', 8);
        const element = document.querySelector('#output');
        if (!element) throw new Error('Output element not found');

        const filename = getExportFilename('pdf');
        const title = getActiveDocTitle();
        const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

        const formatMap = {
            'a4': 'a4',
            'letter': 'letter',
            'legal': 'legal',
            'tabloid': [11, 17]
        };

        const widthCss = orientation === 'landscape' ? '10in' : '7.5in';
        updateExportProgress(18, 'Cloning preview for export...');
        workbench = createExportWorkbench(element, { widthCss });

        if (headerFooter) {
            const header = document.createElement('div');
            header.style.cssText = 'font-size:10pt;color:#666;border-bottom:1px solid #ddd;padding-bottom:8px;margin-bottom:16px;';
            header.textContent = `${title} — ${today}`;
            workbench.insertBefore(header, workbench.firstChild);
        }

        if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');

        updateExportProgress(28, 'Preparing diagrams...');
        const svgStats = await convertMermaidSvgsToImages(workbench, {
            signal,
            onProgress: (done, total) => {
                const pct = 28 + Math.round((done / Math.max(total, 1)) * 18);
                updateExportProgress(pct, `Preparing diagrams (${done}/${total})...`);
            }
        });
        if (svgStats.skipped > 0 && svgStats.converted === 0 && svgStats.total > 0) {
            // Fallback sync pass for any leftover SVGs
            convertSVGsToImages(workbench);
        }

        if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');

        const contentHeight = Math.max(workbench.scrollHeight, element.scrollHeight || 0);
        const diagramCount = workbench.querySelectorAll('img[data-export-raster="mermaid"], .mermaid > svg, .mermaid-diagram > svg').length;
        const scale = pickHtml2CanvasScale(contentHeight, { diagramCount });
        const timeoutMs = pickExportTimeoutMs(contentHeight);
        const quality = contentHeight > 28000 ? 0.88 : 0.94;
        const margin = headerFooter ? [0.75, 0.5, 0.75, 0.5] : [0.5, 0.5, 0.5, 0.5];

        updateExportProgress(48, 'Rendering pages...');
        const [html2canvas, JsPDF] = await Promise.all([getHtml2Canvas(), getJsPDF()]);

        const runPdf = async () => {
            const pdf = await renderWorkbenchToPdf(workbench, {
                html2canvas,
                JsPDF,
                format: formatMap[paperSize] || 'letter',
                orientation,
                margin,
                scale,
                quality,
                pageNumbers,
                signal,
                onProgress: (page, totalGuess) => {
                    const pct = 48 + Math.min(40, Math.round((page / Math.max(totalGuess, 1)) * 40));
                    updateExportProgress(pct, `Rendering page ${page} of ~${totalGuess}...`);
                }
            });
            if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
            updateExportProgress(92, 'Saving PDF...');
            pdf.save(filename);
        };

        await raceExportJob(runPdf(), {
            signal,
            timeoutMs,
            label: 'PDF export'
        });

        if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');

        destroyExportWorkbench(workbench);
        workbench = null;
        activeExportAbort = null;
        showToast(`PDF exported: ${filename}`, 'success');
        trackExportCompleted('pdf');
        hideExportLoading();
    } catch (err) {
        destroyExportWorkbench(workbench);
        workbench = null;
        const cancelled = err?.name === 'AbortError' || /cancel/i.test(err?.message || '');
        if (cancelled) {
            failExportLoading('Export cancelled');
            showToast('PDF export cancelled', 'info', 2000);
        } else {
            console.error('PDF export error:', err);
            failExportLoading(err?.message?.slice(0, 80) || 'Failed to export PDF');
            showToast(err?.message?.includes('timed out')
                ? 'PDF export timed out — try HTML export for very large docs'
                : 'Failed to export PDF', 'error');
        }
        activeExportAbort = null;
        document.getElementById('export-confirm-btn')?.classList.remove('exporting');
    }
};

const exportToHTMLWithOptions = async () => {
    const exportCss = await getExportCss();
    const theme = document.getElementById('export-html-theme')?.value || 'light';
    const includeCSS = document.getElementById('export-include-css')?.checked ?? true;
    const minify = document.getElementById('export-minify-html')?.checked ?? false;

    showExportLoading('Generating HTML file...', 40);
    const title = getActiveDocTitle();
    const filename = getExportFilename('html');
    let content;
    try { content = await getPortablePreviewHtml(); }
    catch (error) { failExportLoading('Could not prepare images for HTML export'); showToast(error?.message || 'Could not prepare images for HTML export.', 'error'); return; }

    let themeStyles = '';
    if (theme === 'dark') {
        themeStyles = `
            body { background: #0d1117; color: #c9d1d9; }
            .markdown-body { color: #c9d1d9; }
            .markdown-body h1, .markdown-body h2, .markdown-body h3 { color: #c9d1d9; border-color: #30363d; }
            .markdown-body code { background: #161b22; }
            .markdown-body pre { background: #161b22; }
        `;
    } else if (theme === 'system') {
        themeStyles = `
            @media (prefers-color-scheme: dark) {
                body { background: #0d1117; color: #c9d1d9; }
                .markdown-body { color: #c9d1d9; }
                .markdown-body h1, .markdown-body h2, .markdown-body h3 { color: #c9d1d9; border-color: #30363d; }
            }
        `;
    }

    let html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${includeCSS ? `<style>${exportCss}</style>` : ''}
<style>
body { background: #ffffff; color: #24292e; }
.markdown-body { box-sizing: border-box; min-width: 200px; max-width: 980px; margin: 0 auto; padding: 45px; }
@media (max-width: 767px) { .markdown-body { padding: 15px; } }
${themeStyles}
</style>
</head>
<body class="markdown-body">
${content}
</body>
</html>`;

    if (minify) {
        html = html.replace(/\s+/g, ' ').replace(/>\s+</g, '><').trim();
    }

    try {
        updateExportProgress(80, 'Preparing download...');
        const blob = new Blob([html], { type: 'text/html' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`HTML exported: ${filename}`, 'success');
        trackExportCompleted('html');
        hideExportLoading();
    } catch (err) {
        console.error('HTML export error:', err);
        failExportLoading('Failed to export HTML');
        showToast('Failed to export HTML', 'error');
    }
};

const exportToPNGWithOptions = async () => {
    const { stripExportChrome, convertMermaidSvgsToImages, raceExportJob, captureSubtreeCanvas, pickExportTimeoutMs } = await getPdfPrep();
    const widthInput = document.getElementById('export-image-width')?.value || '1200 px';
    const resolution = parseInt(document.getElementById('export-resolution')?.value || '2');
    const transparentBg = document.getElementById('export-transparent-bg')?.checked ?? false;
    const includeShadow = document.getElementById('export-include-shadow')?.checked ?? true;

    // Parse width value
    const width = parseInt(widthInput.replace(/[^0-9]/g, '')) || 1200;

    const abort = new AbortController();
    activeExportAbort = abort;
    const { signal } = abort;

    showExportLoading('Capturing document as image...', 20);
    const element = document.querySelector('#output');
    const filename = getExportFilename('png');

    // Create a wrapper for shadow effect if needed
    const wrapper = document.createElement('div');
    wrapper.style.cssText = `
        display: inline-block;
        background: ${transparentBg ? 'transparent' : '#ffffff'};
        ${includeShadow ? 'padding: 40px; box-shadow: 0 10px 40px rgba(0,0,0,0.2);' : ''}
        border-radius: ${includeShadow ? '8px' : '0'};
        width: ${width}px;
        overflow: hidden;
    `;

    // Clone content
    const clone = element.cloneNode(true);
    stripExportChrome(clone);
    clone.style.width = '100%';
    clone.style.maxWidth = 'none';
    wrapper.appendChild(clone);

    // Append to body temporarily
    wrapper.style.position = 'absolute';
    wrapper.style.left = '-9999px';
    document.body.appendChild(wrapper);

    try {
        updateExportProgress(35, 'Preparing diagrams...');
        const pngSvgStats = await convertMermaidSvgsToImages(wrapper, { signal });
        if (pngSvgStats.skipped > 0) {
            convertSVGsToImages(wrapper);
        }
        if (pngSvgStats.skipped > 0 && pngSvgStats.converted === 0) {
            showToast(`Skipped ${pngSvgStats.skipped} SVG(s) during image prep`, 'info', 2400);
        }

        if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');

        updateExportProgress(60, 'Rendering image canvas...');
        const html2canvas = await getHtml2Canvas();
        const canvas = await raceExportJob(
            captureSubtreeCanvas(html2canvas, wrapper, {
                scale: resolution,
                backgroundColor: transparentBg ? null : (includeShadow ? '#f5f5f5' : '#ffffff'),
                width: includeShadow ? width + 80 : width,
                windowWidth: width + (includeShadow ? 80 : 0)
            }),
            { signal, timeoutMs: pickExportTimeoutMs(wrapper.scrollHeight), label: 'Image export' }
        );

        if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');

        updateExportProgress(90, 'Finalizing image...');
        if (wrapper.parentNode) document.body.removeChild(wrapper);

        const link = document.createElement('a');
        link.download = filename;
        link.href = canvas.toDataURL('image/png');
        link.click();
        activeExportAbort = null;
        showToast(`Image exported: ${filename}`, 'success');
        trackExportCompleted('png');
        hideExportLoading();
    } catch (err) {
        if (wrapper.parentNode) document.body.removeChild(wrapper);
        activeExportAbort = null;
        const cancelled = err?.name === 'AbortError' || /cancel/i.test(err?.message || '');
        if (cancelled) {
            failExportLoading('Export cancelled');
            showToast('Image export cancelled', 'info', 2000);
        } else {
            console.error('PNG export error:', err);
            failExportLoading('Failed to export image');
            showToast('Failed to export image', 'error');
        }
        document.getElementById('export-confirm-btn')?.classList.remove('exporting');
    }
};

const printDocumentWithOptions = async () => {
    const exportCss = await getExportCss();
    const paperSize = document.getElementById('print-paper-size')?.value || 'a4';
    const orientation = document.getElementById('print-orientation')?.value || 'portrait';
    const margins = document.getElementById('print-margins')?.value || 'default';
    const printScaleEl = document.getElementById('print-scale');
    const scaleValue = printScaleEl?.value || 'fit';
    const customScale = parseInt(printScaleEl?.dataset.customScale || '100', 10);
    const scaleMap = {
        fit: 100,
        actual: 100,
        custom: Number.isNaN(customScale) ? 100 : customScale
    };
    const scale = scaleMap[scaleValue] || parseInt(scaleValue, 10) || 100;

    showExportLoading('Preparing print dialog...', 50);
    const content = document.getElementById('output').innerHTML;
    const title = getActiveDocTitle();

    const marginMap = {
        'default': '20mm',
        'none': '0',
        'narrow': '10mm',
        'moderate': '15mm'
    };

    const printWindow = window.open('', '_blank');
    if (!printWindow) {
        failExportLoading('Popup blocked');
        showToast('Popup blocked. Please allow popups and try again.', 'error');
        return;
    }
    printWindow.document.write(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>${escapeHtml(title)}</title>
            <style>${exportCss}</style>
            <style>
                @page {
                    size: ${paperSize} ${orientation};
                    margin: ${marginMap[margins]};
                }
                body { 
                    padding: 20px; 
                    transform: scale(${scale / 100});
                    transform-origin: top left;
                }
                .markdown-body { max-width: 800px; margin: 0 auto; }
                @media print {
                    body { padding: 0; transform: none; }
                    .markdown-body { max-width: none; }
                }
                pre, code { background: #f6f8fa; }
                pre { padding: 16px; border-radius: 6px; overflow-x: auto; }
                table { border-collapse: collapse; width: 100%; }
                th, td { border: 1px solid #d0d7de; padding: 8px 12px; }
                th { background: #f6f8fa; }
                blockquote { border-left: 4px solid #d0d7de; padding-left: 16px; margin-left: 0; color: #656d76; }
                img { max-width: 100%; height: auto; }
            </style>
        </head>
        <body class="markdown-body">
            ${content}
        </body>
        </html>
    `);
    printWindow.document.close();
    printWindow.focus();
    setTimeout(() => {
        printWindow.print();
        printWindow.close();
    }, 500);
    showToast('Print dialog opened', 'info');
    hideExportLoading();
};

// Download Markdown with options
const downloadMarkdownWithOptions = async () => {
    showExportLoading('Preparing Markdown file...', 50);
    const filename = getExportFilename('md');
    try {
        const content = await localMediaStore.portableMarkdown(editor?.getValue() ?? '', imageStore);
        updateExportProgress(80, 'Downloading...');
        const blob = new Blob([content], { type: 'text/markdown' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`Markdown downloaded: ${filename}`, 'success');
        trackExportCompleted('md');
        hideExportLoading();
    } catch (err) {
        console.error('Markdown export error:', err);
        failExportLoading('Failed to export Markdown');
        showToast('Failed to export Markdown', 'error');
    }
};

// Export DOCX with options
const exportToDOCXWithOptions = async () => {
    const title = getActiveDocTitle();
    const filename = getExportFilename('doc');
    showExportLoading('Generating Word document...', 40);
    let content;
    try { content = await getPortablePreviewHtml(); }
    catch (error) { failExportLoading('Could not prepare images for Word export'); showToast(error?.message || 'Could not prepare images for Word export.', 'error'); return; }

    const html = `<!DOCTYPE html>
<html xmlns:o='urn:schemas-microsoft-com:office:office' xmlns:w='urn:schemas-microsoft-com:office:word' xmlns='http://www.w3.org/TR/REC-html40'>
<head>
<meta charset='utf-8'>
<title>${title}</title>
<!--[if gte mso 9]>
<xml>
<w:WordDocument>
<w:View>Print</w:View>
<w:Zoom>100</w:Zoom>
<w:DoNotOptimizeForBrowser/>
</w:WordDocument>
</xml>
<![endif]-->
<style>
    @page { 
        size: letter;
        margin: 1in;
    }
    body { 
        font-family: 'Calibri', 'Arial', sans-serif; 
        font-size: 11pt; 
        line-height: 1.6; 
        color: #333;
    }
    h1 { font-size: 26pt; color: #1a1a1a; margin-top: 24pt; margin-bottom: 12pt; font-weight: 600; }
    h2 { font-size: 20pt; color: #333; margin-top: 20pt; margin-bottom: 10pt; font-weight: 600; }
    h3 { font-size: 14pt; color: #444; margin-top: 16pt; margin-bottom: 8pt; font-weight: 600; }
    h4, h5, h6 { font-size: 12pt; color: #555; margin-top: 12pt; margin-bottom: 6pt; font-weight: 600; }
    p { margin: 0 0 12pt 0; }
    pre, code { 
        font-family: 'Consolas', 'Courier New', monospace; 
        background: #f5f5f5; 
        padding: 2pt 4pt;
        font-size: 10pt;
    }
    pre { 
        padding: 10pt; 
        border: 1pt solid #ddd; 
        border-radius: 4pt;
        white-space: pre-wrap;
        margin: 12pt 0;
    }
    table { 
        border-collapse: collapse; 
        width: 100%; 
        margin: 12pt 0;
    }
    th, td { 
        border: 1pt solid #bbb; 
        padding: 8pt 10pt; 
        text-align: left;
    }
    th { background: #f0f0f0; font-weight: 600; }
    blockquote { 
        border-left: 3pt solid #ccc; 
        padding-left: 12pt; 
        margin: 12pt 0 12pt 0;
        color: #666; 
        font-style: italic;
    }
    ul, ol { margin: 6pt 0 12pt 24pt; padding: 0; }
    li { margin: 4pt 0; }
    a { color: #0366d6; text-decoration: underline; }
    hr { border: none; border-top: 1pt solid #ddd; margin: 24pt 0; }
    img { max-width: 100%; height: auto; }
</style>
</head>
<body>
${content}
</body>
</html>`;

    try {
        const blob = new Blob([html], { type: 'application/msword' });
        updateExportProgress(80, 'Preparing download...');
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`Word (.doc) exported: ${filename}`, 'success');
        trackExportCompleted('doc');
        hideExportLoading();
    } catch (err) {
        console.error('DOCX export error:', err);
        failExportLoading('Failed to export Word (.doc)');
        showToast('Failed to export Word (.doc)', 'error');
    }
};

// Export TXT with options
const exportToTXTWithOptions = () => {
    const wordWrap = document.getElementById('export-word-wrap')?.checked ?? true;
    const includeFrontmatter = document.getElementById('export-frontmatter')?.checked ?? false;

    showExportLoading('Converting to plain text...', 40);
    const content = editor?.getValue() ?? '';
    const title = getActiveDocTitle();
    const today = new Date().toISOString().split('T')[0];

    // Size guard: TXT export runs a dozen synchronous regex passes over the
    // entire document. For very large docs, warn the user and continue (the
    // export still works, it just may take a moment) instead of freezing
    // silently. We deliberately do NOT block — that would be worse UX than a
    // slow-but-successful export.
    if (content.length > TXT_WARN_BYTES) {
        showToast(
            `Large document (${(content.length / 1024 / 1024).toFixed(1)} MB) — TXT export may take a moment`,
            'warning',
            3000
        );
    }

    // Phase 3.2: canonical converter — identical output to preview + quick export.
    const plainText = markdownToPlainText(content, {
        wordWrap,
        includeFrontmatter,
        title,
        dateStr: today
    });

    const filename = getExportFilename('txt');
    try {
        updateExportProgress(80, 'Preparing download...');
        const blob = new Blob([plainText], { type: 'text/plain' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        showToast(`Text exported: ${filename}`, 'success');
        trackExportCompleted('txt');
        hideExportLoading();
    } catch (err) {
        console.error('TXT export error:', err);
        failExportLoading('Failed to export TXT');
        showToast('Failed to export TXT', 'error');
    }
};

// ----- import utils -----

const importFile = () => {
    const fileInput = document.querySelector('#file-input');
    fileInput.click();
};

const handleFileImport = (event) => {
    const file = event.target.files[0];
    if (!file) return;

    // Guard against OOM/freeze on very large text imports. Mirrors the guard
    // already applied in src/features/import/index.js so both import entry
    // points reject oversized files instead of reading the whole thing in.
    const MAX_IMPORT_BYTES = 5 * 1024 * 1024; // 5 MB
    if (file.size > MAX_IMPORT_BYTES) {
        showToast(
            `File "${file.name}" is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Max 5 MB.`,
            'error'
        );
        event.target.value = '';
        return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
        const content = e.target.result;
        if (!editor) {
            // Editor not ready yet — queue the import until EDITOR_READY
            pendingEditorActions.push(() => {
                editor?.setValue(content);
                editor?.revealPosition({ lineNumber: 1, column: 1 });
                editor?.focus();
            });
            return;
        }
        editor?.setValue(content);
        editor?.revealPosition({ lineNumber: 1, column: 1 });
        editor?.focus();
        hasEdited = true;
        setHasEdited(true);
        showToast(`File "${file.name}" imported successfully!`, 'success');
    };
    reader.onerror = () => {
        showToast('Failed to import file', 'error');
    };
    reader.readAsText(file);

    // Reset file input
    event.target.value = '';
};

// ----- image upload -----

const setupImageUpload = () => {
    const imageInput = document.querySelector('#image-input');
    const editorElement = document.querySelector('#editor');

    // Handle image button click
    document.getElementById('toolbar-image').addEventListener('click', (e) => {
        e.preventDefault();
        imageInput.click();
    });

    // Handle image file selection
    imageInput.addEventListener('change', handleImageUpload);
    imageInput.dataset.ready = 'true';

    // Drag and drop support
    editorElement.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        editorElement.classList.add('drag-over');
    });

    editorElement.addEventListener('dragleave', (e) => {
        e.preventDefault();
        e.stopPropagation();
        editorElement.classList.remove('drag-over');
    });

    editorElement.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        editorElement.classList.remove('drag-over');

        const files = e.dataTransfer.files;
        if (files.length > 0) {
            handleImageDrop(files);
        }
    });
};

const handleImageUpload = (event) => {
    const file = event.target.files[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
        showToast('Please select an image file', 'error');
        return;
    }

    processImageFile(file);
    event.target.value = '';
};

const handleImageDrop = (files) => {
    for (const file of files) {
        if (file.type.startsWith('image/')) {
            processImageFile(file);
        }
    }
};

// Focus traps for key static modals (Phase 4 a11y)
let exportModalFocusTrap = null;
let helpModalFocusTrap = null;
let settingsModalFocusTrap = null;

// Validate image file signature (magic bytes) — shared util
// (local alias kept for call sites / clarity)
const validateImageSignatureLocal = validateImageSignature;

const processImageFile = (file) => {
    // Check file size (configurable max size)
    const maxSize = APP_CONFIG.MAX_IMAGE_SIZE_MB * 1024 * 1024;
    if (file.size > maxSize) {
        showToast(`Image size should be less than ${APP_CONFIG.MAX_IMAGE_SIZE_MB}MB`, 'error');
        return;
    }

    // Validate file type by checking extension against allowed types
    if (!APP_CONFIG.ALLOWED_IMAGE_TYPES.includes(file.type)) {
        showToast('Please select a valid image file (JPEG, PNG, GIF, WebP, or SVG)', 'error');
        return;
    }

    showToast('Processing image...', 'info', 1500);

    // For SVG files, sanitize the content before creating data URL
    if (file.type === 'image/svg+xml') {
        const textReader = new FileReader();
        textReader.onload = (e) => {
            const cleanDataUrl = sanitizeSvgToDataUrl(e.target.result);
            if (!cleanDataUrl) {
                showToast('SVG rejected: empty or unsafe content', 'error');
                return;
            }
            void insertImageIntoEditor(file, cleanDataUrl);
        };
        textReader.onerror = () => {
            showToast('Failed to process SVG image', 'error');
        };
        textReader.readAsText(file);
        return;
    }

    // For non-SVG images, read as ArrayBuffer and verify magic bytes
    const reader = new FileReader();
    reader.onload = async (e) => {
        const buffer = e.target.result;
        if (!validateImageSignatureLocal(buffer, file.type)) {
            showToast('Invalid image file: file content does not match its type', 'error');
            return;
        }

        try {
            const dataUrl = await safeBase64FromArrayBuffer(buffer, file.type);
            await insertImageIntoEditor(file, dataUrl);
        } catch {
            showToast('Failed to process image', 'error');
        }
    };

    reader.onerror = () => {
        showToast('Failed to process image', 'error');
    };

    reader.readAsArrayBuffer(file);
};

// Helper: insert image reference into editor after processing
const insertImageIntoEditor = async (file, base64Image) => {
    const selection = editor?.getSelection();
    const targetDocId = activeDocId;
    const targetModel = editor?.getModel();
    const targetVersion = targetModel?.getVersionId();
    const fileName = sanitizeMarkdownAlt(file.name.replace(/\.[^/.]+$/, "")); // Remove extension + escape alt text

    // Generate short unique ID and store base64 in the image store (LRU-capped)
    const imgId = 'img_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
    let blob;
    try { blob = await localMediaStore.putDataUrl(imgId, base64Image); }
    catch (error) {
        console.warn('[Markups] Local image persistence failed:', error?.name || 'UnknownError');
        showToast('Could not save this image locally. It was not inserted; export a backup or free up browser storage.', 'error');
        return;
    }
    if (activeDocId !== targetDocId || editor?.getModel() !== targetModel || targetModel?.getVersionId() !== targetVersion) {
        showToast('The document changed while the image was being saved. Please insert it again.', 'warning');
        return;
    }
    imageStoreSet(imgId, URL.createObjectURL(blob));

    // Insert short readable reference instead of enormous base64 string
    const markdown = `![${fileName}](markups-img:${imgId})`;

    editor?.executeEdits('image-upload', [{
        range: selection,
        text: markdown
    }]);

    editor?.focus();
    showToast('Image inserted successfully!', 'success');
};

// ----- dark mode -----

const initDarkMode = (settings) => {
    const checkbox = document.querySelector('#dark-mode-checkbox');
    const toggleBtn = document.querySelector('#dark-mode-toggle');

    checkbox.checked = settings;
    darkMode = settings;
    applyDarkMode(settings);

    checkbox.addEventListener('change', (event) => {
        const checked = event.currentTarget.checked;
        darkMode = checked;
        applyDarkMode(checked);
        saveDarkModeSettings(checked);
    });

    // Dark mode quick toggle button in header
    if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
            darkMode = !darkMode;
            checkbox.checked = darkMode;
            applyDarkMode(darkMode);
            saveDarkModeSettings(darkMode);
            showToast(darkMode ? 'Dark mode enabled' : 'Light mode enabled', 'info', 1500);
        });
    }
};

const applyDarkMode = (enabled) => {
    if (enabled) {
        document.body.classList.add('dark-mode');
        monaco?.editor.setTheme('vs-dark');
    } else {
        document.body.classList.remove('dark-mode');
        monaco?.editor.setTheme('vs');
    }
};

// Alias used by settings handlers (dark-mode checkbox + initial load).
// Defined here so both entry points share the same implementation.
function toggleDarkMode(enabled) {
    applyDarkMode(enabled);
}

// ----- settings modal -----

// Settings state storage
const SETTINGS_STORAGE_KEY = 'markdown_editor_settings';

const loadSettings = () => {
    try {
        const saved = localStorage.getItem(SETTINGS_STORAGE_KEY);
        if (!saved) return getDefaultSettings();
        const parsed = JSON.parse(saved);
        const defaults = getDefaultSettings();
        return {
            ...defaults,
            ...parsed,
            general: { ...defaults.general, ...(parsed.general || {}) },
            editor: { ...defaults.editor, ...(parsed.editor || {}) },
            preview: { ...defaults.preview, ...(parsed.preview || {}) }
        };
    } catch {
        return getDefaultSettings();
    }
};

const getDefaultSettings = () => ({
    general: {
        darkMode: false,
        autoSave: true,
        scrollSync: true
    },
    editor: {
        fontFamily: 'JetBrains Mono',
        fontSize: 14,
        lineHeight: 1.6,
        tabSize: 2,
        wordWrap: true,
        lineNumbers: true,
        minimap: false,
        bracketMatching: true,
        keybindings: 'default'
    },
    preview: {
        livePreview: true,
        syntaxHighlight: true,
        mathRendering: true,
        mermaid: true,
        frontMatterCard: true,
        videoMode: 'smart',
        imageMode: 'smart'
    },
    theme: 'vs-dark'
});

const saveSettings = (settings) => {
    try {
        localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    } catch (e) {
        console.error('Failed to save settings:', e);
    }
};

let currentSettings = loadSettings();

const setupSettingsModal = () => {
    const settingsBtn = document.querySelector('#settings-btn');
    const modal = document.querySelector('#settings-modal');
    const overlay = document.querySelector('#settings-modal-overlay');
    const closeBtn = document.querySelector('#settings-close');
    const saveBtn = document.querySelector('#settings-save-btn');
    const resetBtn = document.querySelector('#settings-reset-btn');

    // Tab navigation
    const navItems = document.querySelectorAll('.settings-nav-item');
    const tabPanels = document.querySelectorAll('.settings-tab-panel');

    // Panel titles and descriptions
    const panelInfo = {
        general: { title: 'General Settings', desc: 'Configure your general preferences and application behavior.' },
        editor: { title: 'Editor Settings', desc: 'Customize the code editor appearance and behavior.' },
        preview: { title: 'Preview Settings', desc: 'Configure the markdown preview options.' },
        themes: { title: 'Themes', desc: 'Choose your preferred color theme for the editor.' },
        keyboard: { title: 'Keyboard Shortcuts', desc: 'View and customize keyboard shortcuts.' },
        about: { title: 'About', desc: 'Information about Markdown Live Preview.' }
    };

    // Open modal
    if (settingsBtn && modal) {
        settingsBtn.addEventListener('click', (e) => {
            e.preventDefault();
            openSettingsModal();
        });
    }

    const openSettingsModal = () => {
        modal.classList.add('active');
        overlay.classList.add('active');
        loadSettingsUI();
        settingsModalFocusTrap?.deactivate();
        settingsModalFocusTrap = createFocusTrap(modal, { onEscape: () => closeSettingsModal() });
        settingsModalFocusTrap.activate();
    };

    const closeSettingsModal = () => {
        settingsModalFocusTrap?.deactivate();
        settingsModalFocusTrap = null;
        modal.classList.remove('active');
        overlay.classList.remove('active');
    };

    // Close handlers
    if (closeBtn) {
        closeBtn.addEventListener('click', closeSettingsModal);
    }

    if (overlay) {
        overlay.addEventListener('click', closeSettingsModal);
    }

    // Close on Escape
    trackedAddEventListener(document, 'keydown', (e) => {
        if (e.key === 'Escape' && modal.classList.contains('active')) {
            closeSettingsModal();
        }
    });

    // Tab switching
    navItems.forEach(item => {
        item.addEventListener('click', () => {
            const tabName = item.dataset.tab;

            // Update nav active state
            navItems.forEach(n => n.classList.remove('active'));
            item.classList.add('active');

            // Update panel visibility
            tabPanels.forEach(panel => {
                panel.classList.remove('active');
                if (panel.id === `settings-tab-${tabName}`) {
                    panel.classList.add('active');
                }
            });

            // Update header
            const titleEl = document.getElementById('settings-panel-title');
            const descEl = document.getElementById('settings-panel-description');
            if (titleEl && panelInfo[tabName]) {
                titleEl.textContent = panelInfo[tabName].title;
            }
            if (descEl && panelInfo[tabName]) {
                descEl.textContent = panelInfo[tabName].desc;
            }
        });
    });

    // Load settings into UI
    const loadSettingsUI = () => {
        // General
        setCheckbox('dark-mode-checkbox', document.body.classList.contains('dark-mode'));
        setCheckbox('auto-save-checkbox', currentSettings.general.autoSave);
        setCheckbox('sync-scroll-checkbox', currentSettings.general.scrollSync);

        // Editor
        setDropdown('font-family-dropdown', currentSettings.editor.fontFamily);
        setDropdown('font-size-dropdown', currentSettings.editor.fontSize);
        setDropdown('line-height-dropdown', currentSettings.editor.lineHeight);
        setDropdown('tab-size-dropdown', currentSettings.editor.tabSize);
        setCheckbox('word-wrap-checkbox', currentSettings.editor.wordWrap);
        setCheckbox('line-numbers-checkbox', currentSettings.editor.lineNumbers);
        setCheckbox('minimap-checkbox', currentSettings.editor.minimap);
        setCheckbox('bracket-matching-checkbox', currentSettings.editor.bracketMatching);
        setDropdown('editor-keybindings-dropdown', currentSettings.editor.keybindings);

        // Preview
        setCheckbox('live-preview-checkbox', currentSettings.preview.livePreview);
        setCheckbox('syntax-highlight-checkbox', currentSettings.preview.syntaxHighlight);
        setCheckbox('math-rendering-checkbox', currentSettings.preview.mathRendering);
        setCheckbox('mermaid-checkbox', currentSettings.preview.mermaid);
        setCheckbox('front-matter-checkbox', currentSettings.preview.frontMatterCard !== false);
        setDropdown('video-mode-dropdown', currentSettings.preview.videoMode || 'smart');

        // Theme
        const themeRadios = document.querySelectorAll('input[name="editor-theme"]');
        themeRadios.forEach(radio => {
            radio.checked = (radio.value === currentSettings.theme);
        });
    };

    const setCheckbox = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.checked = value;
    };

    const setDropdown = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.value = value;
    };

    // Setup all settings event listeners
    setupGeneralSettings();
    setupEditorSettings();
    setupPreviewSettings();
    setupThemeSettings();
    setupKeyboardSearch();

    // Save button
    if (saveBtn) {
        saveBtn.addEventListener('click', () => {
            saveSettings(currentSettings);
            showToast('Settings saved successfully!', 'success', 2000);
            closeSettingsModal();
        });
    }

    // Reset button
    if (resetBtn) {
        resetBtn.addEventListener('click', () => {
            if (confirm('Are you sure you want to reset all settings to defaults?')) {
                currentSettings = getDefaultSettings();
                applyAllSettings();
                loadSettingsUI();
                saveSettings(currentSettings);
                showToast('Settings reset to defaults', 'info', 2000);
            }
        });
    }
};

const setupGeneralSettings = () => {
    // Dark mode toggle
    const darkModeCheckbox = document.getElementById('dark-mode-checkbox');
    if (darkModeCheckbox) {
        darkModeCheckbox.addEventListener('change', (e) => {
            currentSettings.general.darkMode = e.target.checked;
            toggleDarkMode(e.target.checked);
        });
    }

    // Auto save toggle
    const autoSaveCheckbox = document.getElementById('auto-save-checkbox');
    if (autoSaveCheckbox) {
        autoSaveCheckbox.addEventListener('change', (e) => {
            currentSettings.general.autoSave = e.target.checked;
            showToast(e.target.checked ? 'Auto save enabled' : 'Auto save disabled', 'info', 1500);
        });
    }

    // Scroll sync toggle
    const syncScrollCheckbox = document.getElementById('sync-scroll-checkbox');
    if (syncScrollCheckbox) {
        syncScrollCheckbox.addEventListener('change', (e) => {
            currentSettings.general.scrollSync = e.target.checked;
            scrollBarSync = e.target.checked;
            scrollSync.setEnabled(e.target.checked);
            showToast(e.target.checked ? 'Scroll sync enabled' : 'Scroll sync disabled', 'info', 1500);
        });
    }
};

const setupEditorSettings = () => {
    // Font family
    const fontFamilyDropdown = document.getElementById('font-family-dropdown');
    if (fontFamilyDropdown) {
        fontFamilyDropdown.addEventListener('change', (e) => {
            currentSettings.editor.fontFamily = e.target.value;
            editor?.updateOptions({ fontFamily: e.target.value });
            showToast(`Font: ${e.target.value}`, 'info', 1500);
        });
    }

    // Font size
    const fontSizeDropdown = document.getElementById('font-size-dropdown');
    if (fontSizeDropdown) {
        fontSizeDropdown.addEventListener('change', (e) => {
            const size = parseInt(e.target.value);
            currentSettings.editor.fontSize = size;
            editor?.updateOptions({ fontSize: size });
            showToast(`Font size: ${size}px`, 'info', 1500);
        });
    }

    // Line height
    const lineHeightDropdown = document.getElementById('line-height-dropdown');
    if (lineHeightDropdown) {
        lineHeightDropdown.addEventListener('change', (e) => {
            const height = parseFloat(e.target.value);
            currentSettings.editor.lineHeight = height;
            editor?.updateOptions({ lineHeight: height * 14 }); // Monaco uses pixels
            showToast(`Line height: ${height}`, 'info', 1500);
        });
    }

    // Tab size
    const tabSizeDropdown = document.getElementById('tab-size-dropdown');
    if (tabSizeDropdown) {
        tabSizeDropdown.addEventListener('change', (e) => {
            const size = parseInt(e.target.value);
            currentSettings.editor.tabSize = size;
            editor?.updateOptions({ tabSize: size });
            showToast(`Tab size: ${size} spaces`, 'info', 1500);
        });
    }

    // Word wrap
    const wordWrapCheckbox = document.getElementById('word-wrap-checkbox');
    if (wordWrapCheckbox) {
        wordWrapCheckbox.addEventListener('change', (e) => {
            currentSettings.editor.wordWrap = e.target.checked;
            editor?.updateOptions({ wordWrap: e.target.checked ? 'on' : 'off' });
            showToast(e.target.checked ? 'Word wrap enabled' : 'Word wrap disabled', 'info', 1500);
        });
    }

    // Line numbers
    const lineNumbersCheckbox = document.getElementById('line-numbers-checkbox');
    if (lineNumbersCheckbox) {
        lineNumbersCheckbox.addEventListener('change', (e) => {
            currentSettings.editor.lineNumbers = e.target.checked;
            editor?.updateOptions({ lineNumbers: e.target.checked ? 'on' : 'off' });
            showToast(e.target.checked ? 'Line numbers enabled' : 'Line numbers disabled', 'info', 1500);
        });
    }

    // Minimap
    const minimapCheckbox = document.getElementById('minimap-checkbox');
    if (minimapCheckbox) {
        minimapCheckbox.addEventListener('change', (e) => {
            currentSettings.editor.minimap = e.target.checked;
            editor?.updateOptions({ minimap: { enabled: e.target.checked } });
            showToast(e.target.checked ? 'Minimap enabled' : 'Minimap disabled', 'info', 1500);
        });
    }

    // Bracket matching
    const bracketMatchingCheckbox = document.getElementById('bracket-matching-checkbox');
    if (bracketMatchingCheckbox) {
        bracketMatchingCheckbox.addEventListener('change', (e) => {
            currentSettings.editor.bracketMatching = e.target.checked;
            editor?.updateOptions({ matchBrackets: e.target.checked ? 'always' : 'never' });
            showToast(e.target.checked ? 'Bracket matching enabled' : 'Bracket matching disabled', 'info', 1500);
        });
    }

    // Keybindings
    const keybindingsDropdown = document.getElementById('editor-keybindings-dropdown');
    if (keybindingsDropdown) {
        keybindingsDropdown.addEventListener('change', (e) => {
            currentSettings.editor.keybindings = e.target.value || 'default';
            saveSettings(currentSettings);
            applyKeybindingsSetting();
            showToast(`Keybindings: ${e.target.value}`, 'info', 1500);
        });
    }
};

const setupPreviewSettings = () => {
    // Live preview
    const livePreviewCheckbox = document.getElementById('live-preview-checkbox');
    if (livePreviewCheckbox) {
        livePreviewCheckbox.addEventListener('change', (e) => {
            currentSettings.preview.livePreview = e.target.checked;
            showToast(e.target.checked ? 'Live preview enabled' : 'Live preview disabled', 'info', 1500);
        });
    }

    // Syntax highlighting
    const syntaxHighlightCheckbox = document.getElementById('syntax-highlight-checkbox');
    if (syntaxHighlightCheckbox) {
        syntaxHighlightCheckbox.addEventListener('change', (e) => {
            currentSettings.preview.syntaxHighlight = e.target.checked;
            updatePreview();
            showToast(e.target.checked ? 'Syntax highlighting enabled' : 'Syntax highlighting disabled', 'info', 1500);
        });
    }

    // Math rendering
    const mathRenderingCheckbox = document.getElementById('math-rendering-checkbox');
    if (mathRenderingCheckbox) {
        mathRenderingCheckbox.addEventListener('change', (e) => {
            currentSettings.preview.mathRendering = e.target.checked;
            updatePreview();
            showToast(e.target.checked ? 'Math rendering enabled' : 'Math rendering disabled', 'info', 1500);
        });
    }

    // Mermaid diagrams
    const mermaidCheckbox = document.getElementById('mermaid-checkbox');
    if (mermaidCheckbox) {
        mermaidCheckbox.addEventListener('change', (e) => {
            currentSettings.preview.mermaid = e.target.checked;
            updatePreview();
            showToast(e.target.checked ? 'Mermaid diagrams enabled' : 'Mermaid diagrams disabled', 'info', 1500);
        });
    }

    const frontMatterCheckbox = document.getElementById('front-matter-checkbox');
    if (frontMatterCheckbox) {
        frontMatterCheckbox.addEventListener('change', (e) => {
            currentSettings.preview.frontMatterCard = e.target.checked;
            updatePreview();
            showToast(e.target.checked ? 'Front matter card enabled' : 'Front matter card disabled', 'info', 1500);
        });
    }

    // Default video embed behavior
    const videoModeDropdown = document.getElementById('video-mode-dropdown');
    if (videoModeDropdown) {
        videoModeDropdown.addEventListener('change', (e) => {
            currentSettings.preview.videoMode = e.target.value || 'smart';
            saveSettings(currentSettings);
            updatePreview();
            showToast(`Video embeds: ${currentSettings.preview.videoMode}`, 'info', 1500);
        });
    }
};

const setupThemeSettings = () => {
    const themeRadios = document.querySelectorAll('input[name="editor-theme"]');
    themeRadios.forEach(radio => {
        radio.addEventListener('change', (e) => {
            if (e.target.checked) {
                const theme = e.target.value;
                currentSettings.theme = theme;
                currentTheme = theme;
                applyTheme(theme);
                saveThemeSettings(theme);
                showToast(`Theme: ${getThemeName(theme)}`, 'success', 2000);
            }
        });
    });
};

const setupKeyboardSearch = () => {
    const searchInput = document.getElementById('shortcuts-search-input');
    if (searchInput) {
        searchInput.addEventListener('input', (e) => {
            const query = e.target.value.toLowerCase();
            const shortcutItems = document.querySelectorAll('.shortcut-item');

            shortcutItems.forEach(item => {
                const action = item.querySelector('.shortcut-action');
                if (action) {
                    const text = action.textContent.toLowerCase();
                    item.style.display = text.includes(query) ? 'flex' : 'none';
                }
            });
        });
    }
};

const applyAllSettings = () => {
    // Apply dark mode
    toggleDarkMode(currentSettings.general.darkMode);

    // Apply editor settings
    if (editor) {
        editor?.updateOptions({
            fontFamily: currentSettings.editor.fontFamily,
            fontSize: currentSettings.editor.fontSize,
            lineHeight: currentSettings.editor.lineHeight * 14,
            tabSize: currentSettings.editor.tabSize,
            wordWrap: currentSettings.editor.wordWrap ? 'on' : 'off',
            lineNumbers: currentSettings.editor.lineNumbers ? 'on' : 'off',
            minimap: { enabled: currentSettings.editor.minimap },
            matchBrackets: currentSettings.editor.bracketMatching ? 'always' : 'never'
        });
    }

    // Apply theme
    currentTheme = currentSettings.theme;
    applyTheme(currentSettings.theme);

    // Update preview
    updatePreview();
};

// Feature 3: Vim keybindings
let vimMode = null;

const revertKeybindingsToDefault = (message) => {
    currentSettings.editor.keybindings = 'default';
    const dropdown = document.getElementById('editor-keybindings-dropdown');
    if (dropdown) dropdown.value = 'default';
    saveSettings(currentSettings);
    if (message) showToast(message, 'warning');
};

const applyKeybindingsSetting = async () => {
    const statusEl = document.getElementById('vim-status');
    if (vimMode) {
        try { vimMode.dispose(); } catch (_e) { /* ignore */ }
        vimMode = null;
    }
    if (!statusEl) return;
    statusEl.textContent = '';
    statusEl.classList.add('hidden');

    if (currentSettings.editor.keybindings === 'vim' && editor) {
        let initVimMode;
        try {
            const mod = await import('monaco-vim');
            initVimMode = mod.initVimMode || mod.default?.initVimMode || mod.default;
        } catch (_e) {
            console.warn('monaco-vim not available:', _e);
            revertKeybindingsToDefault('Vim keybindings could not be loaded');
            return;
        }
        if (typeof initVimMode !== 'function') {
            revertKeybindingsToDefault('Vim keybindings could not be loaded');
            return;
        }
        try {
            vimMode = initVimMode(editor, statusEl);
            statusEl.classList.remove('hidden');
        } catch (_e) {
            console.warn('Failed to init vim mode:', _e);
            revertKeybindingsToDefault('Vim keybindings failed to start');
        }
    }
};

const setupVimKeybindings = () => {
    applyKeybindingsSetting().catch((_e) => { /* ignore */ });
};

// ----- theme switching -----

const initThemeSelector = (savedTheme) => {
    const themeRadios = document.querySelectorAll('input[name="editor-theme"]');

    // Check for system preference if no saved theme
    if (!savedTheme) {
        const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        savedTheme = prefersDark ? 'vs-dark' : 'vs';
    }

    currentTheme = savedTheme;
    currentSettings.theme = savedTheme;

    // Set the correct radio button
    themeRadios.forEach(radio => {
        radio.checked = (radio.value === currentTheme);
    });

    applyTheme(currentTheme);

    // Listen for system theme changes
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
        // Only auto-switch if user hasn't explicitly set a theme
        const userTheme = loadThemeSettings();
        if (!userTheme) {
            const newTheme = e.matches ? 'vs-dark' : 'vs';
            currentTheme = newTheme;
            currentSettings.theme = newTheme;
            themeRadios.forEach(radio => {
                radio.checked = (radio.value === newTheme);
            });
            applyTheme(newTheme);
            showToast(`Theme auto-switched to ${getThemeName(newTheme)}`, 'info', 2000);
        }
    });
};

const defineCustomThemes = () => {
    monaco.editor.defineTheme('dracula', {
        base: 'vs-dark',
        inherit: true,
        rules: [{ background: '282a36' }],
        colors: { 'editor.background': '#282a36' }
    });
    monaco.editor.defineTheme('solarized-dark', {
        base: 'vs-dark',
        inherit: true,
        rules: [{ background: '002b36' }],
        colors: { 'editor.background': '#002b36' }
    });
    monaco.editor.defineTheme('solarized-light', {
        base: 'vs',
        inherit: true,
        rules: [{ background: 'fdf6e3' }],
        colors: { 'editor.background': '#fdf6e3' }
    });
    monaco.editor.defineTheme('github-dark', {
        base: 'vs-dark',
        inherit: true,
        rules: [{ background: '0d1117' }],
        colors: { 'editor.background': '#0d1117' }
    });
    monaco.editor.defineTheme('github-light', {
        base: 'vs',
        inherit: true,
        rules: [{ background: 'ffffff' }],
        colors: { 'editor.background': '#ffffff' }
    });
};

const applyTheme = (theme) => {
    monaco?.editor.setTheme(theme);

    // Remove all theme classes
    document.body.classList.remove('dark-mode', 'light-mode', 'hc-mode');
    const themes = ['dracula', 'solarized-dark', 'solarized-light', 'github-dark', 'github-light'];
    themes.forEach(t => document.body.classList.remove(`theme-${t}`));

    const isDark = theme.includes('dark') || theme === 'hc-black' || theme === 'dracula';

    // Apply base mode
    if (isDark) {
        document.body.classList.add('dark-mode');
    } else {
        document.body.classList.add('light-mode');
    }

    // Apply specific theme class
    if (theme === 'hc-black') {
        document.body.classList.add('hc-mode');
    } else if (theme !== 'vs' && theme !== 'vs-dark') {
        document.body.classList.add(`theme-${theme}`);
    }

    // Switch mermaid diagram theme to match
    if (typeof mermaid !== 'undefined') {
        try {
            mermaid.initialize({
                startOnLoad: false,
                theme: isDark ? 'dark' : 'default',
                // Phase 3.5: preserve strict like the base init (core/markdown).
                securityLevel: 'strict'
            });
        } catch (_e) { /* mermaid not ready yet */ }
    }
};

const getThemeName = (theme) => {
    const themeNames = {
        'vs': 'Light',
        'vs-dark': 'Dark',
        'hc-black': 'High Contrast'
    };
    return themeNames[theme] || theme;
};

const loadThemeSettings = () => {
    return Storehouse.getItem(localStorageNamespace, localStorageThemeKey);
};

const saveThemeSettings = (theme) => {
    const expiredAt = new Date(2099, 1, 1);
    Storehouse.setItem(localStorageNamespace, localStorageThemeKey, theme, expiredAt);
};

// ----- setup -----

// setup navigation actions
const setupResetButton = () => {
    const btn = document.querySelector("#reset-button");
    if (btn) {
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            reset();
        });
    }
};

const setupCopyButton = (editor) => {
    const btn = document.querySelector("#copy-button");
    if (btn) {
        btn.addEventListener('click', async (event) => {
            event.preventDefault();
            const value = editor?.getValue();
            const ok = await copyToClipboard(value);
            if (ok) notifyCopied();
        });
    }
};

const setupCopyHTMLButton = () => {
    const btn = document.querySelector("#copy-html-button");
    if (btn) {
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            copyHTMLToClipboard();
        });
    }
};

const setupDownloadButton = () => {
    const btn = document.querySelector("#download-md-button");
    if (btn) {
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            downloadMarkdown();
        });
    }
};

const setupExportPDFButton = () => {
    const btn = document.querySelector("#export-pdf-button");
    if (btn) {
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            exportToPDF();
        });
    }
};

const setupImportButton = () => {
    initializeImportDialog({
        onFilePick: () => document.querySelector('#file-input')?.click(),
        onSharedLink: ({ markdown, title }) => {
            openMarkdownInNewTab({ markdown, title }).then(() => {
                showToast(`Shared document "${title || 'Untitled'}" opened in a new tab`, 'success');
            });
        },
        onUrlText: ({ text, url }) => {
            const title = deriveDocumentTitle(text) || 'Imported';
            openMarkdownInNewTab({ markdown: text, title }).then(() => {
                showToast(url ? 'Content imported in a new tab' : 'Content imported successfully!', 'success');
            });
        }
    });

    const btn = document.querySelector("#import-button");
    if (btn) {
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            openImportDialog(event.currentTarget);
        });
    }

    const fileInput = document.querySelector("#file-input");
    if (fileInput) {
        fileInput.addEventListener('change', handleFileImport);
    }
};

const setupHelpButton = () => {
    const modal = document.querySelector("#help-modal");
    const overlay = document.querySelector("#help-modal-overlay");
    const helpBtn = document.querySelector("#help-button");
    const closeBtns = modal?.querySelectorAll(".close-modal");

    const openModal = () => {
        if (modal) modal.style.display = "block";
        if (overlay) overlay.style.display = "block";
        helpModalFocusTrap?.deactivate();
        if (modal) {
            helpModalFocusTrap = createFocusTrap(modal, { onEscape: () => closeModal() });
            helpModalFocusTrap.activate();
        }
    };

    const closeModal = () => {
        helpModalFocusTrap?.deactivate();
        helpModalFocusTrap = null;
        if (modal) modal.style.display = "none";
        if (overlay) overlay.style.display = "none";
    };

    if (helpBtn) {
        helpBtn.addEventListener('click', (event) => {
            event.preventDefault();
            openModal();
        });
    }

    // All close buttons in modal
    closeBtns?.forEach(closeBtn => {
        closeBtn.addEventListener('click', closeModal);
    });

    // Click overlay to close
    if (overlay) {
        overlay.addEventListener('click', closeModal);
    }

    // Click outside modal to close
    trackedAddEventListener(window, 'click', (event) => {
        if (event.target === modal) {
            closeModal();
        }
    });
};

/**
 * Subtle header tip: hard-refresh after updates (Ctrl/Cmd+Shift+R).
 * Shows an unread dot until the user opens/dismisses once for this notice version.
 * Bump NOTICE_KEY (e.g. v2) when you want the badge to reappear for a new tip.
 */
const setupUpdateNotice = () => {
    const NOTICE_KEY = 'com.markdownlivepreview.update_notice_v3';
    const root = document.getElementById('header-notice');
    const btn = document.getElementById('update-notice-btn');
    const popover = document.getElementById('update-notice-popover');
    const closeBtn = document.getElementById('update-notice-close');
    const dismissBtn = document.getElementById('update-notice-dismiss');
    const shortcutEl = document.getElementById('update-notice-shortcut');
    const footnoteEl = document.querySelector('.header-notice-footnote');

    if (!root || !btn || !popover) return;

    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
    if (shortcutEl) {
        shortcutEl.innerHTML = isMac
            ? '<kbd>Cmd</kbd><span>+</span><kbd>Shift</kbd><span>+</span><kbd>R</kbd>'
            : '<kbd>Ctrl</kbd><span>+</span><kbd>Shift</kbd><span>+</span><kbd>R</kbd>';
    }
    if (footnoteEl) {
        if (isMac) {
            footnoteEl.hidden = true;
        } else {
            footnoteEl.innerHTML = 'Mac: use <kbd>Cmd</kbd> + <kbd>Shift</kbd> + <kbd>R</kbd>';
        }
    }

    const isSeen = () => {
        try {
            return localStorage.getItem(NOTICE_KEY) === '1';
        } catch {
            return false;
        }
    };

    const markSeen = () => {
        try {
            localStorage.setItem(NOTICE_KEY, '1');
        } catch {
            // ignore quota / private mode
        }
        root.classList.remove('has-unread');
    };

    const syncUnread = () => {
        root.classList.toggle('has-unread', !isSeen());
    };

    const close = () => {
        popover.classList.add('hidden');
        popover.hidden = true;
        btn.setAttribute('aria-expanded', 'false');
    };

    const open = () => {
        popover.classList.remove('hidden');
        popover.hidden = false;
        btn.setAttribute('aria-expanded', 'true');
        markSeen();
    };

    const toggle = () => {
        if (popover.hidden || popover.classList.contains('hidden')) open();
        else close();
    };

    syncUnread();

    btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggle();
    });

    closeBtn?.addEventListener('click', (event) => {
        event.preventDefault();
        close();
    });

    dismissBtn?.addEventListener('click', (event) => {
        event.preventDefault();
        markSeen();
        close();
    });

    trackedAddEventListener(document, 'click', (event) => {
        if (!root.contains(event.target)) close();
    });

    trackedAddEventListener(document, 'keydown', (event) => {
        if (event.key === 'Escape') close();
    });
};

const saveTocSidebarVisibility = (isVisible) => {
    const expiredAt = new Date(2099, 1, 1);
    Storehouse.setItem(localStorageNamespace, localStorageTocVisibilityKey, isVisible, expiredAt);
};

const loadTocSidebarVisibility = () => {
    const stored = Storehouse.getItem(localStorageNamespace, localStorageTocVisibilityKey);
    if (typeof stored === 'boolean') return stored;
    return false;
};

const applyTocVisibility = (tocSidebar, tocBtn, mobileOverlay, isVisible) => {
    if (!tocSidebar) return;
    tocSidebar.classList.toggle('hidden', !isVisible);
    tocSidebar.classList.toggle('visible', isVisible && window.innerWidth <= 768);
    if (!isVisible) {
        mobileOverlay?.classList.remove('active');
    }
    tocBtn?.classList.toggle('active', isVisible);
    saveTocSidebarVisibility(isVisible);
};

// TOC toggle button (right sidebar only)
const setupTOCButton = () => {
    const tocBtn = document.querySelector("#toc-button");
    const tocSidebar = document.querySelector("#toc-sidebar");
    const mobileOverlay = document.querySelector('#mobile-toc-overlay');
    const initialTocVisible = loadTocSidebarVisibility();

    applyTocVisibility(tocSidebar, tocBtn, mobileOverlay, initialTocVisible);

    if (tocBtn && tocSidebar) {
        tocBtn.addEventListener('click', (event) => {
            event.preventDefault();
            const nextVisible = tocSidebar.classList.contains('hidden');
            applyTocVisibility(tocSidebar, tocBtn, mobileOverlay, nextVisible);
            showToast(nextVisible ? 'Table of contents shown' : 'Table of contents hidden', 'info', 1400);
        });
    }

    // Close button for floating TOC panel
    const tocPanel = document.getElementById('toc-panel');
    const closeTocBtn = document.querySelector('.close-toc');
    if (closeTocBtn && tocPanel) {
        closeTocBtn.addEventListener('click', () => {
            tocPanel.classList.add('hidden');
            tocBtn?.classList.remove('active');
        });
    }
    const tocCloseBtn = document.querySelector("#toc-close-btn");

    if (tocCloseBtn && tocSidebar) {
        tocCloseBtn.addEventListener('click', () => {
            applyTocVisibility(tocSidebar, tocBtn, mobileOverlay, false);
            showToast('Table of contents hidden', 'info', 1500);
        });
    }

    // Floating TOC button for mobile
    const floatingTocBtn = document.querySelector('#floating-toc-btn');

    if (floatingTocBtn && tocSidebar) {
        floatingTocBtn.addEventListener('click', () => {
            const nextVisible = tocSidebar.classList.contains('hidden');
            applyTocVisibility(tocSidebar, tocBtn, mobileOverlay, nextVisible);
            if (nextVisible && mobileOverlay) mobileOverlay.classList.add('active');
        });
    }

    // Close TOC when clicking overlay
    if (mobileOverlay && tocSidebar) {
        mobileOverlay.addEventListener('click', () => {
            applyTocVisibility(tocSidebar, tocBtn, mobileOverlay, false);
        });
    }
};

// Scroll Sync toggle button
const setupScrollSyncButton = () => {
    const scrollSyncBtn = document.querySelector("#scroll-sync-button");
    const syncScrollCheckbox = document.querySelector('#sync-scroll-checkbox');

    if (scrollSyncBtn) {
        // Set initial state
        if (scrollBarSync) {
            scrollSyncBtn.classList.add('active');
        }

        scrollSyncBtn.addEventListener('click', (event) => {
            event.preventDefault();
            scrollBarSync = !scrollBarSync;
            scrollSync.setEnabled(scrollBarSync);
            scrollSyncBtn.classList.toggle('active', scrollBarSync);

            // Sync with checkbox if exists
            if (syncScrollCheckbox) {
                syncScrollCheckbox.checked = scrollBarSync;
            }

            saveScrollBarSettings(scrollBarSync);
            showToast(scrollBarSync ? 'Scroll sync enabled' : 'Scroll sync disabled', 'info', 1500);
        });
    }
};

// ----- Focus Mode -----

// ----- View Mode -----

// Helper to determine current view mode from body class
const getCurrentViewMode = () => {
    if (document.body.classList.contains('view-editor')) return 'code';
    if (document.body.classList.contains('view-preview')) return 'preview';
    return 'split';
};

const setViewMode = (mode) => {
    // Use the actual pane elements (same IDs as setupDivider uses)
    const leftPane = document.getElementById('edit');      // .editor-pane
    const rightPane = document.getElementById('preview');  // .preview-pane
    const divider = document.getElementById('split-divider');
    const tocSidebar = document.querySelector('#toc-sidebar');
    const btns = {
        code: document.getElementById('view-code'),
        split: document.getElementById('view-split'),
        preview: document.getElementById('view-preview')
    };
    const toolbarPreviewButton = document.getElementById('toolbar-preview-toggle');

    // Reset active state
    Object.values(btns).forEach(btn => {
        if (btn) btn.classList.remove('active')
    });
    if (btns[mode]) btns[mode].classList.add('active');
    if (toolbarPreviewButton) {
        const previewOnly = mode === 'preview';
        toolbarPreviewButton.classList.toggle('active', previewOnly);
        toolbarPreviewButton.setAttribute('aria-pressed', String(previewOnly));
        toolbarPreviewButton.setAttribute('aria-label', previewOnly ? 'Return to Split View' : 'Show Preview');
        toolbarPreviewButton.title = previewOnly ? 'Return to Split View' : 'Show Preview';
    }

    // Update body class for CSS styling
    document.body.classList.remove('view-editor', 'view-split', 'view-preview');

    // Reset ALL inline styles first (including flex from divider resizing)
    if (leftPane) {
        leftPane.style.display = '';
        leftPane.style.width = '';
        leftPane.style.flex = '';
    }
    if (rightPane) {
        rightPane.style.display = '';
        rightPane.style.width = '';
        rightPane.style.flex = '';
    }
    if (divider) divider.style.display = '';
    if (tocSidebar) tocSidebar.style.display = '';

    if (mode === 'code') {
        document.body.classList.add('view-editor');
        // Editor only - full width, hide preview and divider
        if (rightPane) rightPane.style.display = 'none';
        if (divider) divider.style.display = 'none';
        if (tocSidebar) tocSidebar.style.display = 'none';
    } else if (mode === 'preview') {
        document.body.classList.add('view-preview');
        // Preview only - full width, hide editor and divider
        if (leftPane) leftPane.style.display = 'none';
        if (divider) divider.style.display = 'none';
        // TOC sidebar stays visible in preview mode
    } else {
        document.body.classList.add('view-split');
        // Split view - let CSS handle 50/50 with flex: 1
    }

    // Trigger resize for Monaco
    setTimeout(() => {
        if (editor) editor?.layout();
    }, 50);

    // Save view mode preference
    saveViewMode(mode);
};

const setupViewButtons = () => {
    const btnCode = document.getElementById('view-code');
    const btnSplit = document.getElementById('view-split');
    const btnPreview = document.getElementById('view-preview');
    const floatingEditBtn = document.getElementById('floating-edit-btn');

    if (btnCode) btnCode.addEventListener('click', () => setViewMode('code'));
    if (btnSplit) btnSplit.addEventListener('click', () => setViewMode('split'));
    if (btnPreview) btnPreview.addEventListener('click', () => setViewMode('preview'));

    // Floating edit button - switches to split mode
    if (floatingEditBtn) {
        floatingEditBtn.addEventListener('click', () => {
            setViewMode('split');
        });
    }
};

const setupFocusMode = () => {
    focusManager.initialize('#focus-button');
};

const setupTypewriterButton = () => {
    typewriterManager.initialize('#typewriter-button');
};

// ----- fullscreen -----

let isFullscreen = false;

const toggleFullscreen = () => {
    const fullscreenBtn = document.querySelector("#fullscreen-button");

    if (!isFullscreen) {
        if (document.documentElement.requestFullscreen) {
            document.documentElement.requestFullscreen();
        } else if (document.documentElement.webkitRequestFullscreen) {
            document.documentElement.webkitRequestFullscreen();
        } else if (document.documentElement.msRequestFullscreen) {
            document.documentElement.msRequestFullscreen();
        }
        document.body.classList.add('fullscreen-mode');
        if (fullscreenBtn) {
            fullscreenBtn.title = 'Exit Fullscreen';
        }
        isFullscreen = true;
        // Phase 3.5: remeasure Monaco for the new viewport (automaticLayout
        // covers resizes, but the class-driven layout shift needs a nudge).
        editor?.layout();
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
            document.webkitExitFullscreen();
        } else if (document.msExitFullscreen) {
            document.msExitFullscreen();
        }
        document.body.classList.remove('fullscreen-mode');
        if (fullscreenBtn) {
            fullscreenBtn.title = 'Fullscreen';
        }
        isFullscreen = false;
        // Phase 3.5: remeasure Monaco after exiting fullscreen.
        editor?.layout();
    }
};

const setupFullscreenButton = () => {
    const fullscreenBtn = document.querySelector("#fullscreen-button");
    if (!fullscreenBtn) return;

    fullscreenBtn.addEventListener('click', (event) => {
        event.preventDefault();
        toggleFullscreen();
    });

    // Handle fullscreen change from browser (e.g., ESC key)
    trackedAddEventListener(document, 'fullscreenchange', () => {
        if (!document.fullscreenElement) {
            document.body.classList.remove('fullscreen-mode');
            if (fullscreenBtn) fullscreenBtn.title = 'Fullscreen';
            isFullscreen = false;
            editor?.layout(); // Phase 3.5: remeasure after ESC exit.
        }
    });

    trackedAddEventListener(document, 'webkitfullscreenchange', () => {
        if (!document.webkitFullscreenElement) {
            document.body.classList.remove('fullscreen-mode');
            if (fullscreenBtn) fullscreenBtn.title = 'Fullscreen';
            isFullscreen = false;
            editor?.layout(); // Phase 3.5: remeasure after ESC exit.
        }
    });
};

const setupKeyboardShortcuts = () => {
    trackedAddEventListener(document, 'keydown', (event) => {
        const isMac = navigator.platform.toUpperCase().indexOf('MAC') >= 0;
        const ctrlKey = isMac ? event.metaKey : event.ctrlKey;

        // Ctrl/Cmd + S: Download Markdown
        if (ctrlKey && event.key === 's') {
            event.preventDefault();
            downloadMarkdown();
        }
        // Ctrl/Cmd + P: Export PDF
        else if (ctrlKey && event.key === 'p') {
            event.preventDefault();
            exportToPDF();
        }
        // Ctrl/Cmd + O: Import file
        else if (ctrlKey && event.key === 'o') {
            event.preventDefault();
            importFile();
        }
        // Ctrl/Cmd + Shift + E: Open Export Modal
        else if (ctrlKey && event.shiftKey && event.key === 'E') {
            event.preventDefault();
            openExportModal();
        }
        // Ctrl/Cmd + H: Show/Hide help
        else if (ctrlKey && event.key === 'h') {
            event.preventDefault();
            const modal = document.querySelector("#help-modal");
            if (!modal) return;
            const isVisible = modal.style.display === "block";
            modal.style.display = isVisible ? "none" : "block";
        }
        // Ctrl/Cmd + D: Cycle through themes
        else if (ctrlKey && event.key === 'd') {
            event.preventDefault();
            const themeDropdown = document.querySelector('#theme-dropdown');
            const themes = ['vs', 'vs-dark', 'hc-black'];
            const currentIndex = themes.indexOf(currentTheme);
            const nextIndex = (currentIndex + 1) % themes.length;
            const nextTheme = themes[nextIndex];
            themeDropdown.value = nextTheme;
            currentTheme = nextTheme;
            applyTheme(nextTheme);
            saveThemeSettings(nextTheme);
            showToast(`Theme: ${getThemeName(nextTheme)}`, 'info', 1500);
        }
        // Ctrl/Cmd + Shift + P: Open the command palette.
        else if (ctrlKey && event.shiftKey && event.key.toLowerCase() === 'p') {
            event.preventDefault();
            toggleCommandPalette();
        }
        // Ctrl/Cmd + K: Reset
        else if (ctrlKey && event.key === 'k') {
            event.preventDefault();
            reset();
        }
        // Ctrl/Cmd + B: Bold
        else if (ctrlKey && event.key === 'b') {
            event.preventDefault();
            insertMarkdown('bold');
        }
        // Ctrl/Cmd + I: Italic
        else if (ctrlKey && event.key === 'i') {
            event.preventDefault();
            insertMarkdown('italic');
        }
        // Ctrl/Cmd + Shift + F: Focus Mode
        else if (ctrlKey && event.shiftKey && event.key === 'F') {
            event.preventDefault();
            focusManager.toggle();
        }
        // ESC: Exit Focus/Fullscreen
        else if (event.key === 'Escape') {
            if (closeTableSizePopover()) {
                return;
            }
            if (focusManager.getState()) {
                focusManager.disable();
            }
        }
    });
};

// ----- toolbar actions -----

let tableSizePopoverState = {
    panel: null,
    trigger: null,
    onDocumentMouseDown: null,
    onDocumentKeyDown: null
};

const closeTableSizePopover = () => {
    if (!tableSizePopoverState.panel) return false;

    if (tableSizePopoverState.onDocumentMouseDown) {
        document.removeEventListener('mousedown', tableSizePopoverState.onDocumentMouseDown, true);
    }
    if (tableSizePopoverState.onDocumentKeyDown) {
        document.removeEventListener('keydown', tableSizePopoverState.onDocumentKeyDown, true);
    }

    const trigger = tableSizePopoverState.trigger;
    tableSizePopoverState.panel.remove();
    trigger?.setAttribute('aria-expanded', 'false');
    if (trigger && document.contains(trigger)) {
        trigger.focus({ preventScroll: true });
    }
    tableSizePopoverState = {
        panel: null,
        trigger: null,
        onDocumentMouseDown: null,
        onDocumentKeyDown: null
    };
    return true;
};

const openTableSizePopover = (triggerEl) => {
    if (!triggerEl) return;

    closeTableSizePopover();

    const panel = document.createElement('div');
    panel.id = 'table-size-popover';
    panel.className = 'table-size-popover';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Insert table');
    panel.innerHTML = `
        <div class="table-size-popover-title">Insert table</div>
        <div class="table-size-presets" role="group" aria-label="Quick table sizes">
            <button class="table-size-preset-btn" type="button" data-rows="2" data-cols="2">2x2</button>
            <button class="table-size-preset-btn" type="button" data-rows="3" data-cols="3">3x3</button>
            <button class="table-size-preset-btn" type="button" data-rows="4" data-cols="4">4x4</button>
        </div>
        <div class="table-size-selection" aria-live="polite">3 × 3 table</div>
        <div class="table-size-grid" role="grid" aria-label="Choose table size"></div>
        <div class="table-size-custom">
            <label class="table-size-field">
                <span>Rows</span>
                <input type="number" min="1" max="${TABLE_POPUP_MAX_SIZE}" value="3" id="table-size-rows" />
            </label>
            <label class="table-size-field">
                <span>Columns</span>
                <input type="number" min="1" max="${TABLE_POPUP_MAX_SIZE}" value="3" id="table-size-cols" />
            </label>
        </div>
        <label class="table-size-header-toggle">
            <input type="checkbox" id="table-size-header" checked />
            <span>Use header labels</span>
        </label>
        <div class="table-size-actions">
            <button class="table-size-insert-btn" type="button">Insert</button>
        </div>
        <div class="table-size-error" aria-live="polite"></div>
    `;

    document.body.appendChild(panel);
    triggerEl.setAttribute('aria-haspopup', 'dialog');
    triggerEl.setAttribute('aria-controls', panel.id);
    triggerEl.setAttribute('aria-expanded', 'true');

    const rect = triggerEl.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    let left = rect.left;
    let top = rect.bottom + 8;

    if (left + panelRect.width > window.innerWidth - 8) {
        left = window.innerWidth - panelRect.width - 8;
    }
    if (left < 8) {
        left = 8;
    }
    if (top + panelRect.height > window.innerHeight - 8) {
        top = Math.max(8, rect.top - panelRect.height - 8);
    }

    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;

    const rowsInput = panel.querySelector('#table-size-rows');
    const colsInput = panel.querySelector('#table-size-cols');
    const headerInput = panel.querySelector('#table-size-header');
    const grid = panel.querySelector('.table-size-grid');
    const selectionLabel = panel.querySelector('.table-size-selection');
    const insertBtn = panel.querySelector('.table-size-insert-btn');
    const errorEl = panel.querySelector('.table-size-error');

    const parseSafeDimension = (value) => {
        const n = Number.parseInt(String(value), 10);
        if (!Number.isFinite(n) || n < 1) return null;
        return Math.min(n, TABLE_POPUP_MAX_SIZE);
    };

    const insertWithSize = (rows, cols) => {
        insertTable(rows, cols, { includeHeader: headerInput?.checked !== false });
        closeTableSizePopover();
    };

    const showError = (message) => {
        errorEl.textContent = message;
    };

    const updateSelection = (rows, cols) => {
        rowsInput.value = String(rows);
        colsInput.value = String(cols);
        selectionLabel.textContent = `${cols} × ${rows} table`;
        grid.querySelectorAll('.table-size-cell').forEach((cell) => {
            const cellRows = Number(cell.dataset.rows);
            const cellCols = Number(cell.dataset.cols);
            cell.classList.toggle('active', cellRows <= rows && cellCols <= cols);
            cell.setAttribute('aria-selected', String(cellRows === rows && cellCols === cols));
        });
    };

    for (let rows = 1; rows <= 10; rows += 1) {
        for (let cols = 1; cols <= 10; cols += 1) {
            const cell = document.createElement('button');
            cell.type = 'button';
            cell.className = 'table-size-cell';
            cell.dataset.rows = String(rows);
            cell.dataset.cols = String(cols);
            cell.setAttribute('role', 'gridcell');
            cell.setAttribute('aria-label', `${cols} columns by ${rows} rows`);
            cell.setAttribute('aria-selected', 'false');
            cell.addEventListener('mouseenter', () => updateSelection(rows, cols));
            cell.addEventListener('focus', () => updateSelection(rows, cols));
            cell.addEventListener('click', () => insertWithSize(rows, cols));
            grid.appendChild(cell);
        }
    }
    updateSelection(3, 3);

    panel.querySelectorAll('.table-size-preset-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const rows = Number.parseInt(btn.dataset.rows, 10);
            const cols = Number.parseInt(btn.dataset.cols, 10);
            insertWithSize(rows, cols);
        });
    });

    const submitCustom = () => {
        const rows = parseSafeDimension(rowsInput.value);
        const cols = parseSafeDimension(colsInput.value);

        if (!rows || !cols) {
            showError(`Please enter valid numbers between 1 and ${TABLE_POPUP_MAX_SIZE}.`);
            return;
        }

        rowsInput.value = String(rows);
        colsInput.value = String(cols);
        updateSelection(rows, cols);
        showError('');
        insertWithSize(rows, cols);
    };

    const updateFromInput = () => {
        const rows = parseSafeDimension(rowsInput.value);
        const cols = parseSafeDimension(colsInput.value);
        if (rows && cols) updateSelection(rows, cols);
    };
    rowsInput.addEventListener('input', updateFromInput);
    colsInput.addEventListener('input', updateFromInput);
    rowsInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitCustom();
        }
    });
    colsInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') {
            event.preventDefault();
            submitCustom();
        }
    });
    insertBtn.addEventListener('click', submitCustom);

    const onDocumentMouseDown = (event) => {
        const target = event.target;
        if (!panel.contains(target) && !triggerEl.contains(target)) {
            closeTableSizePopover();
        }
    };
    const onDocumentKeyDown = (event) => {
        if (event.key === 'Escape') {
            event.preventDefault();
            closeTableSizePopover();
        }
    };

    document.addEventListener('mousedown', onDocumentMouseDown, true);
    document.addEventListener('keydown', onDocumentKeyDown, true);

    tableSizePopoverState = {
        panel,
        trigger: triggerEl,
        onDocumentMouseDown,
        onDocumentKeyDown
    };

    rowsInput.focus();
    rowsInput.select();
};

const insertMarkdown = (type) => {
    switch (type) {
        case 'bold':
            wrapSelection('**', '**');
            break;
        case 'italic':
            wrapSelection('*', '*');
            break;
        case 'strikethrough':
            wrapSelection('~~', '~~');
            break;
        case 'h1':
            prefixLine('# ');
            break;
        case 'h2':
            prefixLine('## ');
            break;
        case 'h3':
            prefixLine('### ');
            break;
        case 'link':
            insertLink();
            break;
        case 'image':
            insertImage();
            break;
        case 'code':
            wrapSelection('```\n', '\n```');
            break;
        case 'inline-code':
            wrapSelection('`', '`');
            break;
        case 'ul':
            prefixLine('- ');
            break;
        case 'ol':
            prefixLine('1. ');
            break;
        case 'task':
            prefixLine('- [ ] ');
            break;
        case 'quote':
            prefixLine('> ');
            break;
        case 'table':
            insertTable();
            break;
        case 'emoji':
            insertText('😊');
            break;
    }
};

const setupInsertVideoButton = () => {
    const btn = document.getElementById('toolbar-video');
    if (!btn) return;

    let panel = null;

    const close = () => {
        if (!panel) return;
        panel.remove();
        panel = null;
        btn.setAttribute('aria-expanded', 'false');
        document.removeEventListener('mousedown', onDocDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
    };

    const onDocDown = (event) => {
        if (!panel) return;
        if (panel.contains(event.target) || btn.contains(event.target)) return;
        close();
    };

    const onKeyDown = (event) => {
        if (event.key === 'Escape') close();
    };

    const insert = () => {
        const input = panel?.querySelector('#video-insert-url');
        const errorEl = panel?.querySelector('.video-insert-error');
        const raw = String(input?.value || '').trim();
        const url = normalizeInsertVideoUrl(raw);

        if (!url || !isEmbeddableVideoUrl(url)) {
            if (errorEl) {
                errorEl.textContent = 'Paste an MP4, GitHub video, YouTube, or Vimeo URL.';
            }
            input?.focus();
            return;
        }

        // Bare URL on its own lines → Smart mode embeds a player
        insertText(`\n${url}\n`);
        showToast('Video URL inserted — preview will embed it', 'success', 2000);
        close();
        editor?.focus();
    };

    const open = () => {
        close();
        panel = document.createElement('div');
        panel.id = 'video-insert-popover';
        panel.className = 'video-insert-popover';
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', 'true');
        panel.setAttribute('aria-label', 'Insert video');
        panel.innerHTML = `
            <div class="video-insert-title">Insert video</div>
            <p class="video-insert-hint">
                Bare URL = player in preview.<br>
                <code>[text](url)</code> = clickable link (use <strong>Show as video</strong> to embed).
            </p>
            <label class="video-insert-field">
                <span>Video URL</span>
                <input type="url" id="video-insert-url" placeholder="https://…/video.mp4 or YouTube / GitHub" autocomplete="off" />
            </label>
            <div class="video-insert-error" aria-live="polite"></div>
            <div class="video-insert-actions">
                <button type="button" class="video-insert-cancel">Cancel</button>
                <button type="button" class="video-insert-confirm">Insert</button>
            </div>
        `;
        document.body.appendChild(panel);

        const rect = btn.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        let left = rect.left;
        let top = rect.bottom + 8;
        if (left + panelRect.width > window.innerWidth - 8) {
            left = window.innerWidth - panelRect.width - 8;
        }
        if (left < 8) left = 8;
        if (top + panelRect.height > window.innerHeight - 8) {
            top = Math.max(8, rect.top - panelRect.height - 8);
        }
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;

        btn.setAttribute('aria-expanded', 'true');
        panel.querySelector('.video-insert-cancel')?.addEventListener('click', close);
        panel.querySelector('.video-insert-confirm')?.addEventListener('click', insert);
        panel.querySelector('#video-insert-url')?.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                insert();
            }
        });
        document.addEventListener('mousedown', onDocDown, true);
        document.addEventListener('keydown', onKeyDown, true);
        panel.querySelector('#video-insert-url')?.focus();
    };

    btn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (panel) close();
        else open();
    });
};

const setupToolbar = () => {
    document.getElementById('toolbar-undo').addEventListener('click', () => {
        editor?.trigger('toolbar', 'undo');
    });
    document.getElementById('toolbar-redo').addEventListener('click', () => {
        editor?.trigger('toolbar', 'redo');
    });
    document.getElementById('toolbar-bold').addEventListener('click', () => insertMarkdown('bold'));
    document.getElementById('toolbar-italic').addEventListener('click', () => insertMarkdown('italic'));
    document.getElementById('toolbar-strikethrough').addEventListener('click', () => insertMarkdown('strikethrough'));
    document.getElementById('toolbar-highlight').addEventListener('click', () => wrapSelectionHtml('mark'));
    document.getElementById('toolbar-text-color').addEventListener('click', (e) => {
        toolbarManager._openColorPicker(e.currentTarget, 'text');
    });
    document.getElementById('toolbar-highlight-color').addEventListener('click', (e) => {
        toolbarManager._openColorPicker(e.currentTarget, 'highlight');
    });
    document.getElementById('toolbar-special-chars').addEventListener('click', (e) => {
        toolbarManager._openSpecialChars(e.currentTarget);
    });
    document.getElementById('toolbar-copy-markdown')?.addEventListener('click', () => {
        copyMarkdownToClipboard();
    });
    document.getElementById('toolbar-clear-formatting')?.addEventListener('click', () => {
        transformSelection(clearMarkdownFormatting);
    });
    document.getElementById('toolbar-preview-toggle')?.addEventListener('click', () => {
        setViewMode(getCurrentViewMode() === 'preview' ? 'split' : 'preview');
    });
    document.getElementById('toolbar-h1').addEventListener('click', () => insertMarkdown('h1'));
    document.getElementById('toolbar-h2').addEventListener('click', () => insertMarkdown('h2'));
    document.getElementById('toolbar-h3').addEventListener('click', () => insertMarkdown('h3'));
    document.getElementById('toolbar-link').addEventListener('click', () => insertMarkdown('link'));
    // toolbar-image is handled in setupImageUpload for file upload functionality
    setupInsertVideoButton();
    document.getElementById('toolbar-code').addEventListener('click', () => insertMarkdown('code'));
    document.getElementById('toolbar-inline-code').addEventListener('click', () => insertMarkdown('inline-code'));
    document.getElementById('toolbar-ul').addEventListener('click', () => insertMarkdown('ul'));
    document.getElementById('toolbar-ol').addEventListener('click', () => insertMarkdown('ol'));
    document.getElementById('toolbar-task').addEventListener('click', () => insertMarkdown('task'));
    document.getElementById('toolbar-quote').addEventListener('click', () => insertMarkdown('quote'));
    document.getElementById('toolbar-table').addEventListener('click', (event) => {
        openTableSizePopover(event.currentTarget);
    });
    document.getElementById('toolbar-emoji').addEventListener('click', (event) => {
        toolbarManager._openEmojiPicker(event.currentTarget);
    });
};

// ----- local state -----

const loadLastContent = () => {
    const lastContent = Storehouse.getItem(localStorageNamespace, localStorageKey);
    return lastContent;
};

const _saveLastContent = (content) => {
    const expiredAt = new Date(2099, 1, 1);
    Storehouse.setItem(localStorageNamespace, localStorageKey, content, expiredAt);
    showAutosaveIndicator();
};

const setSaveStatus = (status) => {
    const element = document.querySelector('#save-status');
    const label = element?.querySelector('span');
    if (!element || !label) return;

    const labels = {
        unsaved: 'Unsaved changes',
        saving: 'Saving…',
        saved: 'All changes saved',
        error: 'Save failed — retry or export'
    };

    element.dataset.state = status;
    element.classList.toggle('is-unsaved', status === 'unsaved');
    element.classList.toggle('is-saving', status === 'saving');
    element.classList.toggle('is-error', status === 'error');
    label.textContent = labels[status] || labels.saved;
};

const showAutosaveIndicator = () => {
    const indicator = document.querySelector('#autosave-indicator');
    if (!indicator) return;
    indicator.textContent = '💾 Saving...';
    indicator.classList.add('saving');

    setTimeout(() => {
        indicator.textContent = '✓ Saved';
        indicator.classList.remove('saving');
    }, 500);
};

const loadScrollBarSettings = () => {
    const lastContent = Storehouse.getItem(localStorageNamespace, localStorageScrollBarKey);
    return lastContent;
};

const saveScrollBarSettings = (settings) => {
    const expiredAt = new Date(2099, 1, 1);
    Storehouse.setItem(localStorageNamespace, localStorageScrollBarKey, settings, expiredAt);
};

const loadCursorSyncSettings = () => {
    const lastContent = Storehouse.getItem(localStorageNamespace, localStorageCursorSyncKey);
    return lastContent;
};

const saveCursorSyncSettings = (settings) => {
    const expiredAt = new Date(2099, 1, 1);
    Storehouse.setItem(localStorageNamespace, localStorageCursorSyncKey, settings, expiredAt);
};

const loadDarkModeSettings = () => {
    const lastSettings = Storehouse.getItem(localStorageNamespace, localStorageDarkModeKey);
    return lastSettings;
};

const saveDarkModeSettings = (settings) => {
    const expiredAt = new Date(2099, 1, 1);
    Storehouse.setItem(localStorageNamespace, localStorageDarkModeKey, settings, expiredAt);
};

// ----- Image Store Persistence (LRU + tab-close cleanup) -----

const loadImageStore = async () => {
    const saved = Storehouse.getItem(localStorageNamespace, localStorageImagesKey);
    if (saved && typeof saved === 'object') {
        // Legacy copy remains untouched for recovery; never persist object URLs.
        Object.entries(saved).forEach(([key, value]) => {
            if (typeof value === 'string' && value.startsWith('data:image/')) imageStore.set(key, value);
        });
    }
    try {
        await localMediaStore.migrateLegacy(saved);
        for (const [id, url] of await localMediaStore.previewEntries()) imageStore.set(id, url);
    } catch (error) {
        // Keep the legacy image copy untouched and report only the failure
        // class; never send image data or document content to logs/analytics.
        console.warn('[Markups] Local image storage initialization failed:', error?.name || 'UnknownError');
        const quotaHint = error?.name === 'QuotaExceededError' ? ' Browser storage may be full.' : '';
        showToast(`Browser image storage could not be initialized. Existing Markdown and any legacy image backup remain unchanged; check storage before adding images.${quotaHint}`, 'warning');
    }
};

const resolveImageReferences = (text, forPreview = true) => {
    return text.replace(
        /markups-img:(img_\w+)/g,
        (match, imgId) => forPreview ? (imageStoreGet(imgId) || match) : match
    );
};

// Preview uses revocable Blob URLs for memory efficiency. Files that outlive this
// page must contain data URLs instead, so exported HTML never points at this tab.
const getPortablePreviewHtml = async () => {
    const output = document.getElementById('output');
    if (!output) throw new Error('The rendered document is unavailable.');
    const clone = output.cloneNode(true);
    const byUrl = new Map([...imageStore].filter(([, value]) => typeof value === 'string').map(([id, value]) => [value, id]));
    for (const img of clone.querySelectorAll('img[src^="blob:"]')) {
        const id = byUrl.get(img.getAttribute('src'));
        const data = id ? await localMediaStore.getDataUrl(id, imageStore.get(id)) : null;
        if (!data) throw new Error('A preview image could not be recovered for this export.');
        img.setAttribute('src', data);
    }
    if (clone.querySelector('img[src^="blob:"]')) throw new Error('A preview image could not be recovered for this export.');
    return clone.innerHTML;
};

/**
 * Process images in the preview to prevent broken image layout shift (Issue #24).
 * CSS hides images by default via :not([data-loaded="true"]).
 * This function monitors load/error events and sets data-loaded="true" only
 * when an image successfully loads. Failed/invalid images stay hidden.
 * 
 * @param {HTMLElement} container - The preview container element
 */
const decodeImageState = (serialized) => {
    if (!serialized) return null;

    try {
        const decoded = decodeURIComponent(serialized);
        const parsed = JSON.parse(decoded);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
        console.warn('[Image preview] Failed to decode image state', error);
        return null;
    }
};

const parseImageAttributeBlock = (rawAttrs) => {
    const attrs = {};
    const pattern = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
    let match;

    while ((match = pattern.exec(rawAttrs)) !== null) {
        const key = match[1].toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? '';
        attrs[key] = value;
    }

    return attrs;
};

const parseImageAttributes = (content) => {
    const result = [];
    const pattern = /!\[([^\]]*)\]\(([^)]+)\)\s*(\{([^}]+)\})?/g;
    let match;

    while ((match = pattern.exec(content)) !== null) {
        const markdownSrc = match[2];
        const attrs = { src: markdownSrc, alt: match[1], markdownSrc };

        if (match[4]) {
            const rawAttrs = parseImageAttributeBlock(match[4]);
            const decodedState = decodeImageState(rawAttrs['data-ir']);

            if (decodedState) {
                Object.assign(attrs, decodedState);
            } else {
                if (rawAttrs.width) {
                    const width = parseInt(rawAttrs.width, 10);
                    if (!Number.isNaN(width)) attrs.width = width;
                }

                if (rawAttrs.height) {
                    const height = parseInt(rawAttrs.height, 10);
                    if (!Number.isNaN(height)) attrs.height = height;
                }

                if (rawAttrs.align) {
                    attrs.align = rawAttrs.align;
                }

                if (rawAttrs.filter) {
                    attrs.filter = rawAttrs.filter;
                }

                if (rawAttrs.borderradius || rawAttrs['border-radius']) {
                    attrs.borderRadius = rawAttrs.borderradius || rawAttrs['border-radius'];
                }

                if (rawAttrs.boxshadow || rawAttrs['box-shadow']) {
                    attrs.boxShadow = rawAttrs.boxshadow || rawAttrs['box-shadow'];
                }

                if (rawAttrs.opacity) {
                    const opacity = parseFloat(rawAttrs.opacity);
                    if (!Number.isNaN(opacity)) attrs.opacity = opacity;
                }

                if (rawAttrs.transform) {
                    attrs.transform = rawAttrs.transform;
                }
            }
        }

        // Never let decoded resize metadata overwrite the Markdown source URL.
        // Document Mode serialization depends on markups-img: staying intact.
        attrs.markdownSrc = markdownSrc;
        result.push(attrs);
    }

    return result;
};

const applySavedImageState = (img, state) => {
    if (!state) return;

    const width = parseInt(state.width, 10);
    if (!Number.isNaN(width) && width > 0) {
        img.style.width = `${width}px`;
    } else if (state.width === null || state.width === undefined || state.width === '') {
        img.style.width = '';
    }

    const height = parseInt(state.height, 10);
    if (!Number.isNaN(height) && height > 0) {
        img.style.height = `${height}px`;
    } else if (state.height === null || state.height === undefined || state.height === '') {
        img.style.height = '';
    }

    if (state.align) {
        img.setAttribute('align', state.align);
        img.style.display = 'block';
        switch (state.align) {
            case 'left':
                img.style.marginLeft = '0';
                img.style.marginRight = 'auto';
                break;
            case 'center':
                img.style.marginLeft = 'auto';
                img.style.marginRight = 'auto';
                break;
            case 'right':
                img.style.marginLeft = 'auto';
                img.style.marginRight = '0';
                break;
        }
    } else {
        img.removeAttribute('align');
        img.style.marginLeft = '';
        img.style.marginRight = '';
        img.style.display = '';
    }

    const styleProps = ['filter', 'borderRadius', 'boxShadow', 'opacity', 'transform'];
    styleProps.forEach((prop) => {
        const value = state[prop];
        if (value === null || value === undefined || value === '') {
            img.style[prop] = '';
            return;
        }
        if (prop === 'opacity') {
            const opacity = typeof value === 'number' ? value : parseFloat(value);
            img.style[prop] = Number.isNaN(opacity) ? '' : String(opacity);
            return;
        }
        img.style[prop] = String(value);
    });
};

const processPreviewImages = (container) => {
    const images = [...container.querySelectorAll('img')];

    // Get markdown source to parse saved image state
    const editorContent = editor ? editor?.getValue() : '';
    const imageAttrsMap = parseImageAttributes(editorContent);
    const markdownImageSrcs = imageAttrsMap.map((entry) => entry.markdownSrc || entry.src || '');

    const mapped = mapDomImagesToMarkdownIndices(
        markdownImageSrcs,
        images.map((img) => ({
            src: img.getAttribute('src') || '',
            originalSrc: img.dataset.originalSrc || img.getAttribute('data-original-src') || '',
            isHtmlOnly: isNonMarkdownPreviewImage(img),
        }))
    );

    images.forEach((img, domIndex) => {
        const currentSrc = img.getAttribute('src') || '';
        const mdIndex = mapped[domIndex];
        const markdownAttrs = Number.isInteger(mdIndex) ? imageAttrsMap[mdIndex] : null;
        const domState = decodeImageState(img.getAttribute('data-ir'));
        const imageState = domState || markdownAttrs;
        const markdownSrc = markdownAttrs?.markdownSrc || markdownAttrs?.src || '';

        if (Number.isInteger(mdIndex)) {
            img.dataset.irIndex = String(mdIndex);
        } else {
            delete img.dataset.irIndex;
        }

        // Always prefer stable Markdown refs (especially markups-img:) over the
        // resolved preview src. Document Mode serialization depends on this.
        if (markdownSrc) {
            img.dataset.originalSrc = markdownSrc;
            img.setAttribute('data-original-src', markdownSrc);
        } else if (!img.dataset.originalSrc) {
            if (!currentSrc.startsWith('data:') && !currentSrc.startsWith('blob:')) {
                img.dataset.originalSrc = currentSrc;
                img.setAttribute('data-original-src', currentSrc);
            }
        }

        // Images start hidden via CSS (:not([data-loaded="true"]))
        // We only reveal them when they successfully load

        const onLoad = function () {
            this.setAttribute('data-loaded', 'true');

            // Apply saved dimensions and styling from markdown if available
            applySavedImageState(this, imageState);

            this.removeEventListener('load', onLoad);
            this.removeEventListener('error', onError);
        };

        const onError = function () {
            // Keep hidden on failure (CSS already hides, display:none is backup)
            this.style.display = 'none';
            this.removeEventListener('load', onLoad);
            this.removeEventListener('error', onError);
        };

        img.addEventListener('load', onLoad);
        img.addEventListener('error', onError);

        // Handle already-cached/loaded images (base64 data URLs load synchronously)
        if (img.complete) {
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                // Already loaded (e.g., base64 data URL) — reveal immediately
                img.setAttribute('data-loaded', 'true');
                // Apply saved dimensions and styling from markdown if available
                applySavedImageState(img, imageState);
            } else {
                // complete but no dimensions means it failed
                img.style.display = 'none';
            }
        }
    });
};

// ----- Find & Replace Button -----
// Monaco's find contribution is registered only at editor.create(). Lazy-loading
// it later never attaches to the existing editor, so the native widget is a no-op.
// Use the in-app overlay instead: Replace = current match, All = every match.

const openFindReplace = () => {
    openSearchOverlay({ replace: true });
};

const setupFindReplaceButton = () => {
    const btn = document.getElementById('find-replace-btn');
    if (btn) {
        btn.addEventListener('click', () => {
            openFindReplace();
        });
    }

    // Keyboard shortcut Ctrl+Shift+H for Find & Replace
    trackedAddEventListener(document, 'keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'H') {
            e.preventDefault();
            openFindReplace();
        }
    });
};

// ----- URL Auto-Format on Paste + Toolbar Button -----

const extractDomain = (url) => {
    try {
        const parsed = new URL(url);
        return parsed.hostname.replace(/^www\./, '');
    } catch {
        return null;
    }
};

const setupURLAutoFormat = () => {
    // Auto-format URLs on paste
    const editorElement = document.querySelector('#editor');
    if (editorElement) {
        editorElement.addEventListener('paste', (e) => {
            const clipboardData = e.clipboardData || window.clipboardData;
            if (!clipboardData) return;

            // Check for images first (higher priority)
            const items = clipboardData.items;
            if (items) {
                for (const item of items) {
                    if (item.type.startsWith('image/')) {
                        return; // Let clipboard image paste handler deal with it
                    }
                }
            }

            const text = clipboardData.getData('text/plain');
            if (!text) return;

            // Check if the pasted text is a raw URL
            const urlRegex = /^https?:\/\/[^\s]+$/;
            if (urlRegex.test(text.trim())) {
                e.preventDefault();
                e.stopPropagation();
                const url = text.trim();
                const domain = extractDomain(url);
                const markdownLink = domain ? `[${domain}](${url})` : `[link](${url})`;

                const selection = editor?.getSelection();
                editor?.executeEdits('url-format', [{
                    range: selection,
                    text: markdownLink
                }]);
                editor?.focus();
                showToast('URL formatted as markdown link', 'success', 1500);
            }
        }, true);
    }
};

const setupURLToolbarButton = () => {
    const urlBtn = document.getElementById('toolbar-url');
    if (!urlBtn) return;

    urlBtn.addEventListener('click', () => {
        const selection = editor?.getSelection();
        const selectedText = editor?.getModel().getValueInRange(selection);

        // Check if selected text is a URL
        const urlRegex = /^https?:\/\/[^\s]+$/;
        if (selectedText && urlRegex.test(selectedText.trim())) {
            const url = selectedText.trim();
            const domain = extractDomain(url);
            const markdownLink = domain ? `[${domain}](${url})` : `[link](${url})`;
            editor?.executeEdits('url-format', [{
                range: selection,
                text: markdownLink
            }]);
            showToast('URL formatted', 'success', 1500);
        } else if (selectedText) {
            // Wrap selected text as link text with placeholder URL
            const markdownLink = `[${selectedText}](https://)`;
            editor?.executeEdits('url-format', [{
                range: selection,
                text: markdownLink
            }]);
        } else {
            // Insert link template
            const markdownLink = `[link text](https://url)`;
            editor?.executeEdits('url-format', [{
                range: selection,
                text: markdownLink
            }]);
        }
        editor?.focus();
    });
};

// ----- Paste Image from Clipboard (Ctrl+V) -----

const setupClipboardImagePaste = () => {
    const editorElement = document.querySelector('#editor');
    if (!editorElement) return;

    editorElement.addEventListener('paste', (e) => {
        const clipboardData = e.clipboardData || window.clipboardData;
        if (!clipboardData || !clipboardData.items) return;

        for (const item of clipboardData.items) {
            if (item.type.startsWith('image/')) {
                e.preventDefault();
                e.stopPropagation();
                const file = item.getAsFile();
                if (file) {
                    processImageFile(file);
                    showToast('Image pasted from clipboard', 'success', 1500);
                }
                return;
            }
        }
    }, true);
};

// ----- Remember Last View Mode -----

const localStorageViewModeKey = 'view_mode';

const saveViewMode = (mode) => {
    const expiredAt = new Date(2099, 1, 1);
    Storehouse.setItem(localStorageNamespace, localStorageViewModeKey, mode, expiredAt);
};

const loadViewMode = () => {
    return Storehouse.getItem(localStorageNamespace, localStorageViewModeKey);
};

// ----- Drag-and-Drop Tab Reordering -----

let draggedTabId = null;

const setupDragDropTabs = () => {
    // Hook into renderTabs to add drag attributes after each render
    const originalRenderTabs = renderTabs;

    renderTabs = () => {
        originalRenderTabs();
        // Add drag attributes to all tabs
        const tabs = document.querySelectorAll('.header-tab');
        tabs.forEach(tab => {
            tab.setAttribute('draggable', 'true');

            tab.addEventListener('dragstart', (e) => {
                draggedTabId = tab.dataset.docId;
                tab.classList.add('dragging');
                e.dataTransfer.effectAllowed = 'move';
            });

            tab.addEventListener('dragend', () => {
                tab.classList.remove('dragging');
                draggedTabId = null;
                // Remove all drag-over indicators
                document.querySelectorAll('.header-tab.drag-over').forEach(t => t.classList.remove('drag-over'));
            });

            tab.addEventListener('dragover', (e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                tab.classList.add('drag-over');
            });

            tab.addEventListener('dragleave', () => {
                tab.classList.remove('drag-over');
            });

            tab.addEventListener('drop', async (e) => {
                e.preventDefault();
                tab.classList.remove('drag-over');
                const targetDocId = tab.dataset.docId;

                if (draggedTabId && draggedTabId !== targetDocId) {
                    const fromIndex = documents.findIndex(d => d.id === draggedTabId);
                    const toIndex = documents.findIndex(d => d.id === targetDocId);

                    if (fromIndex !== -1 && toIndex !== -1) {
                        // Reorder documents array
                        const [moved] = documents.splice(fromIndex, 1);
                        documents.splice(toIndex, 0, moved);
                        saveDocsToStorage();
                        // Phase 2.4 fix: surface a rolled-back tree reorder.
                        const persisted = await fileTreeStorage.reorderNode(moved.id, toIndex);
                        if (!persisted) {
                            showToast('Could not persist the new order. Please try again.', 'error');
                        }
                        renderTabs();
                        showToast('Tab reordered', 'info', 1000);
                    }
                }
            });
        });
    };
};

// ----- Word Wrap Quick Toggle -----

const setupWordWrapToggle = () => {
    const btn = document.getElementById('word-wrap-toggle');
    if (!btn) return;

    let isWrapped = true; // Matches editor default wordWrap: 'on'

    btn.addEventListener('click', () => {
        isWrapped = !isWrapped;
        editor?.updateOptions({ wordWrap: isWrapped ? 'on' : 'off' });
        btn.querySelector('span').textContent = isWrapped ? 'Wrap: On' : 'Wrap: Off';
        btn.setAttribute('aria-label', (isWrapped ? 'Wrap: On' : 'Wrap: Off') + ' — toggle word wrap');
        showToast(isWrapped ? 'Word wrap enabled' : 'Word wrap disabled', 'info', 1000);
    });
};

// ----- Version History -----
// Inline helpers removed — use initVersionHistory() from features/version-history/index.js

// ----- Mobile Swipe Gestures -----
// Now handled by MobileUIManager in features/mobile/index.js
const setupMobileSwipeGestures = () => {
    // No-op: swipe gestures are handled by mobile module
};

// ----- Mobile UI Setup -----
// Now handled by MobileUIManager in features/mobile/index.js
const setupMobileUI = () => {
    // Expose tab data and functions globally for mobile module
    window.__markups_documents = documents;
    window.__markups_activeDocId = activeDocId;
    window.__markups_switchTab = switchTab;
    window.__markups_closeTab = closeTab;

    // Import and initialize mobile module
    import('./features/mobile/index.js').then(({ mobileUIManager }) => {
        mobileUIManager.initialize();
        // Expose for E2E tests and debug only — no runtime dependency
        if (typeof window !== 'undefined') {
            window.mobileUIManager = mobileUIManager;
        }

        // Apply mobile-specific Monaco settings
        if (mobileUIManager.isMobile() && editor) {
            editor?.updateOptions({
                minimap: { enabled: false },
                lineNumbers: 'off',
                folding: false,
                glyphMargin: false,
                lineDecorationsWidth: 0,
                lineNumbersMinChars: 0,
                overviewRulerLanes: 0,
                scrollbar: {
                    vertical: 'auto',
                    horizontal: 'hidden',
                    verticalScrollbarSize: 8,
                },
                wordWrap: 'on',
                fontSize: 15,
            });
            editor?.layout();
        }
    }).catch(err => {
        console.warn('Mobile module load error:', err);
    });
};

// Handle mobile drawer actions - now handled by mobile module
const _handleMobileDrawerAction = (_action) => { };

// Handle FAB actions - now handled by mobile module
const _handleFabAction = (_action) => { };

const setupDivider = () => {
    let lastLeftRatio = 0.5;
    const divider = document.getElementById('split-divider');
    const leftPane = document.getElementById('edit');
    const rightPane = document.getElementById('preview');
    const container = document.getElementById('container');

    if (!divider || !leftPane || !rightPane || !container) return;

    let isDragging = false;

    // Helper to calculate available width between panes (excluding divider).
    // NOTE: containerRect.width already reflects explorer width because explorer
    // lives inside the container, so we only subtract the divider here.
    const getAvailableWidth = () => {
        const containerRect = container.getBoundingClientRect();
        const dividerWidth = divider.offsetWidth || 8;
        const aiPanel = document.getElementById('ai-writer-panel');
        const aiWidth = aiPanel && getComputedStyle(aiPanel).position !== 'fixed'
            && getComputedStyle(aiPanel).display !== 'none'
            ? aiPanel.offsetWidth
            : 0;
        return Math.max(0, containerRect.width - dividerWidth - aiWidth);
    };

    // Helper: get left sidebar offset, used only for coordinate translation.
    const _getOutlineOffset = () => {
        const explorer = document.getElementById('explorer-drawer');
        return explorer && explorer.classList.contains('open') ? explorer.offsetWidth : 0;
    };

    divider.addEventListener('mouseenter', () => {
        divider.classList.add('hover');
    });

    divider.addEventListener('mouseleave', () => {
        if (!isDragging) {
            divider.classList.remove('hover');
        }
    });

    divider.addEventListener('mousedown', (e) => {
        e.preventDefault();
        isDragging = true;
        divider.classList.add('active');
        document.body.style.cursor = 'col-resize';
        document.body.classList.add('resizing');
    });

    divider.addEventListener('dblclick', () => {
        // Reset to 50/50 split
        const availableWidth = getAvailableWidth();
        const halfWidth = availableWidth / 2;
        leftPane.style.flex = 'none';
        rightPane.style.flex = 'none';
        leftPane.style.width = halfWidth + 'px';
        rightPane.style.width = halfWidth + 'px';
        lastLeftRatio = 0.5;
        if (typeof modesManager !== 'undefined' && modesManager.setSplitRatio) {
            modesManager.setSplitRatio(50);
        }
    });

    const endDrag = () => {
        if (!isDragging) return;
        isDragging = false;
        divider.classList.remove('active');
        divider.classList.remove('hover');
        document.body.style.cursor = 'default';
        document.body.classList.remove('resizing');

        // Persist ratio so it survives reload and stays in sync with modesManager.
        try {
            const availableWidth = getAvailableWidth();
            const ratio = availableWidth > 0 ? parseFloat(leftPane.style.width) / availableWidth : 0.5;
            if (Number.isFinite(ratio) && ratio > 0 && ratio < 1) {
                lastLeftRatio = ratio;
                if (typeof modesManager !== 'undefined' && modesManager.setSplitRatio) {
                    modesManager.setSplitRatio(Math.round(ratio * 100));
                }
            }
        } catch {
            // ignore persistence errors
        }
    };

    divider.addEventListener('mousedown', (e) => {
        e.preventDefault();
        isDragging = true;
        divider.classList.add('active');
        document.body.style.cursor = 'col-resize';
        document.body.classList.add('resizing');
    });

    divider.addEventListener('touchstart', (e) => {
        if (!e.touches || e.touches.length === 0) return;
        isDragging = true;
        divider.classList.add('active');
        document.body.style.cursor = 'col-resize';
        document.body.classList.add('resizing');
    }, { passive: true });

    const applyDrag = (clientX) => {
        if (!isDragging) return;
        const containerRect = container.getBoundingClientRect();
        const availableWidth = getAvailableWidth();

        const offsetX = clientX - containerRect.left;
        const minWidth = 200;
        const maxWidth = availableWidth - minWidth;
        const leftWidth = Math.max(minWidth, Math.min(offsetX, maxWidth));
        const rightWidth = availableWidth - leftWidth;

        leftPane.style.flex = 'none';
        rightPane.style.flex = 'none';
        leftPane.style.width = leftWidth + 'px';
        rightPane.style.width = rightWidth + 'px';

        lastLeftRatio = leftWidth / availableWidth;
    };

    trackedAddEventListener(document, 'mousemove', (e) => {
        applyDrag(e.clientX);
    });

    trackedAddEventListener(document, 'touchmove', (e) => {
        if (!isDragging || !e.touches || e.touches.length === 0) return;
        applyDrag(e.touches[0].clientX);
    }, { passive: true });

    trackedAddEventListener(document, 'mouseup', endDrag);
    trackedAddEventListener(document, 'touchend', endDrag);
    trackedAddEventListener(document, 'touchcancel', endDrag);

    trackedAddEventListener(window, 'resize', () => {
        if (isDragging) return; // Don't resize during drag
        // Only resize in split mode
        if (!document.body.classList.contains('view-split')) return;

        const availableWidth = getAvailableWidth();
        if (availableWidth <= 0) return;

        const newLeft = availableWidth * lastLeftRatio;
        const newRight = availableWidth * (1 - lastLeftRatio);

        leftPane.style.flex = 'none';
        rightPane.style.flex = 'none';
        leftPane.style.width = newLeft + 'px';
        rightPane.style.width = newRight + 'px';
    });

    // Initialize with 50/50 split - only if in split mode
    setTimeout(() => {
        // Only set dimensions if in split mode
        if (!document.body.classList.contains('view-split')) return;

        const availableWidth = getAvailableWidth();
        if (availableWidth > 0) {
            const halfWidth = availableWidth / 2;
            leftPane.style.flex = 'none';
            rightPane.style.flex = 'none';
            leftPane.style.width = halfWidth + 'px';
            rightPane.style.width = halfWidth + 'px';
        }
    }, 100);
};

// ----- Global Escape Key Handler -----
const PALETTE_THEME_CYCLE = ['vs', 'vs-dark', 'hc-black'];
let paletteActiveIndex = 0;
let paletteFiltered = [];

const cyclePaletteTheme = () => {
    const currentIndex = PALETTE_THEME_CYCLE.indexOf(currentTheme);
    const nextTheme = PALETTE_THEME_CYCLE[(currentIndex + 1) % PALETTE_THEME_CYCLE.length];
    currentTheme = nextTheme;
    currentSettings.theme = nextTheme;
    document.querySelectorAll('input[name="editor-theme"]').forEach((radio) => {
        radio.checked = radio.value === nextTheme;
    });
    applyTheme(nextTheme);
    saveThemeSettings(nextTheme);
    showToast(`Theme: ${getThemeName(nextTheme)}`, 'info', 1500);
};

const buildPaletteCommands = () => [
    { id: 'new-doc', title: 'New document', hint: 'Create an empty document', action: () => addNewTab() },
    { id: 'save-md', title: 'Save as Markdown', hint: 'Ctrl+S', action: () => downloadMarkdown() },
    { id: 'import', title: 'Import file', hint: 'Ctrl+O', action: () => importFile() },
    { id: 'share', title: 'Share document', action: () => document.getElementById('share-btn')?.click() },
    { id: 'copy-md', title: 'Copy Markdown', action: () => copyMarkdownToClipboard() },
    { id: 'export-modal', title: 'Export…', hint: 'Ctrl+Shift+E', action: () => openExportModal() },
    { id: 'export-pdf', title: 'Export to PDF', hint: 'Ctrl+P', action: () => exportToPDF() },
    { id: 'export-html', title: 'Export to HTML', action: () => exportToHTML() },
    { id: 'export-docx', title: 'Export to DOC', action: () => exportToDOCX() },
    { id: 'export-png', title: 'Export to PNG', action: () => exportToPNG() },
    { id: 'export-txt', title: 'Export to plain text', action: () => exportToTXT() },
    { id: 'find-replace', title: 'Find & Replace', action: () => document.getElementById('find-replace-btn')?.click() },
    { id: 'view-code', title: 'View: Editor only', action: () => setViewMode('code') },
    { id: 'view-split', title: 'View: Split', action: () => setViewMode('split') },
    { id: 'view-preview', title: 'View: Preview only', action: () => setViewMode('preview') },
    { id: 'focus', title: 'Toggle Focus Mode', action: () => document.getElementById('focus-button')?.click() },
    { id: 'typewriter', title: 'Toggle Typewriter Mode', action: () => document.getElementById('typewriter-button')?.click() },
    { id: 'fullscreen', title: 'Toggle Fullscreen', action: () => toggleFullscreen() },
    { id: 'theme-cycle', title: 'Cycle editor theme', hint: 'Ctrl+D', action: () => cyclePaletteTheme() },
    { id: 'settings', title: 'Open Settings', action: () => document.getElementById('settings-btn')?.click() },
    { id: 'help', title: 'Keyboard shortcuts', hint: 'Ctrl+H', action: () => document.getElementById('help-button')?.click() },
    { id: 'reset-doc', title: 'Reset editor content', action: () => reset() }
];

const isCommandPaletteOpen = () => document.getElementById('command-palette')?.style.display === 'flex';

const renderPaletteList = () => {
    const list = document.getElementById('command-palette-list');
    if (!list) return;
    list.replaceChildren();
    if (paletteFiltered.length === 0) {
        const empty = document.createElement('li');
        empty.className = 'command-palette-empty';
        empty.textContent = 'No matching commands';
        list.appendChild(empty);
        return;
    }
    paletteFiltered.forEach((command, index) => {
        const item = document.createElement('li');
        item.className = `command-palette-item${index === paletteActiveIndex ? ' active' : ''}`;
        item.setAttribute('role', 'option');
        item.innerHTML = '<span class="cmd-title"></span><span class="cmd-hint"></span>';
        item.querySelector('.cmd-title').textContent = command.title;
        item.querySelector('.cmd-hint').textContent = command.hint || '';
        item.addEventListener('click', () => executePaletteCommand(command));
        item.addEventListener('mousemove', () => {
            paletteActiveIndex = index;
            updatePaletteActiveItem();
        });
        list.appendChild(item);
    });
    list.children[paletteActiveIndex]?.scrollIntoView({ block: 'nearest' });
};

const updatePaletteActiveItem = () => {
    const list = document.getElementById('command-palette-list');
    list?.querySelectorAll('.command-palette-item').forEach((item, index) => {
        item.classList.toggle('active', index === paletteActiveIndex);
    });
    list?.children[paletteActiveIndex]?.scrollIntoView({ block: 'nearest' });
};

const executePaletteCommand = (command) => {
    closeCommandPalette();
    try {
        command.action();
    } catch (error) {
        console.error('Command failed:', command.id, error);
        showToast('Command failed', 'error');
    }
};

const filterPaletteCommands = (query) => {
    const normalized = query.trim().toLowerCase();
    paletteFiltered = buildPaletteCommands().filter((command) => (
        !normalized || command.title.toLowerCase().includes(normalized) || (command.hint || '').toLowerCase().includes(normalized)
    ));
    paletteActiveIndex = 0;
    renderPaletteList();
};

const openCommandPalette = () => {
    const palette = document.getElementById('command-palette');
    const overlay = document.getElementById('command-palette-overlay');
    const input = document.getElementById('command-palette-input');
    if (!palette || !input) return;
    palette.style.display = 'flex';
    if (overlay) overlay.style.display = 'block';
    input.value = '';
    filterPaletteCommands('');
    input.focus();
};

const closeCommandPalette = () => {
    const palette = document.getElementById('command-palette');
    const overlay = document.getElementById('command-palette-overlay');
    if (palette) palette.style.display = 'none';
    if (overlay) overlay.style.display = 'none';
};

const toggleCommandPalette = () => (isCommandPaletteOpen() ? closeCommandPalette() : openCommandPalette());

const setupCommandPalette = () => {
    const input = document.getElementById('command-palette-input');
    const overlay = document.getElementById('command-palette-overlay');
    if (!input) return;
    input.addEventListener('input', () => filterPaletteCommands(input.value));
    input.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            event.stopPropagation();
            if (paletteFiltered.length > 0) {
                const direction = event.key === 'ArrowDown' ? 1 : -1;
                paletteActiveIndex = (paletteActiveIndex + direction + paletteFiltered.length) % paletteFiltered.length;
                updatePaletteActiveItem();
            }
        } else if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (paletteFiltered[paletteActiveIndex]) executePaletteCommand(paletteFiltered[paletteActiveIndex]);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            closeCommandPalette();
        }
    });
    overlay?.addEventListener('click', closeCommandPalette);
};

const setupGlobalEscapeKey = () => {
    trackedAddEventListener(document, 'keydown', (e) => {
        if (e.key === 'Escape') {
            let closed = false;

            if (isCommandPaletteOpen()) {
                closeCommandPalette();
                closed = true;
            }

            // Close all modals
            const modals = [
                { modal: '#stats-modal', overlay: '#stats-modal-overlay' },
                { modal: '#help-modal', overlay: '#help-modal-overlay' },
                { modal: '#goals-modal', overlay: '#goals-modal-overlay' },
                { modal: '#templates-modal', overlay: '#templates-modal-overlay' },
                { modal: '#settings-modal', overlay: '#settings-modal-overlay' }
            ];

            modals.forEach(({ modal, overlay }) => {
                const modalEl = document.querySelector(modal);
                const overlayEl = document.querySelector(overlay);
                if (modalEl && modalEl.style.display === 'block') {
                    modalEl.style.display = 'none';
                    if (overlayEl) overlayEl.style.display = 'none';
                    closed = true;
                }
            });

            // Close floating panels
            const panels = ['#lint-panel', '#toc-panel', '#snippets-dropdown', '#toolbar-overflow-sheet', '#callout-dropdown-sheet'];
            panels.forEach(panelId => {
                const panel = document.querySelector(panelId);
                if (panel && !panel.classList.contains('hidden')) {
                    panel.classList.add('hidden');
                    // Also update button active state
                    if (panelId === '#lint-panel') {
                        document.querySelector('#lint-button')?.classList.remove('active');
                    }
                    closed = true;
                }
            });

            // Close search overlay
            const searchOverlay = document.querySelector('#search-overlay');
            if (searchOverlay && !searchOverlay.classList.contains('hidden')) {
                searchOverlay.classList.add('hidden');
                closed = true;
            }

            // Close mobile drawer
            const mobileDrawer = document.querySelector('#mobile-nav-drawer');
            const mobileOverlay = document.querySelector('#mobile-nav-overlay');
            if (mobileDrawer && mobileDrawer.classList.contains('open')) {
                mobileDrawer.classList.remove('open');
                mobileOverlay?.classList.remove('active');
                closed = true;
            }

            // Close export dropdown
            const exportDropdown = document.querySelector('#export-dropdown-wrapper');
            if (exportDropdown?.classList.contains('open')) {
                exportDropdown.classList.remove('open');
                closed = true;
            }

            if (closed) {
                e.preventDefault();
                e.stopPropagation();
            }
        }
    });
};

// ----- entry point -----
const initializeApp = async () => {
    // Bind the visible shell controls before the editor bundle arrives so the
    // toolbar and view controls respond immediately on slow connections.
    setupToolbar();
    initToolbarDensity();
    initPremiumToolbarChrome();
    setupFocusMode();
    setupTypewriterButton();
    setupFullscreenButton();
    setupViewButtons();
    setupImportButton();

    const lastContent = loadLastContent();
    await loadImageStore(); // Resolve durable images before the first preview.
    // Paint the preview before Monaco arrives so the first contentful paint
    // and LCP do not wait on the editor bundle. The editor's setValue below
    // skips re-rendering when the markdown is unchanged.
    const initialMarkdown = lastContent || defaultInput;
    initialPreviewMarkdown = initialMarkdown;
    convert(initialMarkdown);

    monaco = await monacoReady;
    // Define custom Monaco themes first
    defineCustomThemes();

    editor = setupEditor();
    setupSpellcheck(editor);
    // Flush any actions queued before the editor was ready (EDITOR_READY)
    if (pendingEditorActions.length) {
        const queued = pendingEditorActions;
        pendingEditorActions = [];
        queued.forEach((action) => {
            try { action(); } catch (err) { console.error('pendingEditorActions flush failed:', err); }
        });
    }
    if (lastContent) {
        presetValue(lastContent, { focus: false });
    } else {
        presetValue(defaultInput, { focus: false });
    }

    // Initialize UI components
    // Bind the always-visible AI entry point before later async tab hydration.
    // Users can open the lazy-loaded panel as soon as the editor is ready.
    setupAiWriterButton();
    if (document.getElementById('enhanced-toolbar')) {
        toolbarManager.initialize('#enhanced-toolbar', { render: false });
    }
    setupResetButton();
    setupCopyButton(editor);
    setupCopyHTMLButton();
    setupDownloadButton();
    setupExportPDFButton();
    setupAdditionalExportButtons();
    setupImageUpload();
    setupHelpButton();
    setupUpdateNotice();
    setupStatsButton();
    setupTemplatesButton();
    setupSnippetsButton();
    setupCalloutDropdown();
    setupTOCButton();

    // Load and apply scroll sync settings BEFORE setting up the button
    // so the button reads the correct scrollBarSync value
    const scrollBarSettings = loadScrollBarSettings() ?? true;
    initScrollBarSync(scrollBarSettings);

    const cursorSyncSettings = loadCursorSyncSettings() ?? false;
    initCursorSync(cursorSyncSettings);

    setupScrollSyncButton();
    setupLivePreviewEdit();
    setupVideoControls();
    setupImageControls();
    await initTabs();
    await pruneUnreferencedImages();
    // Expose the debug/test editor only after startup has restored the active
    // tab. Otherwise a caller can set content during boot and have initTabs()
    // immediately replace it with the restored document.
    if (typeof window !== 'undefined') {
        window.editor = editor;
    }
    window.addEventListener('pagehide', (event) => {
        if (event.persisted) return; // Keep object URLs alive for back/forward cache.
        for (const [key, value] of [...imageStore.entries()]) {
            if (typeof value === 'string' && value.startsWith('blob:')) {
                revokeImageStoreValue(value);
                imageStore.delete(key);
            }
        }
    });
    // Phase 2.4: synchronous last-resort flush. IDB is async and cannot finish
    // during unload, but the localStorage mirror is synchronous — persist the
    // latest editor content so the final keystrokes survive a fast close.
    window.addEventListener('pagehide', () => {
        try {
            const docIndex = documents.findIndex((d) => d.id === activeDocId);
            if (docIndex !== -1) {
                documents[docIndex].content = editor?.getValue() ?? documents[docIndex].content;
                documents[docIndex].lastModified = Date.now();
            }
            saveDocsToStorage();
        } catch {
            // Unload path: never throw.
        }
    });
    setupSearch();
    setupLinter();
    setupGoals();
    setupKeyboardShortcuts();
    setupVimKeybindings();
    setupGlobalEscapeKey();
    setupCommandPalette();

    const themeSettings = loadThemeSettings() || 'vs';
    initThemeSelector(themeSettings);

    // Initialize split-view divider after modes/editor are ready.
    setupDivider();

    const darkModeSettings = loadDarkModeSettings() || false;
    initDarkMode(darkModeSettings);

    setupSettingsModal();
    setupMobileUI();
    setupExportModal();
    shareManager.initialize({
        getMarkdown: () => editor?.getValue() ?? '',
        getPortableMarkdown: (markdown) => localMediaStore.portableMarkdown(markdown, imageStore),
        getTitle: () => {
            const fromPage = document.getElementById('page-filename')?.textContent?.trim();
            if (fromPage && fromPage !== 'Untitled.md') return fromPage.replace(/\.md$/i, '');
            try {
                return deriveDocumentTitle(editor?.getValue() ?? '') || 'document';
            } catch {
                return 'document';
            }
        },
        onIncomingDoc: ({ markdown, title }) => openMarkdownInNewTab({ markdown, title })
    });
    initializeCloudAccount({
        getCurrentDocument: () => {
            const current = documents.find(doc => doc.id === activeDocId);
            return current ? { noteId: current.noteId, title: current.title, content: editor?.getValue() ?? current.content } : null;
        },
        getPortableMarkdown: (markdown) => localMediaStore.portableMarkdown(markdown, imageStore),
        openCloudDocument: ({ title, content }) => openMarkdownInNewTab({ title, markdown: content })
    });
    handleIncomingShare();

    // New features
    setupFindReplaceButton();
    setupURLAutoFormat();
    setupURLToolbarButton();
    setupClipboardImagePaste();
    setupDragDropTabs();
    setupWordWrapToggle();
    // Version history (modular)
    initVersionHistory({
        editorInstance: editor,
        defaultContent: defaultInput,
        hasEdited,
        getActiveNoteId: () => documents.find(doc => doc.id === activeDocId)?.noteId,
        onRestored: ({ noteId, content }) => {
            const document = documents.find(doc => doc.noteId === noteId);
            if (document) {
                document.content = content;
                document.lastModified = Date.now();
                if (document.id === activeDocId) {
                    editor?.setValue(content);
                    hasEdited = true;
                    setHasEdited(true);
                }
            }
        }
    });
    setupMobileSwipeGestures();

    // Restore saved view mode
    const savedViewMode = loadViewMode();
    if (savedViewMode && savedViewMode !== 'split') {
        setViewMode(savedViewMode);
    }

    // Initialize stats with current content
    updateStats(editor?.getValue());

    // Breadcrumb: current heading path in status bar
    setupBreadcrumb(editor);

    // Browser-style file tabs in the header
    setupHeaderQuickTabs();

    // Custom context menu
    appContextMenuManager.initialize();

    // Initialize image resize feature (lazy — keep off critical boot path)
    import('./features/image-resize/index.js')
        .then(({ initImageResize }) => initImageResize({
            editor,
            // Skip full preview convert so customize/resize does not blink-reload #output
            onMarkdownChange: applyMarkdownFromPreviewEdit
        }))
        .catch((err) => console.warn('Image resize module load error:', err));

    // Slash commands menu — lazy-loaded after editor init (Sprint 3.3)
    setupSlashCommands();

    // Backlinks + wikilinks panel — lazy-loaded after tabs/editor are ready
    setupBacklinksPanel();
};

const setupSlashCommands = () => {
    import('./features/slash-commands/index.js')
        .then(({ slashCommandsManager }) => slashCommandsManager.initialize(editor))
        .catch((err) => console.warn('Slash commands module load error:', err));
};

const setupBacklinksPanel = async () => {
    try {
        const [managerModule, panelModule] = await Promise.all([
            import('./features/backlinks/index.js'),
            import('./features/backlinks/panel.js')
        ]);
        backlinksManager = new managerModule.BacklinksManager({
            noteStorage,
            documents,
            activeDocId,
            onSwitchTab: switchTab,
            editor
        });
        backlinksPanel = new panelModule.BacklinksPanel(backlinksManager);
        backlinksManager.initialize();
        backlinksPanel.initialize();
    } catch (err) {
        console.warn('Backlinks module load error:', err);
    }
};

// ----- PWA Support -----

// Capture the install prompt event
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    // Show install button/prompt if needed

});

// Handle app installed
window.addEventListener('appinstalled', () => {

});

// Register service worker
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js')
            .then((registration) => {

                // Check for updates periodically (every 30 minutes)
                setInterval(() => {
                    registration.update();
                }, APP_CONFIG.SERVICE_WORKER_UPDATE_INTERVAL_MS);
            })
            .catch((_error) => {
            });
    });
}

document.addEventListener("DOMContentLoaded", () => {
    initializeApp().catch((error) => {
        console.error('Failed to initialize app:', error);
    });

    // Cleanup custom context menu on unload/reload to avoid duplicate listeners.
    window.addEventListener('pagehide', () => {
        try {
            appContextMenuManager.dispose();
            stopVersionHistoryPolling();
            backlinksPanel?.dispose();
            backlinksManager?.dispose();
        } catch {
            // ignore cleanup errors
        }
    });
});


