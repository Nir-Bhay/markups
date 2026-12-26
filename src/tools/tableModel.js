export const ALIGNMENTS = ['default', 'left', 'center', 'right'];

export function escapeCell(value) {
    return String(value ?? '')
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/\s*\n\s*/g, ' ')
        .trim();
}

export function unescapeCell(value) {
    const text = String(value ?? '');
    let out = '';
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '|' || text[i + 1] === '\\')) {
            out += text[i + 1];
            i += 1;
        } else {
            out += ch;
        }
    }
    return out.trim();
}

function endsWithUnescapedPipe(text) {
    if (!text.endsWith('|')) return false;
    let backslashes = 0;
    for (let i = text.length - 2; i >= 0 && text[i] === '\\'; i -= 1) backslashes += 1;
    return backslashes % 2 === 0;
}

export function splitRow(line) {
    let text = String(line ?? '').trim();
    if (text.startsWith('|')) text = text.slice(1);
    const cells = [];
    let current = '';
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '\\' && i + 1 < text.length) {
            current += ch + text[i + 1];
            i += 1;
            continue;
        }
        if (ch === '|') {
            cells.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    cells.push(current.trim());
    if (cells.length > 1 && cells[cells.length - 1] === '' && endsWithUnescapedPipe(text)) {
        cells.pop();
    }
    return cells;
}

export function isDelimiterRow(line) {
    const cells = splitRow(line);
    if (!cells.length) return false;
    return cells.every((cell) => /^:?-+:?$/.test(cell.replace(/\s+/g, '')));
}

export function parseAlignment(cell) {
    const compact = String(cell ?? '').replace(/\s+/g, '');
    const left = compact.startsWith(':');
    const right = compact.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return 'default';
}

export function parseMarkdownTable(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    let start = 0;
    while (start < lines.length && lines[start].trim() === '') start += 1;
    if (start + 1 >= lines.length) return null;
    const headerLine = lines[start];
    const delimiterLine = lines[start + 1];
    if (!headerLine.includes('|') || !isDelimiterRow(delimiterLine)) return null;
    const header = splitRow(headerLine).map(unescapeCell);
    const delimiterCells = splitRow(delimiterLine);
    if (!header.length || delimiterCells.length !== header.length) return null;
    const align = delimiterCells.map(parseAlignment);
    const rows = [];
    for (let i = start + 2; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.trim() === '' || !line.includes('|')) break;
        const cells = splitRow(line).map(unescapeCell);
        while (cells.length < header.length) cells.push('');
        rows.push(cells.slice(0, header.length));
    }
    return { header, align, rows };
}

function delimiterCell(alignment) {
    if (alignment === 'center') return ':---:';
    if (alignment === 'right') return '---:';
    if (alignment === 'left') return ':---';
    return '---';
}

export function serializeMarkdownTable(table, { pad = true } = {}) {
    const header = (table?.header ?? []).map(escapeCell);
    const columns = Math.max(header.length, 1);
    while (header.length < columns) header.push('');
    const align = Array.from({ length: columns }, (_, c) => (
        ALIGNMENTS.includes(table?.align?.[c]) ? table.align[c] : 'default'
    ));
    const delimiter = align.map(delimiterCell);
    const rows = (table?.rows ?? []).map((row) => {
        const cells = (row ?? []).map(escapeCell);
        while (cells.length < columns) cells.push('');
        return cells.slice(0, columns);
    });
    const lines = [header, delimiter, ...rows];
    if (!pad) {
        return lines.map((cells) => '| ' + cells.join(' | ') + ' |').join('\n');
    }
    const minimum = align.map((a) => (a === 'center' ? 5 : a === 'left' || a === 'right' ? 4 : 3));
    const widths = Array.from({ length: columns }, (_, c) => Math.max(
        minimum[c],
        ...lines.map((cells) => cells[c].length)
    ));
    const padCell = (text, c) => {
        const extra = widths[c] - text.length;
        if (extra <= 0) return text;
        if (align[c] === 'right') return ' '.repeat(extra) + text;
        if (align[c] === 'center') {
            const left = Math.floor(extra / 2);
            return ' '.repeat(left) + text + ' '.repeat(extra - left);
        }
        return text + ' '.repeat(extra);
    };
    const delimiterRow = align.map((a, c) => {
        const width = widths[c];
        if (a === 'center') return ':' + '-'.repeat(width - 2) + ':';
        if (a === 'right') return '-'.repeat(width - 1) + ':';
        if (a === 'left') return ':' + '-'.repeat(width - 1);
        return '-'.repeat(width);
    });
    return [header, delimiterRow, ...rows]
        .map((cells) => '| ' + cells.map((text, c) => padCell(text, c)).join(' | ') + ' |')
        .join('\n');
}

export function parseTsv(text) {
    const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
    if (!normalized.includes('\t')) return null;
    const lines = normalized.split('\n');
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (!lines.length) return null;
    const rows = lines.map((line) => line.split('\t').map((cell) => {
        let value = cell;
        if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
            value = value.slice(1, -1).replace(/""/g, '"');
        }
        return value.trim();
    }));
    const columns = Math.max(...rows.map((row) => row.length));
    return rows.map((row) => {
        const cells = row.slice();
        while (cells.length < columns) cells.push('');
        return cells;
    });
}

export function normalizeTable(table) {
    const header = Array.isArray(table?.header) ? table.header.map((cell) => String(cell ?? '')) : [];
    if (!header.length) header.push('');
    const columns = header.length;
    const align = Array.from({ length: columns }, (_, c) => (
        ALIGNMENTS.includes(table?.align?.[c]) ? table.align[c] : 'default'
    ));
    const rows = Array.isArray(table?.rows)
        ? table.rows.map((row) => {
            const cells = Array.isArray(row) ? row.map((cell) => String(cell ?? '')) : [];
            while (cells.length < columns) cells.push('');
            return cells.slice(0, columns);
        })
        : [];
    return { header, align, rows };
}

export function gridToTable(rows) {
    if (!Array.isArray(rows) || !rows.length) return null;
    const columns = Math.max(...rows.map((row) => row.length));
    const header = rows[0].slice();
    while (header.length < columns) header.push('');
    return {
        header,
        align: Array.from({ length: columns }, () => 'default'),
        rows: rows.slice(1).map((row) => {
            const cells = row.slice();
            while (cells.length < columns) cells.push('');
            return cells;
        })
    };
}

export function insertGridAt(table, startRow, startCol, grid) {
    const next = normalizeTable(table);
    const gridColumns = Math.max(...grid.map((row) => row.length));
    const columns = Math.max(next.header.length, startCol + gridColumns);
    while (next.header.length < columns) next.header.push('');
    while (next.align.length < columns) next.align.push('default');
    for (const row of next.rows) while (row.length < columns) row.push('');
    grid.forEach((gridRow, r) => {
        const targetRow = startRow + r;
        if (targetRow === 0) {
            gridRow.forEach((value, c) => { next.header[startCol + c] = value; });
            return;
        }
        while (next.rows.length < targetRow) {
            next.rows.push(Array.from({ length: columns }, () => ''));
        }
        gridRow.forEach((value, c) => { next.rows[targetRow - 1][startCol + c] = value; });
    });
    return next;
}

export function createSampleTable() {
    return {
        header: ['Task', 'Owner', 'Status'],
        align: ['default', 'default', 'center'],
        rows: [
            ['Draft outline', 'Maya', 'Done'],
            ['Review examples', 'Team', 'In progress'],
            ['Publish post', 'Sam', 'Todo']
        ]
    };
}
