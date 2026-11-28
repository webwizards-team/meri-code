/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { URI } from '../../../../../base/common/uri.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { ISecretStorageService } from '../../../../../platform/secrets/common/secrets.js';
import { TestSecretStorageService } from '../../../../../platform/secrets/test/common/testSecretStorageService.js';
import { InMemoryStorageService, IStorageService, StorageScope } from '../../../../../platform/storage/common/storage.js';
import { AIChatService } from '../../browser/aiChatService.js';
import { AIChatTools } from '../../browser/aiChatTools.js';
import { IAIChatTransportService } from '../../common/aiChatTransport.js';
import { AIChatApprovalMode } from '../../common/aiChatSession.js';

suite('AI Chat service', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let instantiation: TestInstantiationService;
	let storage: InMemoryStorageService;
	let secrets: TestSecretStorageService;

	setup(() => {
		instantiation = store.add(new TestInstantiationService());
		storage = store.add(new InMemoryStorageService());
		secrets = store.add(new TestSecretStorageService());
		const configuration = new class extends TestConfigurationService {
			override updateValue(key: string, value: string): Promise<void> { return this.setUserConfiguration(key, value); }
		}({ aiChat: { endpoint: 'https://example.com/v1', model: 'model-a', connections: [] } });
		store.add(configuration.onDidChangeConfigurationEmitter);
		instantiation.stub(IConfigurationService, configuration);
		instantiation.stub(IStorageService, storage);
		instantiation.stub(ISecretStorageService, secrets);
		instantiation.stubInstance(AIChatTools, {});
		instantiation.stub(IAIChatTransportService, { request: async () => new Response('{"choices":[{"message":{"content":"OK"}}]}', { headers: { 'Content-Type': 'application/json' } }) });
	});

	test('restores the selected session, Persian draft, and attachment after recreating the service', () => {
		const first = store.add(instantiation.createInstance(AIChatService));
		const original = first.activeSession;
		original.title = 'جلسهٔ اول';
		original.draft = 'کد `main.ts` را بررسی کن';
		original.attachments = [{ uri: 'file:///main.ts', label: 'main.ts', content: 'attached source' }];
		first.createSession();
		first.selectSession(original.id);
		const second = store.add(instantiation.createInstance(AIChatService));
		assert.deepStrictEqual({ title: second.activeSession.title, draft: second.activeSession.draft, attachments: second.activeSession.attachments, count: second.sessions.length }, {
			title: original.title, draft: original.draft, attachments: original.attachments, count: 2,
		});
	});

	test('deleting the final session creates a usable empty session', () => {
		const service = store.add(instantiation.createInstance(AIChatService));
		const id = service.activeSession.id;
		service.deleteSession(id);
		assert.deepStrictEqual({ different: service.activeSession.id !== id, count: service.sessions.length, messages: service.activeSession.messages }, { different: true, count: 1, messages: [] });
	});

	test('restores a lightweight draft before the full history checkpoint', () => {
		const first = store.add(instantiation.createInstance(AIChatService));
		first.updateDraft('آخرین متن تایپ‌شده');
		const restored = store.add(instantiation.createInstance(AIChatService));
		assert.strictEqual(restored.activeSession.draft, 'آخرین متن تایپ‌شده');
	});

	test('binds keys to the normalized endpoint and never persists them in conversation storage', async () => {
		const service = store.add(instantiation.createInstance(AIChatService));
		await service.configure({ endpoint: 'https://example.com/v1/', model: 'chosen-model' }, 'private-key');
		service.saveSession();
		assert.deepStrictEqual({ key: await secrets.get('aiChat.apiKey:https://example.com/v1/chat/completions'), model: service.connection.model, savedKey: storage.get('aiChat.sessions', StorageScope.WORKSPACE)?.includes('private-key') }, { key: 'private-key', model: 'chosen-model', savedKey: false });
	});

	test('uses the saved protocol, authentication, and transport when testing and sending', async () => {
		const calls: { url: string; authorization: string | null; proxy?: string }[] = [];
		instantiation.stub(IAIChatTransportService, { request: async (url, init, options) => {
			calls.push({ url, authorization: new Headers(init.headers).get('x-api-key'), proxy: options.proxyUrl });
			return new Response('{"content":[{"type":"text","text":"OK"}]}', { headers: { 'Content-Type': 'application/json' } });
		} });
		const service = store.add(instantiation.createInstance(AIChatService));
		const connection = { endpoint: 'https://example.com/v1', model: 'claude-model', apiFormat: 'anthropic', transport: 'proxy', proxyUrl: 'http://localhost:9847/ai-chat/proxy', stream: false } as const;
		await service.configure(connection, 'test-provider-key');
		await service.testConnection(connection, '', CancellationToken.None);
		await service.send([{ role: 'user', content: 'Hello' }], () => { }, CancellationToken.None);
		assert.deepStrictEqual(calls, Array.from({ length: 2 }, () => ({ url: 'https://example.com/v1/messages', authorization: 'test-provider-key', proxy: connection.proxyUrl })));
	});

	test('keeps Gemini credentials when changing streaming mode and can forget the key', async () => {
		const service = store.add(instantiation.createInstance(AIChatService));
		await service.configure({ endpoint: 'https://example.com/v1beta', model: 'gemini-model', apiFormat: 'gemini', stream: true }, 'gemini-key');
		await service.configure({ endpoint: 'https://example.com/v1beta', model: 'gemini-model', apiFormat: 'gemini', stream: false }, '');
		const savedKey = await secrets.get('aiChat.apiKey:https://example.com/v1beta/models/gemini-model:generateContent');
		await service.forgetApiKey();
		assert.deepStrictEqual({ saved: service.connections.length, savedKey, key: await secrets.get('aiChat.apiKey:https://example.com/v1beta/models/gemini-model:generateContent') }, { saved: 1, savedKey: 'gemini-key', key: undefined });
	});

	test('honors each Agent approval level before executing or applying a workspace action', async () => {
		const outcomes: { approval: AIChatApprovalMode; allow: boolean; prompts: number; executions: number; edits: number; state?: string }[] = [];
		const request = '```ide-tool\n{"tool":"propose_edit","path":"main.ts","original":"1","modified":"2"}\n```';
		for (const [approval, allow] of [['ask', false], ['ask', true], ['approve', true], ['full', true]] as const) {
			let modelCalls = 0;
			instantiation.stub(IAIChatTransportService, {
				request: async () => new Response(JSON.stringify({ choices: [{ message: { content: modelCalls++ === 0 ? request : 'Done.' } }] }), { headers: { 'Content-Type': 'application/json' } }),
			});
			const outcome = { approval, allow, prompts: 0, executions: 0, edits: 0, state: undefined as string | undefined };
			instantiation.stubInstance(AIChatTools, {
				workspaceDescription: 'workspace',
				execute: async () => {
					outcome.executions++;
					return { text: 'Proposed edit', proposal: { resource: URI.file('/workspace/main.ts'), original: '1', modified: '2', state: 'pending' } };
				},
				accept: async proposal => { outcome.edits++; proposal.state = 'accepted'; },
			});
			const service = store.add(instantiation.createInstance(AIChatService));
			await service.send([{ role: 'user', content: 'Update main.ts' }], () => { }, CancellationToken.None, 'agent', (_text, proposal) => { outcome.state = proposal?.state; }, {
				approval,
				approveTool: async () => { outcome.prompts++; return allow; },
			});
			outcomes.push(outcome);
		}
		assert.deepStrictEqual(outcomes, [
			{ approval: 'ask', allow: false, prompts: 1, executions: 0, edits: 0, state: undefined },
			{ approval: 'ask', allow: true, prompts: 1, executions: 1, edits: 0, state: 'pending' },
			{ approval: 'approve', allow: true, prompts: 0, executions: 1, edits: 0, state: 'pending' },
			{ approval: 'full', allow: true, prompts: 0, executions: 1, edits: 1, state: 'accepted' },
		]);
	});

	test('continues multi-file full-access edits and emits thinking, step, and usage updates', async () => {
		const events: string[] = [];
		let thinking = '';
		let calls = 0;
		instantiation.stub(IAIChatTransportService, {
			getOpenCodeModels: async () => [{ id: 'coder', providerID: 'custom', name: 'Coder', variants: ['max'] }],
			generateOpenCode: async () => '',
			generateOpenCodeDetailed: async () => {
				calls++;
				if (calls === 1) { return { text: '<think>Plan</think>\n```ide-tool\n{"tool":"write_file","path":"a.ts","content":"export const a = 1;"}\n```', tokens: { input: 10, output: 15, reasoning: 6, total: 31 } }; }
				if (calls === 2) { return { text: '```ide-tool\n{"tool":"write_file","path":"b.ts","content":"export const b = 2;"}\n```' }; }
				return { text: 'Updated both files.' };
			},
		});
		let edits = 0;
		instantiation.stubInstance(AIChatTools, {
			workspaceDescription: 'workspace',
			execute: async content => ({
				text: 'New file proposed',
				proposal: { resource: URI.file(content.includes('a.ts') ? '/workspace/a.ts' : '/workspace/b.ts'), original: '', modified: 'x', isNewFile: true, state: 'pending' },
			}),
			accept: async proposal => { edits++; proposal.state = 'accepted'; },
		});
		const service = store.add(instantiation.createInstance(AIChatService));
		const [connection] = await service.discoverApplication('opencode', '/project', CancellationToken.None);
		await service.selectConnection(connection);
		let reply = '';
		let reasoningTokens = 0;
		await service.send([{ role: 'user', content: 'Create files' }], chunk => reply += chunk, CancellationToken.None, 'agent', undefined, {
			approval: 'full',
			onThinking: chunk => thinking += chunk,
			onStep: step => events.push(`${step.tool}:${step.path}:${step.state}`),
			onUsage: usage => reasoningTokens += usage.reasoning || 0,
		});
		assert.deepStrictEqual({ calls, edits, thinking, reasoningTokens, hasDone: reply.includes('Updated both files.'), events }, {
			calls: 3, edits: 2, thinking: 'Plan', reasoningTokens: 6, hasDone: true,
			events: ['write_file:a.ts:running', 'write_file:a.ts:done', 'write_file:b.ts:running', 'write_file:b.ts:done'],
		});
	});

	test('cancellation while waiting for approval prevents the tool from running', async () => {
		const source = store.add(new CancellationTokenSource());
		let executions = 0;
		instantiation.stubInstance(AIChatTools, { workspaceDescription: 'workspace', execute: async () => { executions++; return undefined; } });
		instantiation.stub(IAIChatTransportService, { request: async () => new Response(JSON.stringify({ choices: [{ message: { content: '```ide-tool\n{"tool":"read_file","path":"main.ts"}\n```' } }] }), { headers: { 'Content-Type': 'application/json' } }) });
		const service = store.add(instantiation.createInstance(AIChatService));
		await assert.rejects(service.send([{ role: 'user', content: 'Read main.ts' }], () => { }, source.token, 'agent', undefined, {
			approval: 'ask',
			approveTool: async () => { source.cancel(); return true; },
		}), /Canceled/);
		assert.strictEqual(executions, 0);
	});

	test('uses OpenCode model IDs, variants, and the workspace without sending a direct provider request', async () => {
		let generation: { model: object; directory?: string; promptHasHistory: boolean } | undefined;
		instantiation.stub(IAIChatTransportService, {
			request: async () => { throw new Error('OpenCode must own the provider request'); },
			getOpenCodeModels: async () => [{ id: 'coder', providerID: 'custom', name: 'Custom Coder', variants: ['low', 'max', 'deep'] }],
			generateOpenCode: async input => { generation = { model: input.model, directory: input.directory, promptHasHistory: input.prompt.includes('Earlier answer') && input.prompt.includes('سلام') }; return 'OpenCode answer'; },
		});
		const service = store.add(instantiation.createInstance(AIChatService));
		const [connection] = await service.discoverApplication('opencode', '/project', CancellationToken.None);
		await service.selectConnection(connection);
		service.activeSession.effort = 'max';
		let answer = '';
		await service.send([{ role: 'assistant', content: 'Earlier answer' }, { role: 'user', content: 'سلام' }], text => answer += text, CancellationToken.None, 'plan', undefined, { directory: '/project' });
		assert.deepStrictEqual({ generation, answer, levels: service.reasoningLevels, secret: await secrets.get('aiChat.apiKey:opencode://local') }, {
			generation: { model: { id: 'coder', providerID: 'custom', variant: 'max' }, directory: '/project', promptHasHistory: true }, answer: 'OpenCode answer', levels: ['default', 'low', 'max', 'deep'], secret: undefined,
		});
	});

	test('changing model clears the old variant and keeps identically named OpenCode models from different providers', async () => {
		const service = store.add(instantiation.createInstance(AIChatService));
		await service.selectConnection({ endpoint: 'opencode://local', model: 'coder', application: 'opencode', providerID: 'first', reasoningLevels: ['max'] });
		service.activeSession.effort = 'max';
		await service.selectConnection({ endpoint: 'opencode://local', model: 'coder', application: 'opencode', providerID: 'second', reasoningLevels: [] });
		assert.deepStrictEqual({ effort: service.reasoningEffort, levels: service.reasoningLevels, providers: service.connections.map(connection => connection.providerID) }, { effort: 'default', levels: ['default'], providers: ['second', 'first'] });
	});

	test('refreshing an app catalog drops reasoning levels that are no longer supported', async () => {
		instantiation.stub(IAIChatTransportService, { getOpenCodeModels: async () => [{ id: 'coder', providerID: 'custom', name: 'Coder', variants: ['low'] }] });
		const service = store.add(instantiation.createInstance(AIChatService));
		await service.selectConnection({ endpoint: 'opencode://local', model: 'coder', application: 'opencode', providerID: 'custom', reasoningLevels: ['max'] });
		service.activeSession.effort = 'max';
		await service.discoverApplication('opencode', '/project', CancellationToken.None);
		assert.deepStrictEqual({ levels: service.reasoningLevels, effort: service.reasoningEffort }, { levels: ['default', 'low'], effort: 'default' });
	});

	test('starts with built-in Meri, persists custom agents in IDE storage, and injects their instructions', async () => {
		let directSystem = '';
		let openCodePrompt = '';
		instantiation.stub(IAIChatTransportService, {
			request: async (_url, init) => {
				directSystem = (JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages[0].content;
				return new Response('{"choices":[{"message":{"content":"OK"}}]}', { headers: { 'Content-Type': 'application/json' } });
			},
			getOpenCodeModels: async () => [{ id: 'coder', providerID: 'custom', name: 'Coder', variants: [] }],
			generateOpenCode: async input => {
				openCodePrompt = input.prompt;
				return 'OpenCode OK';
			},
		});

		const first = store.add(instantiation.createInstance(AIChatService));
		assert.strictEqual(first.activeAgent.name, 'Meri');
		assert.strictEqual(first.activeAgent.shape, 'curly16');
		assert.strictEqual(first.activeAgent.glasses, 'round');

		const created = first.createAgent({
			name: 'Reviewer',
			shape: 'hexagon',
			color: 'coral',
			glasses: 'pantos',
			finish: 'glossy',
			instructions: 'Prioritize security regressions and edge cases.',
		});
		const restored = store.add(instantiation.createInstance(AIChatService));
		assert.strictEqual(restored.agents.length, 2);
		assert.strictEqual(restored.activeAgent.id, created.id);
		assert.strictEqual(restored.activeAgent.name, 'Reviewer');
		assert.strictEqual(restored.activeAgent.shape, 'hexagon');

		await restored.send([{ role: 'user', content: 'Check auth.ts' }], () => { }, CancellationToken.None);
		assert.ok(directSystem.includes('Prioritize security regressions and edge cases.'));

		const [openCodeConn] = await restored.discoverApplication('opencode', '/project', CancellationToken.None);
		await restored.selectConnection(openCodeConn);
		await restored.send([{ role: 'user', content: 'Check auth.ts' }], () => { }, CancellationToken.None);
		assert.ok(openCodePrompt.includes('Prioritize security regressions and edge cases.'));

		restored.deleteAgent('meri');
		assert.ok(restored.agents.some(agent => agent.id === 'meri'));
		restored.deleteAgent(created.id);
		assert.deepStrictEqual(restored.agents.map(agent => agent.id), ['meri']);
		assert.strictEqual(restored.activeAgent.id, 'meri');
	});
});
