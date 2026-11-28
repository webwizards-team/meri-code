/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { createModelProxy } from './modelProxy.mjs';

let origin;
let handle;
let upstream;
const server = http.createServer((request, response) => { void handle(request, response); });
const payload = { url: 'https://provider.example/v1/chat/completions', headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' }, body: '{"model":"test-model","messages":[{"role":"user","content":"Hello"}]}' };
const send = (body = payload, headers = {}) => fetch(origin + '/ai-chat/proxy', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

before(async () => {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = `http://127.0.0.1:${server.address().port}`;
	handle = createModelProxy(origin, (...args) => upstream(...args));
});
after(() => { server.closeAllConnections(); server.close(); });

test('forwards a model request without browser CORS, cookies, or redirects', async () => {
	let captured;
	upstream = async (url, init) => {
		captured = { url: String(url), headers: init.headers, body: init.body, credentials: init.credentials, redirect: init.redirect };
		return new Response('data: {"choices":[{"delta":{"content":"سلام"}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
	};
	const response = await send();
	assert.deepEqual({ status: response.status, type: response.headers.get('content-type'), cors: response.headers.get('access-control-allow-origin'), body: await response.text(), captured }, {
		status: 200, type: 'text/event-stream', cors: null,
		body: 'data: {"choices":[{"delta":{"content":"سلام"}}]}\n\ndata: [DONE]\n\n',
		captured: { url: payload.url, headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' }, body: payload.body, credentials: 'omit', redirect: 'error' },
	});
});

test('preserves provider HTTP failures and JSON bodies', async () => {
	upstream = async () => new Response('{"error":{"message":"Invalid model"}}', { status: 429, headers: { 'Content-Type': 'application/json' } });
	const response = await send();
	assert.deepEqual({ status: response.status, body: await response.json() }, { status: 429, body: { error: { message: 'Invalid model' } } });
});

test('discovers local model catalogs using GET and rejects remote catalog requests', async () => {
	let captured;
	upstream = async (url, init) => { captured = { url: String(url), method: init.method, body: init.body }; return new Response('{"data":[{"id":"local-coder"}]}', { headers: { 'Content-Type': 'application/json' } }); };
	const response = await send({ url: 'http://localhost:1234/v1/models', method: 'GET', headers: { accept: 'application/json' } });
	assert.deepEqual({ status: response.status, body: await response.json(), captured }, { status: 200, body: { data: [{ id: 'local-coder' }] }, captured: { url: 'http://localhost:1234/v1/models', method: 'GET', body: undefined } });
	const remote = await send({ url: 'https://remote.example/v1/models', method: 'GET', headers: {} });
	assert.equal(remote.status, 400);
	await remote.body?.cancel();
});

test('rejects other origins, missing origins, injected headers, URL credentials, and non-model paths', async () => {
	upstream = async () => assert.fail('Invalid request reached upstream');
	const results = [];
	for (const [body, headers] of [
		[payload, { Origin: 'https://untrusted.example' }], [payload, { Origin: '' }],
		[{ ...payload, headers: { cookie: 'private' } }, {}],
		[{ ...payload, url: 'https://user:secret@provider.example/v1/chat/completions' }, {}],
		[{ ...payload, url: 'https://provider.example/v1/chat/completions?key=secret' }, {}],
		[{ ...payload, url: 'http://remote.example/v1/chat/completions' }, {}],
		[{ ...payload, url: 'http://localhost:1234/admin' }, {}],
	]) {
		const response = await send(body, headers);
		results.push(response.status);
		await response.body?.cancel();
	}
	assert.deepEqual(results, [403, 403, 400, 400, 400, 400, 400]);
});

test('hides network errors that could echo credentials', async () => {
	upstream = async () => { throw new Error('Network error with Bearer test-key'); };
	const response = await send();
	assert.deepEqual({ status: response.status, leaked: (await response.text()).includes('test-key') }, { status: 502, leaked: false });
});

test('cancelling the client stream cancels the upstream body', { timeout: 5000 }, async () => {
	const cancelled = Promise.withResolvers();
	upstream = async () => new Response(new ReadableStream({
		start(controller) { controller.enqueue(new TextEncoder().encode('data: first\n\n')); },
		cancel() { cancelled.resolve(); },
	}), { headers: { 'Content-Type': 'text/event-stream' } });
	const response = await send();
	const reader = response.body.getReader();
	await reader.read();
	await reader.cancel();
	await cancelled.promise;
});
