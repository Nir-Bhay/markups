import {
    ALIGNMENTS,
    createSampleTable,
    insertGridAt,
    normalizeTable,
    parseMarkdownTable,
    parseTsv,
    serializeMarkdownTable
} from './tableModel.js';

const STORAGE_KEY = 'markups.tableEditor.v1';

const state = {
    table: createSampleTable(),
    pad: true
};

const grid = document.getElementById('editor-grid');
const head = document.getElementById('grid-head');
const body = document.getElementById('grid-body');
const output = document.getElementById('markdown-output');
const copyButton = document.getElementById('copy-markdown');
const copyStatus = document.getElementById('copy-status');
const addRowButton = document.getElementById('add-row');
const addColumnButton = document.getElementById('add-column');
const padToggle = document.getElementById('pad-columns');
const importInput = document.getElementById('import-input');
const importButton = document.getElementById('import-table');
const importStatus = document.getElementById('import-status');

if (grid && head && body && output) {
    const statusTimers = new Map();

    const setStatus = (element, message) => {
        if (!element) return;
        element.textContent = message;
        const previous = statusTimers.get(element);
        if (previous) clearTimeout(previous);
        statusTimers.set(element, setTimeout(() => { element.textContent = ''; }, 4000));
    };

    const saveState = () => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({ table: state.table, pad: state.pad }));
        } catch {
            // Storage can be unavailable in private or restricted contexts.
        }
    };

    const loadState = () => {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw);
            if (parsed && parsed.table) {
                state.table = normalizeTable(parsed.table);
                state.pad = parsed.pad !== false;
            }
        } catch {
            // Ignore malformed or unavailable storage and keep the sample table.
        }
    };

    const updateOutput = () => {
        output.value = serializeMarkdownTable(state.table, { pad: state.pad });
    };

    const makeCellInput = (value, row, col, label) => {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'cell-input';
        input.value = value;
        input.dataset.row = String(row);
        input.dataset.col = String(col);
        input.setAttribute('aria-label', label);
        input.autocomplete = 'off';
        input.spellcheck = false;
        return input;
    };

    const makeRemoveButton = (action, index, label) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'icon-button';
        button.dataset.action = action;
        button.dataset.index = String(index);
        button.setAttribute('aria-label', label);
        button.title = label;
        button.textContent = '×';
        return button;
    };

    const renderGrid = () => {
        const { header, align, rows } = state.table;
        head.replaceChildren();
        const headRow = document.createElement('tr');
        header.forEach((text, c) => {
            const th = document.createElement('th');
            th.scope = 'col';
            const input = makeCellInput(text, -1, c, `Column ${c + 1} header`);
            const controls = document.createElement('div');
            controls.className = 'col-controls';
            const select = document.createElement('select');
            select.dataset.col = String(c);
            select.setAttribute('aria-label', `Alignment for column ${c + 1}`);
            for (const value of ALIGNMENTS) {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = value === 'default' ? 'Default' : value[0].toUpperCase() + value.slice(1);
                if (align[c] === value) option.selected = true;
                select.append(option);
            }
            const remove = makeRemoveButton('remove-column', c, `Remove column ${c + 1}`);
            remove.disabled = header.length <= 1;
            controls.append(select, remove);
            th.append(input, controls);
            headRow.append(th);
        });
        const headActions = document.createElement('th');
        headActions.className = 'row-actions';
        headActions.setAttribute('aria-hidden', 'true');
        headRow.append(headActions);
        head.append(headRow);

        body.replaceChildren();
        rows.forEach((row, r) => {
            const tr = document.createElement('tr');
            row.forEach((text, c) => {
                const td = document.createElement('td');
                td.append(makeCellInput(text, r, c, `Row ${r + 1}, column ${c + 1}`));
                tr.append(td);
            });
            const actions = document.createElement('td');
            actions.className = 'row-actions';
            actions.append(makeRemoveButton('remove-row', r, `Remove row ${r + 1}`));
            tr.append(actions);
            body.append(tr);
        });
    };

    const refresh = () => {
        renderGrid();
        updateOutput();
        saveState();
    };

    const addRow = () => {
        state.table.rows.push(Array.from({ length: state.table.header.length }, () => ''));
        refresh();
        const newRow = body.querySelector('tr:last-child input.cell-input');
        if (newRow) newRow.focus();
    };

    const addColumn = () => {
        state.table.header.push('');
        state.table.align.push('default');
        for (const row of state.table.rows) row.push('');
        refresh();
        const inputs = head.querySelectorAll('input.cell-input');
        const last = inputs[inputs.length - 1];
        if (last) last.focus();
    };

    const removeRow = (index) => {
        if (!state.table.rows[index]) return;
        state.table.rows.splice(index, 1);
        refresh();
    };

    const removeColumn = (index) => {
        if (state.table.header.length <= 1) return;
        state.table.header.splice(index, 1);
        state.table.align.splice(index, 1);
        for (const row of state.table.rows) row.splice(index, 1);
        refresh();
    };

    grid.addEventListener('input', (event) => {
        const input = event.target.closest('input.cell-input');
        if (!input) return;
        const row = Number(input.dataset.row);
        const col = Number(input.dataset.col);
        if (row === -1) state.table.header[col] = input.value;
        else if (state.table.rows[row]) state.table.rows[row][col] = input.value;
        updateOutput();
        saveState();
    });

    grid.addEventListener('change', (event) => {
        const select = event.target.closest('select');
        if (!select) return;
        const col = Number(select.dataset.col);
        state.table.align[col] = select.value;
        updateOutput();
        saveState();
    });

    grid.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-action]');
        if (!button) return;
        const index = Number(button.dataset.index);
        if (button.dataset.action === 'remove-column') removeColumn(index);
        if (button.dataset.action === 'remove-row') removeRow(index);
    });

    grid.addEventListener('paste', (event) => {
        const clipboard = event.clipboardData?.getData('text/plain') ?? '';
        if (!clipboard.includes('\t') && !clipboard.includes('\n')) return;
        const input = event.target.closest('input.cell-input');
        if (!input) return;
        const pasted = parseTsv(clipboard);
        if (!pasted) return;
        event.preventDefault();
        const startRow = Number(input.dataset.row) + 1;
        const startCol = Number(input.dataset.col);
        state.table = insertGridAt(state.table, startRow, startCol, pasted);
        refresh();
        setStatus(copyStatus, `Pasted ${pasted.length} row${pasted.length === 1 ? '' : 's'} from the clipboard.`);
    });

    if (addRowButton) addRowButton.addEventListener('click', addRow);
    if (addColumnButton) addColumnButton.addEventListener('click', addColumn);

    if (padToggle) {
        padToggle.addEventListener('change', () => {
            state.pad = padToggle.checked;
            updateOutput();
            saveState();
        });
    }

    if (copyButton) {
        copyButton.addEventListener('click', async () => {
            const text = output.value;
            let copied = false;
            try {
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(text);
                    copied = true;
                }
            } catch {
                copied = false;
            }
            if (!copied) {
                output.focus();
                output.select();
                try {
                    copied = document.execCommand('copy');
                } catch {
                    copied = false;
                }
            }
            setStatus(copyStatus, copied ? 'Copied Markdown to clipboard.' : 'Select the Markdown above and copy it manually.');
        });
    }

    if (importButton && importInput) {
        importButton.addEventListener('click', () => {
            const parsed = parseMarkdownTable(importInput.value);
            if (!parsed) {
                setStatus(importStatus, 'That does not look like a Markdown table. Include a header row and a delimiter row such as | --- | --- |.');
                return;
            }
            state.table = normalizeTable(parsed);
            refresh();
            setStatus(importStatus, `Loaded table with ${parsed.rows.length} body row${parsed.rows.length === 1 ? '' : 's'}.`);
        });
    }

    loadState();
    if (padToggle) padToggle.checked = state.pad;
    renderGrid();
    updateOutput();
}
