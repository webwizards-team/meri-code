/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Run after `node test/graphite/preview.mjs`. Uses a local fake provider, never a paid API.
import { chromium, expect } from '@playwright/test';
import http from 'node:http';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const artifacts = process.env.GRAPHITE_ARTIFACTS_DIR || path.join(import.meta.dirname, 'screenshots');
const previewURL = process.env.GRAPHITE_PREVIEW_URL || 'http://127.0.0.1:9847/';
await mkdir(artifacts, { recursive: true });
let behavior = 'normal';
let requests = 0;
let toolSteps = 0;
const server = http.createServer(async (request, response) => {
	response.setHeader('Access-Control-Allow-Origin', '*');
	response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
	if (request.method === 'OPTIONS') { response.end(); return; }
	const chunks = [];
	for await (const chunk of request) { chunks.push(chunk); }
	const body = JSON.parse(Buffer.concat(chunks).toString());
	requests++;
	if (behavior === 'error') { response.writeHead(503); response.end(); return; }
	response.setHeader('Content-Type', 'text/event-stream');
	const send = text => response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
	if (behavior === 'stop') {
		send('A response that can be stopped.');
		request.on('close', () => response.end());
		return;
	}
	if (body.messages.at(-1).content === 'Reply with OK.') {
		send('OK');
	} else if (behavior === 'agent') {
		toolSteps++;
		const tool = toolSteps === 1 ? { tool: 'read_file', path: 'src/workspace.ts' } : { tool: 'propose_edit', path: 'src/workspace.ts', original: 'files: [],', modified: 'files: ["README.md"],' };
		send('```ide-tool\n' + JSON.stringify(tool) + '\n```');
	} else {
		send('سلام! این یک پاسخ آزمایشی برای بررسی `workspace.ts` است.\n\n```typescript\nexport const greeting = "Hello, Meri Code";\n```\n\nReview the code before applying a change.');
	}
	response.end('data: [DONE]\n\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
const browser = await chromium.launch({ channel: process.env.GRAPHITE_BROWSER || 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const checks = [];
const check = name => { checks.push(name); console.log('PASS ' + name); };
try {
	await page.goto(previewURL, { waitUntil: 'domcontentloaded' });
	await expect(page.locator('.ai-chat-input')).toBeVisible({ timeout: 60_000 });
	await page.evaluate(() => document.fonts.ready);
	await expect(page.locator('.monaco-workbench')).toHaveClass(/\bvs\b/);
	await expect(page.locator('.ai-chat')).toHaveCSS('font-family', /Meri Code Inter/);
	await expect(page.locator('.ai-chat-suggestion-arrow')).toHaveCount(3);
	const navigation = page.getByRole('navigation', { name: 'Project Navigation' });
	await expect(navigation).toBeVisible();
	await expect.poll(() => navigation.evaluate(element => element.getBoundingClientRect().right <= document.querySelector('.titlebar-center').getBoundingClientRect().left)).toBe(true);
	await navigation.getByRole('button', { name: 'Meri Code Home', exact: true }).click();
	const home = page.getByRole('region', { name: 'Meri Code Home', exact: true });
	await expect(home.getByRole('heading', { level: 1 })).toHaveText('workspace');
	await expect(home.getByRole('button', { name: /workspace.ts/ })).toBeVisible();
	await page.keyboard.press('Tab');
	await expect(home.getByRole('button', { name: /Open Project/ })).toBeFocused();
	await page.screenshot({ path: path.join(artifacts, 'graphite-project-home.png') });
	await navigation.getByRole('button', { name: 'Search', exact: true }).click();
	await expect(navigation.getByRole('button', { name: 'Search', exact: true })).toHaveAttribute('aria-pressed', 'true');
	await navigation.getByRole('button', { name: 'Tools', exact: true }).click();
	await expect(page.getByRole('option', { name: /All Views/ })).toBeVisible();
	await expect(page.getByRole('option', { name: /Run and Debug/ })).toBeVisible();
	await page.keyboard.press('Escape');
	await navigation.getByRole('button', { name: 'Files', exact: true }).click();
	await home.getByRole('button', { name: /workspace.ts/ }).click();
	await expect(page.locator('.part.editor .monaco-editor .view-lines:visible')).toContainText('createWorkspace');
	check('project navigation, real Home editor, recent file, keyboard focus, and native tools');
	await page.screenshot({ path: path.join(artifacts, 'graphite-light-welcome.png') });
	check('light default, bundled interface font, and quiet suggestion rows');
	if (process.argv.includes('--capture-only')) {
		console.log('Captured the initial workbench.');
	} else {
		const chat = page.locator('.ai-chat');
		const input = chat.getByRole('textbox', { name: 'Message AI Chat' });
		await expect(page.locator('.part.auxiliarybar .composite-bar .action-item')).toHaveCount(1);
		check('one primary assistant');
		await chat.getByRole('button', { name: 'Connect a model', exact: true }).click();
		await chat.getByRole('textbox', { name: 'API base URL', exact: true }).fill(endpoint);
		await chat.getByRole('textbox', { name: 'Model name', exact: true }).fill('Meri Code Test Model');
		await chat.getByRole('button', { name: 'Test Connection', exact: true }).click();
		await expect(chat.getByRole('status')).toContainText('Model connection is working');
		await chat.getByRole('button', { name: 'Save Connection', exact: true }).click();
		check('configure and test model connection');
		await chat.getByRole('button', { name: 'Explain this file', exact: true }).click();
		await expect(chat.locator('.ai-chat-attachment')).toContainText('workspace.ts');
		await input.fill('کد workspace.ts را توضیح بده');
		await input.press('Enter');
		await expect(chat.getByRole('status')).toContainText('Response complete');
		await expect(chat.locator('.ai-chat-message-assistant')).toContainText('سلام');
		await expect(chat.getByRole('button', { name: 'Copy Code', exact: true })).toBeVisible();
		await expect(chat.getByRole('button', { name: 'Open in Editor', exact: true })).toBeVisible();
		await expect(chat.getByRole('button', { name: 'Compare with Active File or Selection', exact: true })).toBeVisible();
		await expect(chat.locator('.ai-chat-message-assistant')).toHaveCSS('opacity', '1');
		await page.screenshot({ path: path.join(artifacts, 'graphite-conversation.png') });
		check('attach, send, Persian text, and code actions');
		await chat.locator('.ai-chat-session-title').click();
		await page.locator('.quick-input-box input').fill('Persistent session');
		await page.keyboard.press('Enter');
		await input.fill('پیش‌نویس باقی بماند');
		await expect(chat.locator('.ai-chat-session-title')).toContainText('Persistent session');
		await expect(chat.getByRole('status')).toContainText('Draft saved locally');
		await page.reload({ waitUntil: 'domcontentloaded' });
		await expect(input).toBeVisible({ timeout: 60_000 });
		await expect(input).toHaveValue('پیش‌نویس باقی بماند');
		await expect(chat.locator('.ai-chat-session-title')).toContainText('Persistent session');
		check('session, model, and draft survive reload');
		behavior = 'error';
		await input.fill('Keep this failed message');
		await input.press('Enter');
		await expect(chat.locator('.ai-chat-error')).toContainText('503');
		await expect(input).toHaveValue('Keep this failed message');
		behavior = 'normal';
		await chat.getByRole('button', { name: 'Retry Last Request', exact: true }).click();
		await expect(chat.getByRole('status')).toContainText('Response complete');
		check('error preserves prompt and retry succeeds');
		behavior = 'stop';
		await input.fill('Stop this request');
		await input.press('Enter');
		await expect(chat.getByRole('button', { name: 'Stop Response', exact: true })).toBeVisible();
		await chat.getByRole('button', { name: 'Stop Response', exact: true }).click();
		await expect(chat.getByRole('status')).toContainText('Response stopped');
		check('cancel an active streamed response');
		behavior = 'agent';
		await chat.getByRole('button', { name: 'New Chat', exact: true }).click();
		await chat.getByRole('button', { name: 'Chat', exact: true }).click();
		await chat.getByRole('menuitemradio', { name: /Agent/ }).click();
		await chat.locator('.ai-chat-approval').click();
		await chat.getByRole('menuitemradio', { name: /Approve for me/ }).click();
		await input.fill('Add README.md to the workspace files');
		await input.press('Enter');
		await expect(chat.locator('.ai-chat-proposal')).toBeVisible({ timeout: 15_000 });
		await chat.getByRole('button', { name: 'Review Diff', exact: true }).click();
		await expect(page.locator('.monaco-diff-editor')).toBeVisible();
		await page.screenshot({ path: path.join(artifacts, 'graphite-review.png') });
		await chat.getByRole('button', { name: 'Accept', exact: true }).click();
		await expect(chat.locator('.ai-chat-proposal')).toContainText('Applied');
		await expect(page.locator('.part.editor .monaco-editor .view-lines:visible')).toContainText('README.md');
		await page.evaluate(() => globalThis.graphiteCommands.executeCommand('undo'));
		await expect(page.locator('.part.editor .monaco-editor .view-lines:visible')).not.toContainText('README.md');
		check('Agent reads a file, proposes an edit, opens diff, applies, and undoes');
		await page.evaluate(() => { void globalThis.graphiteCommands.executeCommand('workbench.action.selectTheme'); });
		await page.locator('.quick-input-box input').fill('Meri Code Dark');
		await expect(page.getByRole('option', { name: /Meri Code Dark/ })).toBeVisible();
		await page.screenshot({ path: path.join(artifacts, 'graphite-picker.png') });
		await page.getByRole('option', { name: /Meri Code Dark/ }).click();
		await expect(page.locator('.monaco-workbench')).toHaveClass(/vs-dark/);
		await page.screenshot({ path: path.join(artifacts, 'graphite-dark.png') });
		check('neutral dark theme');
		await page.evaluate(() => { void globalThis.graphiteCommands.executeCommand('workbench.action.selectTheme'); });
		await page.locator('.quick-input-box input').fill('Meri Code Light');
		await page.getByRole('option', { name: /Meri Code Light/ }).click();
		await expect(page.locator('.monaco-workbench')).toHaveClass(/\bvs\b/);
		await page.screenshot({ path: path.join(artifacts, 'graphite-light.png') });
		check('light theme');
		await page.evaluate(() => { void globalThis.graphiteCommands.executeCommand('workbench.action.selectTheme'); });
		await expect(page.locator('.quick-input-list [role="option"]')).toHaveCount(2);
		await expect(page.locator('.quick-input-list')).toContainText('Meri Code Dark');
		await expect(page.locator('.quick-input-list')).toContainText('Meri Code Light');
		await page.keyboard.press('Escape');
		await input.focus();
		await page.keyboard.press('Tab');
		await expect(chat.getByRole('button', { name: 'Add context or action', exact: true })).toBeFocused();
		check('curated two-theme picker and keyboard navigation');
		await page.evaluate(() => { void globalThis.graphiteCommands.executeCommand('workbench.action.selectTheme'); });
		await page.locator('.quick-input-box input').fill('Meri Code Light');
		await page.getByRole('option', { name: /Meri Code Light/ }).click();
		await chat.getByRole('button', { name: 'New Chat', exact: true }).click();
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await page.setViewportSize({ width: 1024, height: 768 });
		await expect(input).toBeVisible();
		await expect(page.locator('.part.sidebar')).toBeHidden();
		await expect(chat.getByRole('button', { name: 'Help me write tests', exact: true })).toBeInViewport();
		await expect(chat.locator('.ai-chat-composer')).toHaveCSS('transition-duration', '0s');
		await page.screenshot({ path: path.join(artifacts, 'graphite-narrow.png') });
		await page.setViewportSize({ width: 1440, height: 960 });
		await expect(page.locator('.part.sidebar')).toBeVisible();
		check('narrow viewport and reduced motion');
		await page.evaluate(() => globalThis.graphiteCommands.executeCommand('workbench.action.graphite.toggleDensity'));
		await expect(page.locator('.monaco-workbench')).toHaveClass(/modern-ui-compact/);
		await expect(input).toBeInViewport();
		await page.screenshot({ path: path.join(artifacts, 'graphite-compact.png') });
		await page.evaluate(() => globalThis.graphiteCommands.executeCommand('workbench.action.graphite.toggleDensity'));
		check('compact density retains the composer and native layout');
		const narrowContext = await browser.newContext({ viewport: { width: 1000, height: 700 } });
		try {
			const narrowPage = await narrowContext.newPage();
			narrowPage.on('pageerror', error => errors.push(error.message));
			await narrowPage.goto(previewURL, { waitUntil: 'domcontentloaded' });
			await expect(narrowPage.locator('.ai-chat-input')).toBeVisible({ timeout: 60_000 });
			await narrowPage.evaluate(() => document.fonts.ready);
			await expect(narrowPage.locator('.part.sidebar')).toBeHidden();
			await expect(narrowPage.getByRole('button', { name: 'Help me write tests', exact: true })).toBeInViewport({ ratio: 1 });
			await expect.poll(() => narrowPage.locator('.ai-chat-transcript').evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
			await narrowPage.screenshot({ path: path.join(artifacts, 'graphite-narrow-start.png') });
			check('first launch in a narrow window keeps all welcome actions visible');
			await narrowPage.getByRole('button', { name: 'Meri Code Home', exact: true }).click();
			const narrowHome = narrowPage.locator('.graphite-home');
			await expect(narrowHome).toBeVisible();
			await expect.poll(() => narrowHome.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
			await narrowPage.setViewportSize({ width: 720, height: 700 });
			await expect.poll(() => narrowHome.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
			await expect.poll(() => narrowPage.locator('.graphite-navigation').evaluate(element => element.getBoundingClientRect().right <= document.querySelector('.titlebar-center').getBoundingClientRect().left)).toBe(true);
			await narrowPage.screenshot({ path: path.join(artifacts, 'graphite-home-narrow.png') });
			check('Home reflows at narrow editor widths without horizontal scrolling');
		} finally {
			await narrowContext.close();
		}
		const homeContext = await browser.newContext({ viewport: { width: 1440, height: 960 } });
		try {
			const homePage = await homeContext.newPage();
			homePage.on('pageerror', error => errors.push(error.message));
			await homePage.goto(previewURL + '?home', { waitUntil: 'domcontentloaded' });
			await expect(homePage.locator('.graphite-home')).toBeVisible({ timeout: 60_000 });
			await expect(homePage.getByText('Files you open in this project will appear here.', { exact: true })).toBeVisible();
			await homePage.reload({ waitUntil: 'domcontentloaded' });
			await expect(homePage.locator('.graphite-home')).toBeVisible({ timeout: 60_000 });
			await expect(homePage.locator('.tabs-container .tab')).toHaveCount(1);
			await homePage.evaluate(() => globalThis.graphiteCommands.executeCommand('workbench.action.splitEditorRight'));
			await expect(homePage.locator('.graphite-home:visible')).toHaveCount(2);
			await homePage.screenshot({ path: path.join(artifacts, 'graphite-home-split.png') });
			check('empty startup opens Home, reload restores one Home tab, and native editor splitting works');
		} finally {
			await homeContext.close();
		}
		await writeFile(path.join(artifacts, 'results.json'), JSON.stringify({ checks, requests, toolSteps, errors }, null, 2));
		if (errors.length) { throw new Error('Uncaught browser errors: ' + errors.join('\n')); }
	}
} finally {
	await page.screenshot({ path: path.join(artifacts, 'last-state.png') }).catch(() => {});
	await context.close();
	await browser.close();
	server.closeAllConnections();
	server.close();
}
