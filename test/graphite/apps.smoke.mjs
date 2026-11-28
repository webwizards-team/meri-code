/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Uses fake app responses in an isolated browser profile, never a paid model.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';

const preview = process.env.GRAPHITE_PREVIEW_URL || 'http://127.0.0.1:9847/';
const artifacts = process.env.GRAPHITE_ARTIFACTS_DIR || path.join(import.meta.dirname, 'screenshots', 'connected-apps');
await mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({ channel: process.env.GRAPHITE_BROWSER || 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
const page = await context.newPage();
const errors = [];
const generations = [];
let failDiscovery = false;
page.on('pageerror', error => errors.push(error.message));
await page.route('**/ai-chat/apps/opencode/models', route => route.fulfill({ status: failDiscovery ? 502 : 200, contentType: 'application/json', body: JSON.stringify(failDiscovery
	? { error: { message: 'Open OpenCode V2 on this computer and try again.' } }
	: { data: [
		{ id: 'connected-coder', providerID: 'custom', name: 'OpenCode Test Model', variants: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'deep'] },
		{ id: 'connected-coder', providerID: 'other', name: 'Basic Test Model', variants: [] },
	] }) }));
await page.route('**/ai-chat/apps/opencode/generate', async route => {
	generations.push(route.request().postDataJSON());
	await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: 'سلام! پاسخ آزمایشی از اتصال OpenCode.' }) });
});
const checks = [];
const check = name => { checks.push(name); console.log('PASS ' + name); };
try {
	await page.goto(preview, { waitUntil: 'domcontentloaded' });
	const chat = page.locator('.ai-chat');
	await expect(chat.locator('.ai-chat-input')).toBeVisible({ timeout: 60_000 });
	await chat.getByRole('button', { name: 'Model Settings', exact: true }).click();
	await chat.getByRole('button', { name: 'Detect OpenCode', exact: true }).click();
	await expect(page.getByRole('option', { name: /OpenCode Test Model/ })).toBeVisible();
	await page.getByRole('option', { name: /OpenCode Test Model/ }).click();
	await expect(chat.getByRole('status')).toContainText('Connected to OpenCode');
	check('connect OpenCode and select a model from its catalog');
	const effort = chat.getByRole('button', { name: 'Reasoning effort: Default', exact: true });
	await effort.focus();
	await page.keyboard.press('ArrowDown');
	const levels = chat.getByRole('menu', { name: 'Reasoning effort', exact: true });
	await expect(levels).toBeVisible();
	await expect(levels.getByRole('menuitemradio')).toHaveCount(8);
	await expect(levels.getByRole('menuitemradio', { name: 'Max', exact: true })).toBeVisible();
	await expect(levels.getByRole('menuitemradio', { name: 'deep', exact: true })).toBeVisible();
	await expect(chat.locator('input[type=range]')).toHaveCount(0);
	await levels.getByRole('menuitemradio', { name: 'High', exact: true }).click();
	await expect(chat.getByRole('button', { name: 'Reasoning effort: High', exact: true })).toBeFocused();
	await page.screenshot({ path: path.join(artifacts, 'selected-reasoning.png') });
	check('model-provided levels, custom variant, menu keyboard access, and selection');
	const input = chat.getByRole('textbox', { name: 'Message AI Chat', exact: true });
	await input.fill('این کد را بررسی کن');
	await input.press('Enter');
	await expect(chat.getByRole('status')).toHaveText('Response complete');
	await expect(chat.locator('.ai-chat-message-assistant')).toContainText('پاسخ آزمایشی');
	assert.deepEqual(generations.map(generation => generation.model), [{ id: 'connected-coder', providerID: 'custom', variant: 'high' }]);
	assert.ok(generations[0].prompt.includes('این کد را بررسی کن'));
	check('route generation through OpenCode with the selected provider and real variant');
	await page.reload({ waitUntil: 'domcontentloaded' });
	await expect(chat.getByRole('button', { name: 'Reasoning effort: High', exact: true })).toBeVisible({ timeout: 60_000 });
	await chat.locator('.ai-chat-provider').click();
	const models = chat.getByRole('menu', { name: 'Choose a model', exact: true });
	await expect(models.getByRole('menuitemradio', { name: /Basic Test Model/ })).toBeVisible();
	await models.getByRole('menuitemradio', { name: /Basic Test Model/ }).click();
	await expect(chat.getByRole('button', { name: 'Reasoning effort: Default', exact: true })).toBeVisible();
	await chat.locator('.ai-chat-provider').click();
	await expect(models.locator('[aria-checked=true]')).toHaveCount(1);
	await page.keyboard.press('Escape');
	await chat.getByRole('button', { name: 'Reasoning effort: Default', exact: true }).click();
	await expect(levels.getByRole('menuitemradio')).toHaveCount(1);
	await expect(levels).toContainText('No adjustable reasoning levels');
	await page.setViewportSize({ width: 1024, height: 768 });
	await chat.getByRole('button', { name: 'Reasoning effort: Default', exact: true }).click();
	await page.screenshot({ path: path.join(artifacts, 'default-reasoning-narrow.png') });
	check('reload, refreshed app catalog, duplicate model IDs, and clearing unsupported variants');
	await page.keyboard.press('Escape');
	await chat.getByRole('button', { name: 'Model Settings', exact: true }).click();
	await expect(chat.locator('.ai-chat-app-summary')).toContainText('via OpenCode');
	await expect(chat.getByRole('textbox', { name: 'API base URL', exact: true })).toBeHidden();
	await chat.getByRole('button', { name: 'Connect an App…', exact: true }).click();
	await expect(page.getByRole('option', { name: /^OpenCode/ })).toBeVisible();
	await expect(page.getByRole('option', { name: /^Ollama/ })).toBeVisible();
	await expect(page.getByRole('option', { name: /^LM Studio/ })).toBeVisible();
	await page.keyboard.press('Escape');
	failDiscovery = true;
	await chat.getByRole('button', { name: 'Detect OpenCode', exact: true }).click();
	await expect(chat.locator('.ai-chat-error')).toContainText('Open OpenCode V2');
	check('app settings, other supported apps, and actionable disconnected state');
	assert.deepEqual(errors, []);
	await writeFile(path.join(artifacts, 'results.json'), JSON.stringify({ checks, errors, generationCount: generations.length }, null, 2));
} finally {
	await page.screenshot({ path: path.join(artifacts, 'last-state.png') }).catch(() => {});
	await context.close();
	await browser.close();
}
