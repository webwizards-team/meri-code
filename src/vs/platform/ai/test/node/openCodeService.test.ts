/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { OpenCodeService } from '../../node/openCodeService.js';

suite('OpenCode application connection', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const endpoint = async () => ({ url: 'http://127.0.0.1:4096', headers: { authorization: 'Basic service-secret' } });
	const json = (data: object) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

	test('discovers project models and variants without returning credentials or provider settings', async () => {
		let request: { directory: string | null; authorization: string | null } | undefined;
		const service = new OpenCodeService(endpoint, async (url, init) => {
			request = { directory: new URL(String(url)).searchParams.get('location[directory]'), authorization: new Headers(init?.headers).get('authorization') };
			return json({ data: [
				{ id: 'coding-model', providerID: 'custom', name: 'Coding Model', enabled: true, variants: [{ id: 'low' }, { id: 'max' }, { id: 'deep' }], settings: { apiKey: 'provider-secret' }, headers: { authorization: 'provider-secret' } },
				{ id: 'disabled', providerID: 'custom', name: 'Hidden', enabled: false, variants: [] },
			] });
		});
		const models = await service.models('C:\\Project with spaces', CancellationToken.None);
		assert.deepStrictEqual({ models, request }, {
			models: [{ id: 'coding-model', providerID: 'custom', name: 'Coding Model', variants: ['low', 'max', 'deep'] }],
			request: { directory: 'C:\\Project with spaces', authorization: 'Basic service-secret' },
		});
	});

	test('generates with the chosen project, provider, and variant, then removes only its temporary session', async () => {
		const calls: { path: string; method?: string; body?: object }[] = [];
		const service = new OpenCodeService(endpoint, async (url, init) => {
			const pathname = new URL(String(url)).pathname;
			calls.push({ path: pathname, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
			return json(pathname === '/api/session' ? { data: { id: (calls.at(-1)!.body as { id: string }).id } } : pathname.endsWith('/generate') ? { data: { text: 'سلام' } } : { data: true });
		});
		const text = await service.generate({ directory: '/project', model: { id: 'coder', providerID: 'custom', variant: 'max' }, prompt: 'Review the code' }, CancellationToken.None);
		const id = (calls[0].body as { id: string }).id;
		assert.deepStrictEqual({ text, calls }, { text: 'سلام', calls: [
			{ path: '/api/session', method: 'POST', body: { id, title: 'Meri Code', model: { id: 'coder', providerID: 'custom', variant: 'max' }, location: { directory: '/project' }, permissions: [{ action: '*', resource: '*', effect: 'deny' }] } },
			{ path: `/api/session/${id}/generate`, method: 'POST', body: { prompt: 'Review the code' } },
			{ path: `/api/session/${id}`, method: 'DELETE', body: undefined },
		] });
	});

	test('cancels the generation body and cleans up using an independent cancellation token', async () => {
		const source = store.add(new CancellationTokenSource());
		let cleaned = false;
		let cancelled = false;
		const service = new OpenCodeService(endpoint, async (url, init) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname === '/api/session') { return json({ data: { id: (JSON.parse(String(init?.body)) as { id: string }).id } }); }
			if (init?.method === 'DELETE') { cleaned = !init.signal?.aborted; return json({ data: true }); }
			return new Response(new ReadableStream({ start(controller) {
				init?.signal?.addEventListener('abort', () => { cancelled = true; controller.error(init.signal?.reason); }, { once: true });
				source.cancel();
			} }));
		});
		await assert.rejects(service.generate({ model: { id: 'coder', providerID: 'custom' }, prompt: 'Hello' }, source.token), isCancellationError);
		assert.deepStrictEqual({ cancelled, cleaned }, { cancelled: true, cleaned: true });
	});

	test('does not start cancelled requests or fetch when OpenCode is not running', async () => {
		let probes = 0;
		const service = new OpenCodeService(async () => { probes++; return undefined; }, async () => { throw new Error('Unexpected request'); });
		await assert.rejects(service.models(undefined, CancellationToken.Cancelled), isCancellationError);
		await assert.rejects(service.models(undefined, CancellationToken.None), /Open OpenCode V2/);
		assert.strictEqual(probes, 1);
	});

	test('does not expose raw provider error bodies', async () => {
		const service = new OpenCodeService(endpoint, async () => new Response('provider-secret', { status: 401 }));
		await assert.rejects(service.models(undefined, CancellationToken.None), error => error instanceof Error && error.message.includes('HTTP 401') && !error.message.includes('provider-secret'));
	});

	test('returns token usage and cost from generateDetailed', async () => {
		const service = new OpenCodeService(endpoint, async url => {
			const pathname = new URL(String(url)).pathname;
			if (pathname === '/api/session') { return json({ data: { id: 'ses_unused' } }); }
			return json({ data: { text: 'Answer', tokens: { input: 12, output: 8, reasoning: 5 }, cost: 0.01 } });
		});
		// Ensure generateDetailed rejects mismatched session IDs when endpoint echoes wrong id, or passes when matched:
		let createdId = '';
		const exact = new OpenCodeService(endpoint, async (url, init) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname === '/api/session') { createdId = (JSON.parse(String(init?.body)) as { id: string }).id; return json({ data: { id: createdId } }); }
			if (pathname.endsWith('/generate')) { return json({ data: { text: 'Answer', tokens: { input: 12, output: 8, reasoning: 5 }, cost: 0.01 } }); }
			return json({ data: true });
		});
		await assert.rejects(service.generateDetailed({ model: { id: 'coder', providerID: 'custom' }, prompt: 'Hi' }, CancellationToken.None));
		const detailed = await exact.generateDetailed({ model: { id: 'coder', providerID: 'custom' }, prompt: 'Hi' }, CancellationToken.None);
		assert.deepStrictEqual(detailed, { text: 'Answer', tokens: { input: 12, output: 8, reasoning: 5, total: 25, cost: 0.01 }, cost: 0.01 });
	});

	test('maps contextLimit on models and cache tokens in generateDetailed', async () => {
		const service = new OpenCodeService(endpoint, async (url, init) => {
			const pathname = new URL(String(url)).pathname;
			if (pathname === '/api/model') {
				return json({ data: [{ id: 'coder', providerID: 'custom', name: 'Coder', enabled: true, limit: { context: 1050000 } }] });
			}
			if (pathname === '/api/session') {
				return json({ data: { id: (JSON.parse(String(init?.body)) as { id: string }).id } });
			}
			if (pathname.endsWith('/generate')) {
				return json({ data: { text: 'Answer', tokens: { input: 12, output: 8, reasoning: 5, cache: { read: 10, write: 2 } }, cost: 0.01 } });
			}
			return json({ data: true });
		});

		const models = await service.models(undefined, CancellationToken.None);
		assert.strictEqual(models[0].contextLimit, 1050000);
		const detailed = await service.generateDetailed({ model: { id: 'coder', providerID: 'custom' }, prompt: 'Hi' }, CancellationToken.None);
		assert.deepStrictEqual(detailed.tokens, { input: 12, output: 8, reasoning: 5, cacheRead: 10, cacheWrite: 2, total: 37, cost: 0.01 });
	});
});
