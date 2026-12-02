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
import { AIChatApprovalMode, IAIChatTaskItem } from '../../common/aiChatSession.js';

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

	test('orchestrates dual-model Planner-Executor flow and combines usage across roles', async () => {
		const requests: { url: string; model: string; effort?: string; system: string; hasCoordinatorPlan: boolean }[] = [];
		let workerStep = 0;
		instantiation.stub(IAIChatTransportService, {
			request: async (url, init) => {
				const body = JSON.parse(String(init.body)) as { model: string; reasoning_effort?: string; messages: { role: string; content: string }[] };
				const system = body.messages[0]?.content || '';
				const hasCoordinatorPlan = body.messages.some(message => message.content.includes('Coordinator plan (prepared by strong-planner):'));
				requests.push({ url: String(url), model: body.model, effort: body.reasoning_effort, system, hasCoordinatorPlan });
				if (body.model === 'strong-planner') {
					return new Response(JSON.stringify({
						choices: [{ message: { content: '1. Update main.ts greeting\n2. Verify result' } }],
						usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
					}), { headers: { 'Content-Type': 'application/json' } });
				}
				const reply = workerStep++ === 0
					? '```ide-tool\n{"tool":"propose_edit","path":"main.ts","original":"a","modified":"b"}\n```'
					: 'Completed the edit per the plan.';
				return new Response(JSON.stringify({
					choices: [{ message: { content: reply } }],
					usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
				}), { headers: { 'Content-Type': 'application/json' } });
			},
		});
		let editsApplied = 0;
		instantiation.stubInstance(AIChatTools, {
			workspaceDescription: 'workspace',
			execute: async () => ({ text: 'Proposed edit', proposal: { resource: URI.file('/workspace/main.ts'), original: 'a', modified: 'b', state: 'pending' } }),
			accept: async proposal => { editsApplied++; proposal.state = 'accepted'; },
		});

		const service = store.add(instantiation.createInstance(AIChatService));
		const planner = { endpoint: 'https://planner.example/v1', model: 'strong-planner', reasoningLevels: ['low', 'high'], stream: false } as const;
		const worker = { endpoint: 'https://worker.example/v1', model: 'fast-worker', reasoningLevels: [], stream: false } as const;
		await service.configure(planner, 'planner-key');
		await service.configure(worker, 'worker-key');
		await service.setDualModelEnabled(true);
		await service.selectRoleConnection('planner', planner);
		await service.selectRoleConnection('worker', worker);
		service.activeSession.mode = 'agent';
		service.activeSession.effort = 'high';

		const phases: string[] = [];
		const steps: string[] = [];
		let planOutput = '';
		let planDuration = 0;
		let finalReply = '';
		let totalTokens = 0;
		await service.send([{ role: 'user', content: 'Update main.ts' }], chunk => finalReply += chunk, CancellationToken.None, 'agent', undefined, {
			approval: 'full',
			onPhaseChange: (phase, model) => phases.push(`${phase}:${model}`),
			onPlan: chunk => planOutput += chunk,
			onPlanDone: ms => planDuration = ms,
			onStep: step => steps.push(`${step.tool}:${step.path}:${step.state}`),
			onUsage: usage => totalTokens += usage.total || 0,
		});

		assert.deepStrictEqual(phases, ['planning:strong-planner', 'executing:fast-worker']);
		assert.strictEqual(planOutput, '1. Update main.ts greeting\n2. Verify result');
		assert.ok(planDuration >= 1);
		assert.strictEqual(editsApplied, 1);
		assert.ok(finalReply.includes('Completed the edit per the plan.'));
		assert.strictEqual(totalTokens, 115);
		assert.deepStrictEqual(steps, [
			'plan:strong-planner:running',
			'plan:strong-planner:done',
			'propose_edit:main.ts:running',
			'propose_edit:main.ts:done',
		]);
		assert.strictEqual(requests.length, 3);
		assert.deepStrictEqual(
			requests.map(r => ({ url: r.url, model: r.model, effort: r.effort, hasCoordinatorPlan: r.hasCoordinatorPlan })),
			[
				{ url: 'https://planner.example/v1/chat/completions', model: 'strong-planner', effort: 'high', hasCoordinatorPlan: false },
				{ url: 'https://worker.example/v1/chat/completions', model: 'fast-worker', effort: undefined, hasCoordinatorPlan: true },
				{ url: 'https://worker.example/v1/chat/completions', model: 'fast-worker', effort: undefined, hasCoordinatorPlan: true },
			],
		);
		assert.ok(requests[0].system.includes('Planner (coordinator)'));
		assert.ok(requests[1].system.includes('Agent mode'));

		const restored = store.add(instantiation.createInstance(AIChatService));
		assert.strictEqual(restored.dualModelEnabled, true);
		assert.strictEqual(restored.plannerConnection.model, 'strong-planner');
		assert.strictEqual(restored.workerConnection.model, 'fast-worker');
	});

	test('streams live plan_tasks checklists through the agent loop and finalizes active items', async () => {
		let turn = 0;
		instantiation.stub(IAIChatTransportService, {
			request: async () => {
				const step = turn++;
				const reply = step === 0
					? '```ide-tool\n' + JSON.stringify({
						tool: 'plan_tasks',
						steps: [
							{ title: 'Create login.html', status: 'in_progress' },
							{ title: 'Open live preview', status: 'pending' },
						],
					}) + '\n```'
					: step === 1
						? '```ide-tool\n{"tool":"write_file","path":"login.html","content":"<h1>Login</h1>"}\n```'
						: 'Login page created.';
				return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { headers: { 'Content-Type': 'application/json' } });
			},
		});
		instantiation.stubInstance(AIChatTools, {
			workspaceDescription: 'workspace',
			execute: async (content: string) => {
				if (content.includes('"plan_tasks"')) {
					return {
						text: 'Task checklist updated cleanly.',
						checklist: [
							{ title: 'Create login.html', status: 'in_progress' as const },
							{ title: 'Open live preview', status: 'pending' as const },
						],
					};
				}
				return {
					text: 'New file proposed',
					proposal: { resource: URI.file('/workspace/login.html'), original: '', modified: '<h1>Login</h1>', isNewFile: true, state: 'pending' as const },
				};
			},
			accept: async proposal => { proposal.state = 'accepted'; },
		});

		const service = store.add(instantiation.createInstance(AIChatService));
		const snapshots: (readonly IAIChatTaskItem[])[] = [];
		await service.send([{ role: 'user', content: 'Build login.html' }], () => { }, CancellationToken.None, 'agent', undefined, {
			approval: 'full',
			onChecklist: items => snapshots.push(items.map(item => ({ ...item }))),
		});

		assert.strictEqual(snapshots.length, 2);
		assert.deepStrictEqual(snapshots[0], [
			{ title: 'Create login.html', status: 'in_progress' },
			{ title: 'Open live preview', status: 'pending' },
		]);
		assert.deepStrictEqual(snapshots[1], [
			{ title: 'Create login.html', status: 'done' },
			{ title: 'Open live preview', status: 'pending' },
		]);
	});

	test('queues and deduplicates browser element attachments and notifies removal or send listeners', () => {
		const service = store.add(instantiation.createInstance(AIChatService));
		const requested: string[] = [];
		const removed: string[] = [];
		const sent: string[] = [];
		store.add(service.onDidRequestAttachment(a => requested.push(a.label)));
		store.add(service.onDidRemoveSessionAttachment(a => removed.push(a.label)));
		store.add(service.onDidSendSessionAttachments(items => sent.push(...items.map(i => i.label))));

		const first = { uri: 'file:///workspace/login.html', elementId: 'el-1', kind: 'element' as const, label: '[#1] <button>', detail: 'Make green', content: 'btn' };
		const firstUpdated = { ...first, detail: 'Make bright green' };
		const second = { uri: 'file:///workspace/login.html', elementId: 'el-2', kind: 'element' as const, label: '[#2] <input>', detail: 'Round corners', content: 'input' };
		service.enqueueExternalAttachment(first);
		service.enqueueExternalAttachment(firstUpdated);
		service.enqueueExternalAttachment(second);

		const drained = service.consumePendingExternalAttachments();
		assert.strictEqual(drained.length, 2);
		assert.strictEqual(drained[0].detail, 'Make bright green');
		assert.strictEqual(drained[1].elementId, 'el-2');
		assert.strictEqual(service.consumePendingExternalAttachments().length, 0);

		service.notifyAttachmentRemoved(second);
		service.notifyAttachmentsSent([firstUpdated]);
		assert.deepStrictEqual(requested, ['[#1] <button>', '[#1] <button>', '[#2] <input>']);
		assert.deepStrictEqual(removed, ['[#2] <input>']);
		assert.deepStrictEqual(sent, ['[#1] <button>']);
	});

	test('automatically nudges once when an agent turn emits only reasoning with no output, and errors if recovery stays empty', async () => {
		let callCount = 0;
		let alwaysEmpty = false;
		instantiation.stub(IAIChatTransportService, {
			request: async () => {
				callCount++;
				if (alwaysEmpty || callCount === 1) {
					return new Response('data: {"choices":[{"delta":{"reasoning_content":"Still thinking..."}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
				}
				return new Response('data: {"choices":[{"delta":{"content":"Recovered answer."}}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
			},
		});
		const service = store.add(instantiation.createInstance(AIChatService));
		let out = '';
		await service.send([{ role: 'user', content: 'Build page' }], chunk => out += chunk, CancellationToken.None, 'agent', undefined, { approval: 'full' });
		assert.strictEqual(callCount, 2);
		assert.strictEqual(out, 'Recovered answer.');

		alwaysEmpty = true;
		await assert.rejects(
			service.send([{ role: 'user', content: 'Build page' }], () => { }, CancellationToken.None, 'agent', undefined, { approval: 'full' }),
			/stopped after thinking/i,
		);
	});

	test('executes inline unfenced ide-tool calls mid-response without stopping early, and recovers from truncated inline tool blocks', async () => {
		let callCount = 0;
		let alwaysIncomplete = false;
		const executedRequests: string[] = [];
		const requests: { messages?: { role: string; content: string }[] }[] = [];
		instantiation.stubInstance(AIChatTools, {
			workspaceDescription: 'workspace',
			execute: async raw => {
				executedRequests.push(raw);
				return { text: '1: export const main = 1;' };
			},
		});
		instantiation.stub(IAIChatTransportService, {
			request: async (_url, init) => {
				callCount++;
				requests.push(JSON.parse(String(init.body)));
				const reply = alwaysIncomplete
					? 'Still checking.ide-tool {"tool":"read_file"'
					: callCount === 1
						? 'Checking the remaining source files before choosing visual structure.ide-tool {"tool":"read_file","path":"main.ts"}'
						: 'Finished inspecting main.ts.';
				return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { headers: { 'Content-Type': 'application/json' } });
			},
		});
		const service = store.add(instantiation.createInstance(AIChatService));
		const steps: { tool: string; path: string; state: string }[] = [];
		let out = '';
		await service.send([{ role: 'user', content: 'Create a login page.' }], chunk => out += chunk, CancellationToken.None, 'agent', undefined, {
			approval: 'full',
			onStep: step => { steps.push({ tool: step.tool, path: step.path, state: step.state }); },
		});
		assert.strictEqual(callCount, 2);
		assert.strictEqual(executedRequests.length, 1);
		assert.ok(steps.some(s => s.tool === 'read_file' && s.path === 'main.ts' && s.state === 'done'));
		assert.ok(requests[1].messages?.some(m => m.role === 'user' && m.content.includes('IDE tool result')));
		assert.ok(out.includes('Finished inspecting main.ts.'));

		callCount = 0;
		alwaysIncomplete = true;
		await assert.rejects(
			service.send([{ role: 'user', content: 'Create a login page.' }], () => { }, CancellationToken.None, 'agent', undefined, { approval: 'full' }),
			/before completing its tool request/i,
		);
		assert.strictEqual(callCount, 2);
	});

	test('pauses agent loop for ask_question without triggering approval prompt and resumes with answers', async () => {
		let callCount = 0;
		let approvalPrompts = 0;
		const requests: { messages?: { role: string; content: string }[] }[] = [];
		instantiation.stub(IAIChatTransportService, {
			request: async (_url, init) => {
				callCount++;
				requests.push(JSON.parse(String(init.body)));
				const reply = callCount === 1
					? 'Before writing code, please pick:\n```ide-tool\n{"tool":"ask_question","title":"UI Direction","questions":[{"question":"Choose visual style","options":[{"label":"Glass Dark","recommended":true},{"label":"Minimal Light"}]}]}\n```'
					: 'Building with Glass Dark + custom footer!';
				return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { headers: { 'Content-Type': 'application/json' } });
			},
		});
		const service = store.add(instantiation.createInstance(AIChatService));
		const steps: string[] = [];
		let out = '';
		await service.send([{ role: 'user', content: 'Design landing page' }], chunk => out += chunk, CancellationToken.None, 'agent', undefined, {
			approval: 'ask',
			approveTool: async () => { approvalPrompts++; return true; },
			askQuestions: async prompt => ({
				...prompt,
				status: 'answered',
				answers: [{
					questionId: prompt.questions[0].id,
					question: prompt.questions[0].question,
					selectedOptions: ['Glass Dark'],
					customAnswer: 'Include sticky top nav',
				}],
			}),
			onStep: step => { steps.push(`${step.tool}:${step.state}`); },
		});
		assert.strictEqual(approvalPrompts, 0);
		assert.strictEqual(callCount, 2);
		assert.deepStrictEqual(steps, ['ask_question:waiting', 'ask_question:done']);
		const toolResultMsg = requests[1].messages?.find(m => m.role === 'user' && m.content.includes('Glass Dark (Recommended)'));
		assert.ok(toolResultMsg?.content.includes('Custom: Include sticky top nav'));
		assert.ok(out.includes('Building with Glass Dark'));
	});
});
