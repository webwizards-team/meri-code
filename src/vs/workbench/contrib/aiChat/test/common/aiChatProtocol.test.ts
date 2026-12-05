/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../../base/common/errors.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { createThinkTagParser, formatAIChatSubagentInstructions, getAIChatApiFormat, getAIChatUrl, getChatCompletionsUrl, IAIChatImagePart, IAIChatUsage, requestAIChat } from '../../common/aiChatProtocol.js';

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
		assert.deepStrictEqual([
			prompts[0].includes('Plan mode'),
			prompts[0].includes('ide-tool'),
			prompts[1].includes('propose_edit'),
			prompts[1].includes('NOT an applied change'),
			prompts[1].includes('write_file') && prompts[1].includes('save it manually'),
		], [true, false, true, true, true]);
	});

	test('resolves native and gateway endpoints without appending the chat path twice', () => {
		assert.deepStrictEqual([
			getAIChatUrl('https://100milionseek.top/v1/'),
			getAIChatUrl('https://example.com'),
			getAIChatUrl('https://example.com/v1/responses'),
			getAIChatUrl('https://api.anthropic.com'),
			getAIChatUrl('http://localhost:11434'),
			getAIChatUrl('http://localhost:11434/api', { apiFormat: 'ollama' }),
			getAIChatUrl('https://example.com/v1beta', { apiFormat: 'gemini' }, 'models/gemini-model'),
			getAIChatUrl('https://example.com/v1beta/models/test:streamGenerateContent?alt=sse', { stream: false }),
			getAIChatUrl('https://resource.openai.azure.com', { apiVersion: '2024-10-21' }, 'deployment'),
			getAIChatUrl('https://resource.openai.azure.com/openai/deployments/deployment/chat/completions?api-version=2024-10-21'),
			getAIChatApiFormat('https://resource.openai.azure.com/openai/v1'),
		], [
			'https://100milionseek.top/v1/chat/completions', 'https://example.com/v1/chat/completions', 'https://example.com/v1/responses', 'https://api.anthropic.com/v1/messages',
			'http://localhost:11434/api/chat', 'http://localhost:11434/api/chat', 'https://example.com/v1beta/models/gemini-model:streamGenerateContent?alt=sse',
			'https://example.com/v1beta/models/test:generateContent', 'https://resource.openai.azure.com/openai/deployments/deployment/chat/completions?api-version=2024-10-21',
			'https://resource.openai.azure.com/openai/deployments/deployment/chat/completions?api-version=2024-10-21', 'openai',
		]);
		assert.throws(() => getAIChatUrl('https://resource.openai.azure.com', {}, 'deployment'), /API version/);
		assert.throws(() => getAIChatUrl('https://example.com/v1?api_key=secret'));
	});

	for (const [apiFormat, payload] of [
		['openai', { choices: [{ message: { content: [{ type: 'text', text: 'سلام' }] } }] }],
		['responses', { output: [{ type: 'reasoning', content: [] }, { type: 'message', content: [{ type: 'output_text', text: 'سلام' }] }] }],
		['anthropic', { content: [{ type: 'thinking', text: 'private' }, { type: 'text', text: 'سلام' }] }],
		['gemini', { candidates: [{ content: { parts: [{ thought: true, text: 'private' }, { text: 'سلام' }] } }] }],
		['ollama', { message: { content: 'سلام', thinking: 'private' }, done: true }],
	] as const) {
		test(`reads ${apiFormat} JSON responses and sends the matching request shape`, async () => {
			let requestBody: Record<string, object | string | number | boolean> = {};
			let headers = new Headers();
			const fetcher: typeof fetch = async (_url, init) => {
				requestBody = JSON.parse(String(init?.body));
				headers = new Headers(init?.headers);
				return new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } });
			};
			let text = '';
			await requestAIChat('https://example.com/v1', 'test-model', 'test-key', [{ role: 'assistant', content: 'Earlier answer' }, { role: 'user', content: 'Hello' }], chunk => text += chunk, CancellationToken.None, fetcher, 'chat', { apiFormat, stream: false });
			const header = apiFormat === 'anthropic' ? 'x-api-key' : apiFormat === 'gemini' ? 'x-goog-api-key' : 'Authorization';
			assert.deepStrictEqual({ text, auth: headers.get(header), stream: requestBody.stream, model: requestBody.model, shape: apiFormat === 'gemini' ? requestBody.contents !== undefined && requestBody.systemInstruction !== undefined : apiFormat === 'responses' ? requestBody.input !== undefined && requestBody.store === false : requestBody.messages !== undefined, maxTokens: requestBody.max_tokens }, {
				text: 'سلام', auth: header === 'Authorization' ? 'Bearer test-key' : 'test-key', stream: apiFormat === 'gemini' ? undefined : false, model: apiFormat === 'gemini' ? undefined : 'test-model', shape: true, maxTokens: apiFormat === 'anthropic' ? 4096 : undefined,
			});
		});
	}

	for (const [apiFormat, events] of [
		['responses', [{ type: 'response.output_text.delta', delta: 'سلام' }, { type: 'response.completed', response: { output_text: 'سلام' } }]],
		['anthropic', [{ type: 'content_block_start', content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'سلام' } }, { type: 'message_stop' }]],
		['gemini', [{ candidates: [{ content: { parts: [{ text: 'سلام' }] } }] }]],
	] as const) {
		test(`reads ${apiFormat} SSE without duplicating completed text`, async () => {
			const fetcher: typeof fetch = async () => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
			let content = '';
			await requestAIChat('https://example.com/v1', 'model', undefined, [], text => content += text, CancellationToken.None, fetcher, 'chat', { apiFormat });
			assert.strictEqual(content, 'سلام');
		});
	}

	test('reads Ollama NDJSON split within UTF-8 and accepts a final line without a newline', async () => {
		const bytes = new TextEncoder().encode('{"message":{"content":"سلام 🌍"},"done":false}\n{"message":{"content":"!"},"done":true}');
		const fetcher: typeof fetch = async () => new Response(new ReadableStream({ start(controller) { for (const byte of bytes) { controller.enqueue(Uint8Array.of(byte)); } controller.close(); } }), { headers: { 'Content-Type': 'application/x-ndjson' } });
		let content = '';
		await requestAIChat('http://localhost:11434', 'model', undefined, [], text => content += text, CancellationToken.None, fetcher);
		assert.strictEqual(content, 'سلام 🌍!');
	});

	test('supports Azure api-key and explicit bearer or unauthenticated gateways', async () => {
		const seen: { url: string; bearer: string | null; key: string | null }[] = [];
		const fetcher: typeof fetch = async (url, init) => {
			const headers = new Headers(init?.headers);
			seen.push({ url: String(url), bearer: headers.get('Authorization'), key: headers.get('api-key') });
			return new Response('{"choices":[{"message":{"content":"OK"}}]}', { headers: { 'Content-Type': 'application/json' } });
		};
		for (const authentication of ['auto', 'bearer', 'none'] as const) {
			await requestAIChat('https://resource.openai.azure.com', 'deployment', 'test-key', [], () => { }, CancellationToken.None, fetcher, 'chat', { authentication, apiVersion: '2024-10-21' });
		}
		assert.deepStrictEqual(seen.map(item => [item.bearer, item.key]), [[null, 'test-key'], ['Bearer test-key', null], [null, null]]);
	});

	test('reports useful provider errors and removes a key echoed by the provider', async () => {
		const fetcher: typeof fetch = async () => new Response('{"error":{"message":"Invalid model; key=test-secret"}}', { status: 400, headers: { 'Content-Type': 'application/json' } });
		await assert.rejects(requestAIChat('https://example.com/v1', 'model', 'test-secret', [], () => { }, CancellationToken.None, fetcher), error => error instanceof Error && error.message.includes('HTTP 400') && error.message.includes('Invalid model') && !error.message.includes('test-secret'));
		for (const apiFormat of ['responses', 'anthropic', 'gemini'] as const) {
			const failed: typeof fetch = async () => new Response('data: {"error":{"message":"Model unavailable"}}\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
			await assert.rejects(requestAIChat('https://example.com/v1', 'model', undefined, [], () => { }, CancellationToken.None, failed, 'chat', { apiFormat }), /Model unavailable/);
		}
	});

	test('does not send conversation storage metadata to providers', async () => {
		let body = '';
		const fetcher: typeof fetch = async (_url, init) => { body = String(init?.body); return new Response('{"choices":[{"message":{"content":"OK"}}]}', { headers: { 'Content-Type': 'application/json' } }); };
		const message = { role: 'user', content: 'Hello', attachments: [{ uri: 'file:///private/path' }], model: 'old-model', mode: 'agent' } as const;
		await requestAIChat('https://example.com/v1', 'model', undefined, [message], () => { }, CancellationToken.None, fetcher);
		assert.deepStrictEqual(JSON.parse(body).messages.slice(1), [{ role: 'user', content: 'Hello' }]);
	});

	test('accepts gateways returning plain JSON without a JSON content type', async () => {
		const fetcher: typeof fetch = async () => new Response('{"choices":[{"message":{"content":"Gateway answer"}}]}');
		let content = '';
		await requestAIChat('https://example.com/v1', 'model', undefined, [], text => content += text, CancellationToken.None, fetcher);
		assert.strictEqual(content, 'Gateway answer');
	});

	test('sends real reasoning controls in each supported API format', async () => {
		const requests: object[] = [];
		for (const apiFormat of ['openai', 'responses', 'anthropic', 'gemini', 'ollama'] as const) {
			const fetcher: typeof fetch = async (_url, init) => {
				const body = JSON.parse(String(init?.body));
				requests.push({ apiFormat, reasoning: body.reasoning_effort || body.reasoning || body.output_config || body.generationConfig?.thinkingConfig || body.think });
				return new Response(JSON.stringify(apiFormat === 'responses' ? { output_text: 'OK' } : apiFormat === 'anthropic' ? { content: [{ type: 'text', text: 'OK' }] } : apiFormat === 'gemini' ? { candidates: [{ content: { parts: [{ text: 'OK' }] } }] } : apiFormat === 'ollama' ? { message: { content: 'OK' } } : { choices: [{ message: { content: 'OK' } }] }), { headers: { 'Content-Type': 'application/json' } });
			};
			await requestAIChat('https://example.com/v1', 'reasoning-model', undefined, [], () => { }, CancellationToken.None, fetcher, 'chat', { apiFormat, reasoningLevels: ['low', 'high'] }, 'high');
		}
		assert.deepStrictEqual(requests, [
			{ apiFormat: 'openai', reasoning: 'high' }, { apiFormat: 'responses', reasoning: { effort: 'high' } },
			{ apiFormat: 'anthropic', reasoning: { effort: 'high' } }, { apiFormat: 'gemini', reasoning: { thinkingLevel: 'HIGH' } }, { apiFormat: 'ollama', reasoning: 'high' },
		]);
	});

	test('rejects an unadvertised reasoning level before sending a provider request', async () => {
		await assert.rejects(requestAIChat('https://example.com/v1', 'model', undefined, [], () => { }, CancellationToken.None, async () => { throw new Error('Unexpected provider request'); }, 'chat', { reasoningLevels: ['low'] }, 'max'), /not available/);
	});

	test('streams reasoning content, usage metadata, and split <think> tags separately from final text', async () => {
		const events = [
			'data: {"choices":[{"delta":{"reasoning_content":"First thought. "}}]}\n\n',
			'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
			'data: {"choices":[{"delta":{"content":"nk>Hidden tag</th"}}]}\n\n',
			'data: {"choices":[{"delta":{"content":"ink>Visible answer"}}],"usage":{"prompt_tokens":10,"completion_tokens":20,"total_tokens":30,"completion_tokens_details":{"reasoning_tokens":7}}}\n\n',
			'data: [DONE]\n\n',
		];
		const fetcher: typeof fetch = async () => new Response(events.join(''), { headers: { 'Content-Type': 'text/event-stream' } });
		let text = '';
		let thinking = '';
		let usage: IAIChatUsage | undefined;
		await requestAIChat('https://example.com/v1', 'reasoning-model', undefined, [{ role: 'user', content: 'Hi' }], chunk => text += chunk, CancellationToken.None, fetcher, 'chat', {}, 'default', 'ask', {
			onThinking: chunk => thinking += chunk,
			onUsage: next => usage = next,
		});
		assert.deepStrictEqual({ text, thinking, usage }, {
			text: 'Visible answer',
			thinking: 'First thought. Hidden tag',
			usage: { input: 10, output: 20, reasoning: 7, total: 30 },
		});

		let tagText = '';
		let tagThink = '';
		const parser = createThinkTagParser(chunk => tagText += chunk, chunk => tagThink += chunk);
		for (const ch of '<thinking>plan</thinking>result') { parser.push(ch); }
		parser.flush();
		assert.deepStrictEqual({ tagText, tagThink }, { tagText: 'result', tagThink: 'plan' });
	});

	test('includes optional custom agent instructions in the system prompt only', async () => {
		let sentMessages: { role: string; content: string }[] = [];
		const fetcher: typeof fetch = async (_url, init) => {
			sentMessages = (JSON.parse(String(init?.body)) as { messages: { role: string; content: string }[] }).messages;
			return new Response('{"choices":[{"message":{"content":"OK"}}]}', { headers: { 'Content-Type': 'application/json' } });
		};
		await requestAIChat('https://example.com/v1', 'model', undefined, [{ role: 'user', content: 'Review this' }], () => { }, CancellationToken.None, fetcher, 'chat', {}, 'default', 'ask', undefined, 'Respond like Meri with strict security checks.');
		assert.deepStrictEqual({
			role: sentMessages[0].role,
			hasCustom: sentMessages[0].content.includes('Respond like Meri with strict security checks.'),
			userMessages: sentMessages.slice(1),
		}, {
			role: 'system',
			hasCustom: true,
			userMessages: [{ role: 'user', content: 'Review this' }],
		});
	});

	test('extracts OpenAI native streaming and non-streaming tool_calls into ide-tool blocks cleanly', async () => {
		const streamEvents = [
			'data: {"choices":[{"delta":{"reasoning_content":"Planning first."}}]}\n\n',
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"plan_tasks","arguments":"{\\"steps\\":[{\\"title\\":\\"Build\\","}}]}}]}\n\n',
			'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"status\\":\\"in_progress\\"}]}"}}]}}]}\n\n',
			'data: [DONE]\n\n',
		];
		let streamedOut = '';
		await requestAIChat('https://example.com/v1', 'model', undefined, [], chunk => streamedOut += chunk, CancellationToken.None, async () => new Response(streamEvents.join(''), { headers: { 'Content-Type': 'text/event-stream' } }), 'agent');
		assert.ok(streamedOut.includes('```ide-tool'));
		assert.ok(streamedOut.includes('"tool":"plan_tasks"'));
		assert.ok(streamedOut.includes('"title":"Build"'));

		let jsonOut = '';
		const jsonPayload = {
			choices: [{
				message: {
					content: null,
					tool_calls: [{ index: 0, function: { name: 'open_preview', arguments: '{"path":"login.html"}' } }],
				},
			}],
		};
		await requestAIChat('https://example.com/v1', 'model', undefined, [], chunk => jsonOut += chunk, CancellationToken.None, async () => new Response(JSON.stringify(jsonPayload), { headers: { 'Content-Type': 'application/json' } }), 'agent', { stream: false });
		assert.ok(jsonOut.includes('"tool":"open_preview"'));
		assert.ok(jsonOut.includes('"path":"login.html"'));
	});

	test('serializes multimodal image attachments cleanly across all API formats', async () => {
		const image: IAIChatImagePart = { mimeType: 'image/png', base64: 'iVBORw0KGgo=', name: 'screen.png' };
		const seenBodies: Record<string, unknown> = {};
		for (const apiFormat of ['openai', 'responses', 'anthropic', 'gemini', 'ollama'] as const) {
			const fetcher: typeof fetch = async (_url, init) => {
				seenBodies[apiFormat] = JSON.parse(String(init?.body));
				return new Response(JSON.stringify(
					apiFormat === 'responses' ? { output_text: 'OK' }
						: apiFormat === 'anthropic' ? { content: [{ type: 'text', text: 'OK' }] }
							: apiFormat === 'gemini' ? { candidates: [{ content: { parts: [{ text: 'OK' }] } }] }
								: apiFormat === 'ollama' ? { message: { content: 'OK' } }
									: { choices: [{ message: { content: 'OK' } }] },
				), { headers: { 'Content-Type': 'application/json' } });
			};
			await requestAIChat('https://example.com/v1', 'vision-model', undefined, [{ role: 'user', content: 'Check UI', images: [image] }], () => { }, CancellationToken.None, fetcher, 'chat', { apiFormat });
		}

		assert.deepStrictEqual((seenBodies.openai as { messages: unknown[] }).messages[1], {
			role: 'user',
			content: [{ type: 'text', text: 'Check UI' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
		});
		assert.deepStrictEqual((seenBodies.responses as { input: unknown[] }).input[0], {
			role: 'user',
			content: [{ type: 'input_text', text: 'Check UI' }, { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' }],
		});
		assert.deepStrictEqual((seenBodies.anthropic as { messages: unknown[] }).messages[0], {
			role: 'user',
			content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }, { type: 'text', text: 'Check UI' }],
		});
		assert.deepStrictEqual((seenBodies.gemini as { contents: unknown[] }).contents[0], {
			role: 'user',
			parts: [{ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }, { text: 'Check UI' }],
		});
		assert.deepStrictEqual((seenBodies.ollama as { messages: unknown[] }).messages[1], {
			role: 'user',
			content: 'Check UI',
			images: ['iVBORw0KGgo='],
		});

		const verifierPrompt = formatAIChatSubagentInstructions('Verifier', 'verify', '', 'read', ['.']);
		const scoutPrompt = formatAIChatSubagentInstructions('Scout', 'explore', '', 'read', ['.']);
		assert.ok(verifierPrompt.includes('run_command') && verifierPrompt.includes('Do NOT modify'));
		assert.ok(scoutPrompt.includes('Do NOT modify files or run commands'));
	});
});
