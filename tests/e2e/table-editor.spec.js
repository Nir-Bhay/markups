import { test, expect } from '@playwright/test';

test.describe('Markdown table editor tool', () => {
    test('renders the tool with sample table and canonical metadata', async ({ page }) => {
        const response = await page.goto('/tools/markdown-table-editor');
        expect(response?.status()).toBe(200);
        await expect(page.getByRole('heading', { level: 1, name: 'Markdown Table Generator & Editor' })).toBeVisible();
        await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'https://markups.dev/tools/markdown-table-editor');
        await expect(page.locator('#grid-head input.cell-input')).toHaveCount(3);
        await expect(page.locator('#grid-body input.cell-input')).toHaveCount(9);
        await expect(page.locator('#markdown-output')).toHaveValue(/\| Task\s+\| Owner \|/);
        await expect(page.locator('#markdown-output')).toHaveValue(/\| :---------: \|/);
    });

    test('edits cells, adds rows and columns, and changes alignment', async ({ page }) => {
        await page.goto('/tools/markdown-table-editor');
        await page.locator('#grid-head input.cell-input').first().fill('Item');
        await expect(page.locator('#markdown-output')).toHaveValue(/\| Item\s+\|/);
        await page.getByRole('button', { name: '+ Add row' }).click();
        await expect(page.locator('#grid-body tr')).toHaveCount(4);
        await page.getByRole('button', { name: '+ Add column' }).click();
        await expect(page.locator('#grid-head input.cell-input')).toHaveCount(4);
        await page.locator('#grid-head select').first().selectOption('right');
        const output = await page.locator('#markdown-output').inputValue();
        expect(output.split('\n')[1]).toMatch(/---:/);
    });

    test('imports an existing Markdown table and persists across reload', async ({ page }) => {
        await page.goto('/tools/markdown-table-editor');
        await page.locator('details.import-panel summary').click();
        await page.locator('#import-input').fill('| Name | Score |\n| :--- | ---: |\n| Ada | 10 |\n| Lin | 9 |');
        await page.getByRole('button', { name: 'Load table' }).click();
        await expect(page.locator('#grid-head input.cell-input').first()).toHaveValue('Name');
        await expect(page.locator('#grid-body tr')).toHaveCount(2);
        await expect(page.locator('#markdown-output')).toHaveValue(/\| Ada\s+\|\s+10 \|/);
        await page.reload();
        await expect(page.locator('#grid-head input.cell-input').first()).toHaveValue('Name');
    });

    test('pastes tab-separated spreadsheet cells into the grid', async ({ page }) => {
        await page.goto('/tools/markdown-table-editor');
        await page.evaluate(() => {
            const input = document.querySelector('#grid-body input.cell-input');
            input.focus();
            const data = new DataTransfer();
            data.setData('text/plain', 'Alpha\t10\nBeta\t20');
            input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        await expect(page.locator('#grid-body input.cell-input').nth(0)).toHaveValue('Alpha');
        await expect(page.locator('#grid-body input.cell-input').nth(1)).toHaveValue('10');
        await expect(page.locator('#grid-body input.cell-input').nth(3)).toHaveValue('Beta');
    });

    test('escapes pipes typed in a cell', async ({ page }) => {
        await page.goto('/tools/markdown-table-editor');
        await page.locator('#grid-body input.cell-input').first().fill('a | b');
        await expect(page.locator('#markdown-output')).toHaveValue(/a \\\| b/);
    });
});
