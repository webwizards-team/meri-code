/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Exercises the real connection UI against native-format fake providers with no CORS support.
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { chromium, expect } from '@playwright/test';

let active;
let requests = 0;
const provider = http.createServer(async (request, response) => {
	if (request.method === 'OPTIONS') { response.writeHead(405); response.end(); return; }
	try {
		const chunks = [];
		for await (const chunk of request) { chunks.push(chunk); }
		const body = JSON.parse(Buffer.concat(chunks).toString());
		const { format, stream, model } = active;
		const url = new URL(request.url, 'http://localhost');
		const authHeader = format === 'anthropic' ? 'x-api-key' : format === 'gemini' ? 'x-goog-api-key' : format === 'azure' ? 'api-key' : 'authorization';
		assert.equal(request.headers[authHeader], authHeader === 'authorization' ? 'Bearer fake-provider-key' : 'fake-provider-key');
		assert.equal(request.headers.cookie, undefined);
		if (format === 'gemini') {
			assert.equal(url.pathname, `/v1beta/models/${model}:${stream ? 'streamGenerateContent' : 'generateContent'}`);
			assert.equal(url.searchParams.get('alt'), stream ? 'sse' : null);
			assert.equal(body.contents.at(-1).role, 'user');
			assert.ok(body.systemInstruction.parts[0].text.includes('coding assistant'));
		} else {
			assert.equal(body.model, model);
			assert.equal(body.stream, stream);
			const expectedPath = format === 'responses' ? '/v1/responses' : format === 'anthropic' ? '/v1/messages' : format === 'ollama' ? '/api/chat' : format === 'azure' ? `/openai/deployments/${model}/chat/completions` : '/v1/chat/completions';
			assert.equal(url.pathname, expectedPath);
			if (format === 'responses') { assert.equal(body.store, false); assert.equal(body.input.at(-1).role, 'user'); }
			if (format === 'anthropic') { assert.ok(body.max_tokens > 0); assert.equal(request.headers['anthropic-version'], '2023-06-01'); }
			if (format === 'azure') { assert.equal(url.searchParams.get('api-version'), '2024-10-21'); }
		}
		requests++;
		const text = `پاسخ ${format} ${stream ? 'stream' : 'json'}`;
		const result = format === 'responses' ? { output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }
			: format === 'anthropic' ? { content: [{ type: 'text', text }] }
				: format === 'gemini' ? { candidates: [{ content: { parts: [{ text }] } }] }
					: format === 'ollama' ? { message: { role: 'assistant', content: text }, done: true }
						: { choices: [{ message: { content: text } }] };
		if (!stream) { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result)); return; }
		if (format === 'ollama') { response.writeHead(200, { 'Content-Type': 'application/x-ndjson' }); response.end(JSON.stringify(result) + '\n'); return; }
		const events = format === 'responses' ? [{ type: 'response.output_text.delta', delta: text }, { type: 'response.completed', response: result }]
			: format === 'anthropic' ? [{ type: 'content_block_delta', delta: { type: 'text_delta', text } }, { type: 'message_stop' }]
				: format === 'gemini' ? [result] : [{ choices: [{ delta: { content: text } }] }];
		response.writeHead(200, { 'Content-Type': 'text/event-stream' });
		for (const event of events) { response.write(`data: ${JSON.stringify(event)}\n\n`); }
		response.end('data: [DONE]\n\n');
	} catch (error) {
		response.writeHead(400, { 'Content-Type': 'application/json' });
		response.end(JSON.stringify({ error: { message: String(error) } }));
	}
});
provider.listen(0, '127.0.0.1');
await once(provider, 'listening');
const base = `http://127.0.0.1:${provider.address().port}`;
const browser = await chromium.launch({ channel: process.env.GRAPHITE_BROWSER || 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
try {
	await page.goto(process.env.GRAPHITE_PREVIEW_URL || 'http://127.0.0.1:9847/', { waitUntil: 'domcontentloaded' });
	const chat = page.locator('.ai-chat');
	await expect(chat.getByRole('textbox', { name: 'Message AI Chat', exact: true })).toBeVisible({ timeout: 60_000 });
	for (const format of ['openai', 'responses', 'anthropic', 'gemini', 'ollama', 'azure']) {
		for (const stream of [true, false]) {
			active = { format, stream, model: `test-${format}` };
			await chat.getByRole('button', { name: 'Model Settings', exact: true }).click();
			await chat.getByRole('combobox', { name: 'API format', exact: true }).selectOption(format);
			await chat.getByRole('textbox', { name: 'API base URL', exact: true }).fill(base + (format === 'ollama' ? '' : format === 'gemini' ? '/v1beta' : format === 'azure' ? '' : '/v1'));
			await chat.getByRole('textbox', { name: 'Model name', exact: true }).fill(active.model);
			await chat.getByRole('textbox', { name: 'API key (optional for local models)', exact: true }).fill(stream ? 'fake-provider-key' : '');
			const advanced = chat.locator('.ai-chat-connection-advanced');
			if (!await advanced.evaluate(element => element.open)) { await advanced.locator('summary').click(); }
			await chat.getByRole('combobox', { name: 'Response mode', exact: true }).selectOption(String(stream));
			await chat.getByRole('textbox', { name: 'API version (Azure or Anthropic)', exact: true }).fill(format === 'azure' ? '2024-10-21' : '');
			await chat.getByRole('button', { name: 'Test Connection', exact: true }).click();
			await expect(chat.getByRole('status')).toContainText('Model connection is working');
			await chat.getByRole('button', { name: 'Save Connection', exact: true }).click();
			await chat.getByRole('button', { name: 'New Chat', exact: true }).click();
			await chat.getByRole('textbox', { name: 'Message AI Chat', exact: true }).fill('سلام');
			await chat.getByRole('button', { name: 'Send', exact: true }).click();
			await expect(chat.getByRole('status')).toContainText('Response complete');
			await expect(chat.locator('.ai-chat-message-assistant')).toContainText(`پاسخ ${format} ${stream ? 'stream' : 'json'}`);
			console.log(`PASS ${format} ${stream ? 'stream' : 'JSON'}: configure, authenticate, proxy, test, and send`);
		}
	}
	await chat.getByRole('button', { name: 'Model Settings', exact: true }).click();
	await chat.getByRole('button', { name: 'Choose Provider…', exact: true }).click();
	await page.getByRole('option', { name: /HMS/ }).click();
	await expect(chat.getByRole('textbox', { name: 'API base URL', exact: true })).toHaveValue('https://100milionseek.top/v1');
	await expect(chat.getByRole('textbox', { name: 'Model name', exact: true })).toHaveValue('deepseek-v4.1-flash-free');
	assert.deepEqual({ requests, errors }, { requests: 24, errors: [] });
	console.log('PASS HMS preset and all provider requests; no uncaught page errors');
} finally {
	await browser.close();
	provider.closeAllConnections();
	provider.close();
}
