/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { createAIApplicationBridge } from '../../build/graphite/aiApplicationBridge.mjs';

let origin;
let handle;
const calls = [];
const server = http.createServer((request, response) => { void handle(request, response); });
const send = (operation, input, requestOrigin = origin) => fetch(`${origin}/ai-chat/apps/opencode/${operation}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: requestOrigin }, body: JSON.stringify(input) });
before(async () => {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	origin = `http://127.0.0.1:${server.address().port}`;
	handle = createAIApplicationBridge(origin, {
		models: async directory => { calls.push({ operation: 'models', directory }); return [{ id: 'coder', providerID: 'custom', name: 'Coder', variants: ['high'] }]; },
		generate: async input => { calls.push({ operation: 'generate', input }); return 'سلام'; },
		generateDetailed: async input => { calls.push({ operation: 'generateDetailed', input }); return { text: 'سلام', tokens: { input: 3, output: 2, reasoning: 1, total: 6 }, cost: 0.001 }; },
	}, '/host/project');
});
after(() => { server.closeAllConnections(); server.close(); });

test('uses the host project for virtual workspaces and honors an explicit project', async () => {
	calls.length = 0;
	const models = await send('models', {});
	await models.json();
	const prompt = { prompt: 'Hello', model: { id: 'coder', providerID: 'custom', variant: 'high' } };
	const generation = await send('generate', prompt);
	assert.deepEqual(await generation.json(), { data: 'سلام' });
	const explicit = await send('models', { directory: '/chosen/project' });
	await explicit.json();
	assert.deepEqual(calls, [
		{ operation: 'models', directory: '/host/project' },
		{ operation: 'generate', input: { ...prompt, directory: '/host/project' } },
		{ operation: 'models', directory: '/chosen/project' },
	]);
	const detailed = await send('generate', { ...prompt, detailed: true });
	assert.deepEqual(await detailed.json(), { data: { text: 'سلام', tokens: { input: 3, output: 2, reasoning: 1, total: 6 }, cost: 0.001 } });
});

test('blocks other origins and unsupported operations before accessing OpenCode', async () => {
	calls.length = 0;
	const foreign = await send('models', {}, 'https://untrusted.example');
	const missing = await send('models', {}, '');
	const unsupported = await send('shell', {});
	const malformed = await send('models', { directory: {} });
	assert.deepEqual([foreign.status, missing.status, unsupported.status, malformed.status, calls.length], [403, 403, 404, 400, 0]);
	await Promise.all([foreign, missing, unsupported, malformed].map(response => response.body?.cancel()));
});
