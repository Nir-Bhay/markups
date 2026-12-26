import { describe, it, expect } from 'vitest';
import {
    createSampleTable,
    escapeCell,
    gridToTable,
    insertGridAt,
    isDelimiterRow,
    normalizeTable,
    parseAlignment,
    parseMarkdownTable,
    parseTsv,
    serializeMarkdownTable,
    splitRow,
    unescapeCell
} from '../tools/tableModel.js';

describe('tableModel', () => {
    it('parses a GFM table with alignment and body rows', () => {
        const parsed = parseMarkdownTable([
            '| Task | Owner | Status |',
            '| :--- | :---: | ---: |',
            '| Draft outline | Maya | Done |',
            '| Review examples | Team | In progress |'
        ].join('\n'));
        expect(parsed).toEqual({
            header: ['Task', 'Owner', 'Status'],
            align: ['left', 'center', 'right'],
            rows: [
                ['Draft outline', 'Maya', 'Done'],
                ['Review examples', 'Team', 'In progress']
            ]
        });
    });

    it('parses tables without outer pipes and pads short rows', () => {
        const parsed = parseMarkdownTable('A | B | C\n--- | --- | ---\n1 | 2');
        expect(parsed).toEqual({
            header: ['A', 'B', 'C'],
            align: ['default', 'default', 'default'],
            rows: [['1', '2', '']]
        });
    });

    it('unescapes pipes and backslashes when parsing cells', () => {
        const parsed = parseMarkdownTable('| Expr | Note |\n| --- | --- |\n| a \\| b | C:\\\\path |');
        expect(parsed.rows[0]).toEqual(['a | b', 'C:\\path']);
    });

    it('returns null for text that is not a Markdown table', () => {
        expect(parseMarkdownTable('Just a paragraph.')).toBeNull();
        expect(parseMarkdownTable('| A | B |\n| not a delimiter |')).toBeNull();
        expect(parseMarkdownTable('| A | B |\n| --- |')).toBeNull();
        expect(parseMarkdownTable('')).toBeNull();
    });

    it('escapes pipes and backslashes when serializing cells', () => {
        expect(escapeCell('a | b')).toBe('a \\| b');
        expect(escapeCell('C:\\path')).toBe('C:\\\\path');
        expect(unescapeCell('a \\| b')).toBe('a | b');
        expect(unescapeCell('C:\\\\path')).toBe('C:\\path');
    });

    it('serializes padded readable GFM source with alignment colons', () => {
        const markdown = serializeMarkdownTable({
            header: ['Task', 'Owner', 'Status'],
            align: ['default', 'default', 'center'],
            rows: [
                ['Draft outline', 'Maya', 'Done'],
                ['Review', 'Team', 'In progress']
            ]
        });
        expect(markdown).toBe([
            '| Task          | Owner |   Status    |',
            '| ------------- | ----- | :---------: |',
            '| Draft outline | Maya  |    Done     |',
            '| Review        | Team  | In progress |'
        ].join('\n'));
    });

    it('serializes compact output when padding is disabled', () => {
        const markdown = serializeMarkdownTable({
            header: ['A', 'B'],
            align: ['right', 'left'],
            rows: [['1', '2']]
        }, { pad: false });
        expect(markdown).toBe('| A | B |\n| ---: | :--- |\n| 1 | 2 |');
    });

    it('round-trips a table through serialize and parse', () => {
        const table = {
            header: ['Name', 'Value | unit', 'Path'],
            align: ['left', 'center', 'right'],
            rows: [
                ['Alpha', '1 | 2', 'C:\\temp'],
                ['Beta', 'x', 'y']
            ]
        };
        expect(parseMarkdownTable(serializeMarkdownTable(table))).toEqual(table);
    });

    it('detects delimiter rows and alignment markers', () => {
        expect(isDelimiterRow('| --- | :---: | ---: | :--- |')).toBe(true);
        expect(isDelimiterRow('| - | -- |')).toBe(true);
        expect(isDelimiterRow('| a | b |')).toBe(false);
        expect(parseAlignment(':---')).toBe('left');
        expect(parseAlignment(':---:')).toBe('center');
        expect(parseAlignment('---:')).toBe('right');
        expect(parseAlignment('---')).toBe('default');
    });

    it('splits rows with escaped pipes and trailing escaped pipes', () => {
        expect(splitRow('| a | b \\| c |')).toEqual(['a', 'b \\| c']);
        expect(splitRow('a | b')).toEqual(['a', 'b']);
        expect(splitRow('| a | b\\|')).toEqual(['a', 'b\\|']);
    });

    it('parses tab-separated spreadsheet data and pads short rows', () => {
        expect(parseTsv('Task\tOwner\tStatus\nDraft\tMaya\tDone\nReview\tTeam')).toEqual([
            ['Task', 'Owner', 'Status'],
            ['Draft', 'Maya', 'Done'],
            ['Review', 'Team', '']
        ]);
        expect(parseTsv('no tabs here')).toBeNull();
        expect(parseTsv('"Quoted"\t"Say ""hi"""\n1\t2')).toEqual([
            ['Quoted', 'Say "hi"'],
            ['1', '2']
        ]);
    });

    it('converts a pasted grid into a table', () => {
        expect(gridToTable([['A', 'B'], ['1', '2']])).toEqual({
            header: ['A', 'B'],
            align: ['default', 'default'],
            rows: [['1', '2']]
        });
        expect(gridToTable([])).toBeNull();
    });

    it('inserts pasted cells at the focused header or body position', () => {
        const base = {
            header: ['A', 'B'],
            align: ['default', 'default'],
            rows: [['1', '2']]
        };
        const fromHeader = insertGridAt(base, 0, 1, [['X', 'Y'], ['3', '4']]);
        expect(fromHeader).toEqual({
            header: ['A', 'X', 'Y'],
            align: ['default', 'default', 'default'],
            rows: [['1', '3', '4']]
        });
        const fromBody = insertGridAt(base, 1, 0, [['9', '8'], ['7', '6']]);
        expect(fromBody).toEqual({
            header: ['A', 'B'],
            align: ['default', 'default'],
            rows: [['9', '8'], ['7', '6']]
        });
    });

    it('normalizes malformed tables and keeps the sample table valid', () => {
        expect(normalizeTable({ header: ['A', 'B'], align: ['bogus'], rows: [['1']] })).toEqual({
            header: ['A', 'B'],
            align: ['default', 'default'],
            rows: [['1', '']]
        });
        const sample = createSampleTable();
        expect(parseMarkdownTable(serializeMarkdownTable(sample))).toEqual(sample);
    });
});
