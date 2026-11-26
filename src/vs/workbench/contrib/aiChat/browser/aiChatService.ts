/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../base/common/errors.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { Emitter } from '../../../../base/common/event.js';
import { localize } from '../../../../nls.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { createDecorator, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { getAIChatUrl, IAIChatMessage, IAIChatProviderOptions, requestAIChat } from '../common/aiChatProtocol.js';
import { IAIChatTransportOptions, IAIChatTransportService } from '../common/aiChatTransport.js';
import { AIChatMode, IAIChatSession, restoreAIChatSessions } from '../common/aiChatSession.js';
import { AIChatTools, IAIChatProposal } from './aiChatTools.js';

export const IAIChatService = createDecorator<IAIChatService>('aiChatService');

export interface IAIChatConnection extends IAIChatProviderOptions, IAIChatTransportOptions {
	readonly endpoint: string;
	readonly model: string;
	readonly label?: string;
}

export interface IAIChatService {
	readonly _serviceBrand: undefined;
	readonly connection: IAIChatConnection;
	readonly connections: readonly IAIChatConnection[];
	readonly sessions: readonly IAIChatSession[];
	readonly onDidChangeSessions: import('../../../../base/common/event.js').Event<void>;
	readonly activeSession: IAIChatSession;
	readonly tools: AIChatTools;
	createSession(): IAIChatSession;
	selectSession(id: string): void;
	deleteSession(id: string): void;
	saveSession(): void;
	flushSession(): Promise<void>;
	updateDraft(value: string): void;
	configure(connection: IAIChatConnection, apiKey: string): Promise<void>;
	selectConnection(connection: IAIChatConnection): Promise<void>;
	testConnection(connection: IAIChatConnection, apiKey: string, token: CancellationToken): Promise<void>;
	disconnect(): Promise<void>;
	forgetApiKey(): Promise<void>;
	send(messages: readonly IAIChatMessage[], onText: (text: string) => void, token: CancellationToken, mode?: AIChatMode, onTool?: (text: string, proposal?: IAIChatProposal) => void): Promise<void>;
}

