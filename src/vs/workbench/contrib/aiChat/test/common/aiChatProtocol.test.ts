/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../../base/common/errors.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { getChatCompletionsUrl, requestAIChat } from '../../common/aiChatProtocol.js';

suite('AI Chat protocol', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('normalizes compatible API URLs and rejects credentials and insecure remote URLs', () => {
		assert.deepStrictEqual([
			getChatCompletionsUrl('https://example.com/v1/'),
			getChatCompletionsUrl('https://example.com/v1/chat/completions'),
			getChatCompletionsUrl('http://localhost:11434/v1'),
			getChatCompletionsUrl('http://[::1]:11434/v1'),
		], [
			'https://example.com/v1/chat/completions',
			'https://example.com/v1/chat/completions',
			'http://localhost:11434/v1/chat/completions',
			'http://[::1]:11434/v1/chat/completions',
		]);
		for (const url of ['not a URL', 'http://example.com/v1', 'https://user:key@example.com/v1', 'https://example.com/v1?key=secret', 'https://example.com/v1#fragment']) {
			assert.throws(() => getChatCompletionsUrl(url));
		}
	});

	test('streams UTF-8 split across arbitrary byte boundaries and stops at DONE', async () => {
		const bytes = new TextEncoder().encode(': keep-alive\r\ndata: {"choices":[{"delta":{"content":"سلام 🌍"}}]}\r\n\r\ndata: [DONE]\n\ndata: {"choices":[{"delta":{"content":"ignored"}}]}\n\n');
		let cancelled = false;
		const fetcher: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of bytes) {
					controller.enqueue(Uint8Array.of(byte));
				}
			},
			cancel() { cancelled = true; },
		}), { headers: { 'Content-Type': 'text/event-stream' } });
		const chunks: string[] = [];
		await requestAIChat('https://example.com/v1', 'test-model', undefined, [{ role: 'user', content: 'Hello' }], text => chunks.push(text), CancellationToken.None, fetcher);
		assert.deepStrictEqual({ content: chunks.join(''), cancelled }, { content: 'سلام 🌍', cancelled: true });
	});

	test('sends the selected model, conversation, and authorization without forwarding browser credentials', async () => {
		let request: { url: string; model: string; messages: readonly { role: string; content: string }[]; authorization: string | null; credentials: RequestCredentials | undefined; redirect: RequestRedirect | undefined } | undefined;
		const fetcher: typeof fetch = async (url, init) => {
			const body = JSON.parse(String(init?.body)) as { model: string; messages: readonly { role: string; content: string }[] };
			request = { url: String(url), ...body, authorization: new Headers(init?.headers).get('Authorization'), credentials: init?.credentials, redirect: init?.redirect };
			return new Response('{"choices":[{"message":{"content":"Answer"}}]}', { headers: { 'Content-Type': 'application/json' } });
		};
		let content = '';
		const conversation = [{ role: 'user', content: 'Explain this code' }] as const;
		await requestAIChat('https://example.com/v1', 'my-model', 'test-key', conversation, text => content += text, CancellationToken.None, fetcher);
		assert.deepStrictEqual({
			url: request?.url,
			model: request?.model,
			conversation: request?.messages.slice(1),
			authorization: request?.authorization,
			credentials: request?.credentials,
			redirect: request?.redirect,
			content,
		}, {
			url: 'https://example.com/v1/chat/completions', model: 'my-model', conversation,
			authorization: 'Bearer test-key', credentials: 'omit', redirect: 'error', content: 'Answer',
		});
	});

	test('supports local models without sending an Authorization header', async () => {
		let authorization: string | null = null;
		const fetcher: typeof fetch = async (_url, init) => {
			authorization = new Headers(init?.headers).get('Authorization');
			return new Response('data: {"choices":[{"delta":{"content":"Local answer"}}]}\n\ndata: [DONE]\n\n');
		};
		await requestAIChat('http://localhost:11434/v1', 'local-model', undefined, [], () => { }, CancellationToken.None, fetcher);
		assert.strictEqual(authorization, null);
	});

	test('reports HTTP and streamed provider errors instead of accepting them as answers', async () => {
		const unauthorized: typeof fetch = async () => new Response('secret provider details', { status: 401 });
		await assert.rejects(requestAIChat('https://example.com/v1', 'model', undefined, [], () => assert.fail('Unexpected text'), CancellationToken.None, unauthorized), /API key/);
		const failedStream: typeof fetch = async () => new Response('data: {"error":{"message":"Model not found"}}\n\n');
		await assert.rejects(requestAIChat('https://example.com/v1', 'model', undefined, [], () => assert.fail('Unexpected text'), CancellationToken.None, failedStream), /Model not found/);
	});

	test('keeps cancellation active while reading the response body', async () => {
		const source = store.add(new CancellationTokenSource());
		let signal: AbortSignal | undefined;
		const fetcher: typeof fetch = async (_url, init) => {
			signal = init?.signal ?? undefined;
			return new Response(new ReadableStream<Uint8Array>({
				start(controller) {
					signal?.addEventListener('abort', () => controller.error(signal?.reason), { once: true });
					controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"First"}}]}\n\n'));
				},
			}));
		};
		await assert.rejects(requestAIChat('https://example.com/v1', 'model', undefined, [], () => source.cancel(), source.token, fetcher), isCancellationError);
		assert.strictEqual(signal?.aborted, true);
	});

	test('does not start a cancelled request or accept a response with no text', async () => {
		const unexpectedFetch: typeof fetch = async () => { throw new Error('Fetch must not run'); };
		await assert.rejects(requestAIChat('https://example.com/v1', 'model', undefined, [], () => { }, CancellationToken.Cancelled, unexpectedFetch), isCancellationError);
		const empty: typeof fetch = async () => new Response('data: [DONE]\n\n');
		await assert.rejects(requestAIChat('https://example.com/v1', 'model', undefined, [], () => assert.fail('Unexpected text'), CancellationToken.None, empty), /no text/);
	});

	test('keeps Plan and Agent behavior distinct in the provider request', async () => {
		const prompts: string[] = [];
		const fetcher: typeof fetch = async (_url, init) => {
			prompts.push((JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0].content);
			return new Response('{"choices":[{"message":{"content":"OK"}}]}', { headers: { 'Content-Type': 'application/json' } });
		};
		await requestAIChat('https://example.com/v1', 'model', undefined, [], () => { }, CancellationToken.None, fetcher, 'plan');
		await requestAIChat('https://example.com/v1', 'model', undefined, [], () => { }, CancellationToken.None, fetcher, 'agent');
		assert.deepStrictEqual([prompts[0].includes('Plan mode'), prompts[0].includes('ide-tool'), prompts[1].includes('propose_edit'), prompts[1].includes('NOT an applied change')], [true, false, true, true]);
	});
});
