/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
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
});