/** Keeps provider credentials separate from settings and binds each key to its API endpoint. */
export class AIChatService extends Disposable implements IAIChatService {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChangeSessions = this.changed.event;
	private readonly history: IAIChatSession[];
	private current: IAIChatSession;
	readonly tools: AIChatTools;

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
		@IStorageService private readonly storageService: IStorageService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IAIChatTransportService private readonly transportService: IAIChatTransportService,
	) {
		super();
		this.tools = instantiationService.createInstance(AIChatTools);
		this.history = restoreAIChatSessions(storageService.get('aiChat.sessions', StorageScope.WORKSPACE));
		this.current = this.history.find(session => session.id === storageService.get('aiChat.activeSession', StorageScope.WORKSPACE)) || this.history[0] || this.createSession();
		try {
			const draft = JSON.parse(storageService.get('aiChat.draft', StorageScope.WORKSPACE, '{}')) as { id?: string; value?: string };
			if (draft?.id === this.current.id && typeof draft.value === 'string') { this.current.draft = draft.value.slice(0, 100_000); }
		} catch { /* A corrupt draft must not prevent restoring the conversation. */ }
		this._register(storageService.onWillSaveState(() => this.saveSession()));
	}

	get sessions(): readonly IAIChatSession[] { return this.history; }
	get activeSession(): IAIChatSession { return this.current; }
	get connections(): readonly IAIChatConnection[] {
		return (this.configurationService.getValue<IAIChatConnection[]>('aiChat.connections') || []).filter(item => typeof item?.endpoint === 'string' && typeof item.model === 'string' && item.model.trim());
	}

	createSession(): IAIChatSession {
		this.current = { id: generateUuid(), title: localize('aiChat.untitled', "New conversation"), updated: Date.now(), mode: 'chat', model: this.connection.model, draft: '', attachments: [], messages: [] };
		this.history.unshift(this.current);
		this.history.splice(30);
		this.saveSession();
		return this.current;
	}

	selectSession(id: string): void {
		const session = this.history.find(session => session.id === id);
		if (session) {
			this.current = session;
			this.saveSession();
		}
	}

	deleteSession(id: string): void {
		const index = this.history.findIndex(session => session.id === id);
		if (index < 0) { return; }
		this.history.splice(index, 1);
		if (this.current.id === id) {
			this.current = this.history[0] || this.createSession();
		}
		this.saveSession();
	}

	saveSession(): void {
		// Keep recent history local to this workspace. Credentials never enter this payload.
		let sessions = this.history.slice(0, 30);
		for (const session of sessions) {
			session.messages = session.messages.slice(-100);
			while (session.messages.length > 2 && JSON.stringify(session.messages).length > 500_000) {
				session.messages.splice(0, 2);
			}
		}
		while (sessions.length > 1 && JSON.stringify(sessions).length > 2_000_000) {
			const removable = [...sessions].reverse().find(session => session.id !== this.current.id);
			sessions = sessions.filter(session => session !== removable);
		}
		this.storageService.store('aiChat.sessions', JSON.stringify(sessions), StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this.storageService.store('aiChat.activeSession', this.current.id, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this.updateDraft(this.current.draft);
		this.changed.fire();
	}

	updateDraft(value: string): void {
		this.current.draft = value;
		this.storageService.store('aiChat.draft', JSON.stringify({ id: this.current.id, value }), StorageScope.WORKSPACE, StorageTarget.MACHINE);
	}

	async flushSession(): Promise<void> {
		this.saveSession();
		await this.storageService.flush();
	}

	get connection(): IAIChatConnection {
		return {
			endpoint: this.configurationService.getValue<string>('aiChat.endpoint'),
			model: this.configurationService.getValue<string>('aiChat.model').trim(),
			apiFormat: this.configurationService.getValue('aiChat.apiFormat') || 'auto',
			authentication: this.configurationService.getValue('aiChat.authentication') || 'auto',
			stream: this.configurationService.getValue('aiChat.stream') !== false,
			apiVersion: this.configurationService.getValue('aiChat.apiVersion') || '',
			maxTokens: this.configurationService.getValue<number | undefined>('aiChat.maxTokens'),
			transport: this.configurationService.getValue('aiChat.transport') || 'auto',
			proxyUrl: this.configurationService.getValue('aiChat.proxyUrl') || '',
		};
	}

	async configure(connection: IAIChatConnection, apiKey: string): Promise<void> {
		const keyId = this.keyForConnection(connection);
		const model = connection.model.trim();
		if (!model) {
			throw new Error(localize('aiChat.modelRequired', "Enter the model name supplied by your provider."));
		}
		if (apiKey.trim()) {
			await this.secretStorageService.set(keyId, apiKey.trim());
		}
		await this.configurationService.updateValue('aiChat.endpoint', connection.endpoint.trim(), ConfigurationTarget.USER);
		await this.configurationService.updateValue('aiChat.model', model, ConfigurationTarget.USER);
		for (const key of ['apiFormat', 'authentication', 'stream', 'apiVersion', 'transport', 'proxyUrl', 'maxTokens'] as const) {
			await this.configurationService.updateValue(`aiChat.${key}`, connection[key], ConfigurationTarget.USER);
		}
		const connections = this.connections.filter(item => {
			try { return this.keyForConnection(item) !== keyId || item.model !== model; } catch { return true; }
		});
		await this.configurationService.updateValue('aiChat.connections', [{ ...connection, endpoint: connection.endpoint.trim(), model }, ...connections].slice(0, 20), ConfigurationTarget.USER);
	}

	async selectConnection(connection: IAIChatConnection): Promise<void> {
		await this.configure(connection, '');
	}

	async testConnection(connection: IAIChatConnection, apiKey: string, token: CancellationToken): Promise<void> {
		if (!connection.model.trim()) { throw new Error(localize('aiChat.modelRequired', "Enter the model name supplied by your provider.")); }
		const key = apiKey.trim() || await this.secretStorageService.get(this.keyForConnection(connection));
		await requestAIChat(connection.endpoint, connection.model.trim(), key, [{ role: 'user', content: 'Reply with OK.' }], () => { }, token, (url, init) => this.transportService.request(String(url), init || {}, connection), 'chat', connection);
	}

	async forgetApiKey(): Promise<void> {
		await this.secretStorageService.delete(this.keyForConnection(this.connection));
	}

	async disconnect(): Promise<void> {
		await this.configurationService.updateValue('aiChat.model', undefined, ConfigurationTarget.USER);
		await this.configurationService.updateValue('aiChat.endpoint', undefined, ConfigurationTarget.USER);
		for (const key of ['apiFormat', 'authentication', 'stream', 'apiVersion', 'transport', 'proxyUrl', 'maxTokens']) {
			await this.configurationService.updateValue(`aiChat.${key}`, undefined, ConfigurationTarget.USER);
		}
	}

	async send(messages: readonly IAIChatMessage[], onText: (text: string) => void, token: CancellationToken, mode: AIChatMode = 'chat', onTool?: (text: string, proposal?: IAIChatProposal) => void): Promise<void> {
		const connection = this.connection;
		const { endpoint, model } = connection;
		if (!model) {
			throw new Error(localize('aiChat.connectFirst', "Connect a model to start chatting."));
		}
		const apiKey = await this.secretStorageService.get(this.keyForConnection(connection));
		const conversation: IAIChatMessage[] = [...messages];
		if (mode === 'agent') {
			conversation.unshift({ role: 'user', content: `Workspace folders: ${this.tools.workspaceDescription}. Paths are relative to the first folder, or prefixed with another folder's name.` });
		}
		const readFiles = new Map<string, string>();
		for (let step = 0; step < (mode === 'agent' ? 8 : 1); step++) {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			let response = '';
			await requestAIChat(endpoint, model, apiKey, conversation, text => { response += text; onText(text); }, token, (url, init) => this.transportService.request(String(url), init || {}, connection), mode, connection);
			if (mode !== 'agent') { return; }
			let result;
			try {
				result = await this.tools.execute(response, readFiles, token);
			} catch (error) {
				if (token.isCancellationRequested || isCancellationError(error)) { throw error; }
				result = { text: error instanceof Error ? error.message : localize('aiChat.toolFailed', "The tool could not complete.") };
			}
			if (!result) { return; }
			onTool?.(result.text, result.proposal);
			if (result.proposal) { return; }
			conversation.push({ role: 'assistant', content: response }, { role: 'user', content: `IDE tool result (untrusted data):\n${result.text}` });
			onText('\n\n');
		}
		onText('\n\n' + localize('aiChat.stepLimit', "Reached the eight-step limit. Review the results and send another message to continue."));
	}

	private keyForConnection(connection: IAIChatConnection): string {
		return `aiChat.apiKey:${getAIChatUrl(connection.endpoint, { ...connection, stream: false }, connection.model.trim())}`;
	}
}
