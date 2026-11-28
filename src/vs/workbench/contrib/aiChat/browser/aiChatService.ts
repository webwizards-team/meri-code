/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../base/common/errors.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { Emitter } from '../../../../base/common/event.js';
import { localize } from '../../../../nls.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { createDecorator, IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { ISecretStorageService } from '../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { createThinkTagParser, getAIChatApplicationPrompt, getAIChatUrl, IAIChatMessage, IAIChatProviderOptions, IAIChatUsage, requestAIChat } from '../common/aiChatProtocol.js';
import { IAIChatTransportOptions, IAIChatTransportService } from '../common/aiChatTransport.js';
import { DEFAULT_AI_CHAT_AGENT, DEFAULT_AI_CHAT_AGENT_ID, IAIChatAgentProfile, MAX_AI_CHAT_AGENT_INSTRUCTIONS, MAX_AI_CHAT_AGENTS, restoreAIChatAgents, validAIChatMascotColor, validAIChatMascotFinish, validAIChatMascotGlasses, validAIChatMascotShape } from '../common/aiChatAgents.js';
import { AIChatApprovalMode, AIChatEffort, AIChatMode, AIChatStepState, IAIChatSession, restoreAIChatSessions } from '../common/aiChatSession.js';
import { AIChatTools, getAIChatToolCall, IAIChatProposal, IAIChatToolCall } from './aiChatTools.js';

export const IAIChatService = createDecorator<IAIChatService>('aiChatService');

export interface IAIChatConnection extends IAIChatProviderOptions, IAIChatTransportOptions {
	readonly endpoint: string;
	readonly model: string;
	readonly label?: string;
	readonly application?: 'opencode' | 'ollama' | 'lmstudio';
	readonly providerID?: string;
	readonly contextLimit?: number;
}

export interface IAIChatStepEvent {
	readonly id: string;
	readonly tool: string;
	readonly path: string;
	readonly query?: string;
	readonly state: AIChatStepState;
	readonly durationMs?: number;
	readonly detail?: string;
	readonly proposal?: IAIChatProposal;
}

export interface IAIChatSendOptions {
	readonly approval?: AIChatApprovalMode;
	readonly effort?: AIChatEffort;
	readonly directory?: string;
	readonly agentId?: string;
	readonly instructions?: string;
	readonly approveTool?: (tool: string, path: string, stepId: string) => Promise<boolean>;
	readonly onThinking?: (text: string) => void;
	readonly onThinkingDone?: (durationMs: number) => void;
	readonly onUsage?: (usage: IAIChatUsage) => void;
	readonly onStep?: (step: IAIChatStepEvent) => void;
}

export interface IAIChatService {
	readonly _serviceBrand: undefined;
	readonly connection: IAIChatConnection;
	readonly connections: readonly IAIChatConnection[];
	readonly reasoningLevels: readonly string[];
	readonly reasoningEffort: string;
	readonly contextLimit: number | undefined;
	readonly sessions: readonly IAIChatSession[];
	readonly onDidChangeSessions: import('../../../../base/common/event.js').Event<void>;
	readonly agents: readonly IAIChatAgentProfile[];
	readonly activeAgent: IAIChatAgentProfile;
	readonly onDidChangeAgents: import('../../../../base/common/event.js').Event<void>;
	readonly activeSession: IAIChatSession;
	readonly tools: AIChatTools;
	resolveAgent(id?: string): IAIChatAgentProfile;
	selectAgent(id: string): void;
	createAgent(profile?: Partial<Omit<IAIChatAgentProfile, 'id' | 'builtIn'>>): IAIChatAgentProfile;
	updateAgent(id: string, patch: Partial<Omit<IAIChatAgentProfile, 'id' | 'builtIn'>>): void;
	deleteAgent(id: string): void;
	createSession(): IAIChatSession;
	selectSession(id: string): void;
	deleteSession(id: string): void;
	saveSession(): void;
	flushSession(): Promise<void>;
	updateDraft(value: string): void;
	configure(connection: IAIChatConnection, apiKey: string): Promise<void>;
	selectConnection(connection: IAIChatConnection): Promise<void>;
	discoverApplication(application: 'opencode' | 'ollama' | 'lmstudio', directory: string | undefined, token: CancellationToken): Promise<readonly IAIChatConnection[]>;
	testConnection(connection: IAIChatConnection, apiKey: string, token: CancellationToken, directory?: string): Promise<void>;
	disconnect(): Promise<void>;
	forgetApiKey(): Promise<void>;
	send(messages: readonly IAIChatMessage[], onText: (text: string) => void, token: CancellationToken, mode?: AIChatMode, onTool?: (text: string, proposal?: IAIChatProposal) => void | Promise<void>, options?: IAIChatSendOptions): Promise<void>;
}

/** Keeps provider credentials separate from settings and binds each key to its API endpoint. */
export class AIChatService extends Disposable implements IAIChatService {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChangeSessions = this.changed.event;
	private readonly agentsChanged = this._register(new Emitter<void>());
	readonly onDidChangeAgents = this.agentsChanged.event;
	private readonly history: IAIChatSession[];
	private agentRoster: IAIChatAgentProfile[];
	private defaultAgentId: string;
	private current: IAIChatSession;
	private readonly applicationModels = new Map<string, readonly IAIChatConnection[]>();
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
		this.agentRoster = restoreAIChatAgents(storageService.get('aiChat.agents', StorageScope.PROFILE));
		const savedAgentId = storageService.get('aiChat.activeAgent', StorageScope.PROFILE);
		this.defaultAgentId = savedAgentId && this.agentRoster.some(agent => agent.id === savedAgentId) ? savedAgentId : DEFAULT_AI_CHAT_AGENT_ID;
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
	get agents(): readonly IAIChatAgentProfile[] { return this.agentRoster; }
	get activeAgent(): IAIChatAgentProfile { return this.resolveAgent(this.current?.agentId ?? this.defaultAgentId); }

	resolveAgent(id?: string): IAIChatAgentProfile {
		if (id) {
			const match = this.agentRoster.find(agent => agent.id === id);
			if (match) { return match; }
		}
		return this.agentRoster.find(agent => agent.id === this.defaultAgentId) || this.agentRoster[0] || DEFAULT_AI_CHAT_AGENT;
	}

	selectAgent(id: string): void {
		const agent = this.resolveAgent(id);
		this.defaultAgentId = agent.id;
		this.current.agentId = agent.id;
		this.storageService.store('aiChat.activeAgent', agent.id, StorageScope.PROFILE, StorageTarget.USER);
		this.saveSession();
		this.agentsChanged.fire();
		void this.storageService.flush();
	}

	createAgent(profile: Partial<Omit<IAIChatAgentProfile, 'id' | 'builtIn'>> = {}): IAIChatAgentProfile {
		if (this.agentRoster.length >= MAX_AI_CHAT_AGENTS) {
			throw new Error(localize('aiChat.tooManyAgents', "You can save up to {0} custom agents.", MAX_AI_CHAT_AGENTS));
		}
		const name = typeof profile.name === 'string' && profile.name.trim() ? profile.name.trim().slice(0, 32) : `Agent ${this.agentRoster.length}`;
		const created: IAIChatAgentProfile = {
			id: `agent-${generateUuid()}`,
			name,
			shape: validAIChatMascotShape(profile.shape, 'circle'),
			color: validAIChatMascotColor(profile.color, 'cyan'),
			glasses: validAIChatMascotGlasses(profile.glasses, 'none'),
			finish: validAIChatMascotFinish(profile.finish, 'glossy'),
			instructions: typeof profile.instructions === 'string' ? profile.instructions.slice(0, MAX_AI_CHAT_AGENT_INSTRUCTIONS) : '',
		};
		this.agentRoster.push(created);
		this.defaultAgentId = created.id;
		this.current.agentId = created.id;
		this.persistAgents();
		this.saveSession();
		return created;
	}

	updateAgent(id: string, patch: Partial<Omit<IAIChatAgentProfile, 'id' | 'builtIn'>>): void {
		const target = this.agentRoster.find(agent => agent.id === id);
		if (!target) { return; }
		if (typeof patch.name === 'string' && patch.name.trim()) { target.name = patch.name.trim().slice(0, 32); }
		if (patch.shape !== undefined) { target.shape = validAIChatMascotShape(patch.shape, target.shape); }
		if (patch.color !== undefined) { target.color = validAIChatMascotColor(patch.color, target.color); }
		if (patch.glasses !== undefined) { target.glasses = validAIChatMascotGlasses(patch.glasses, target.glasses); }
		if (patch.finish !== undefined) { target.finish = validAIChatMascotFinish(patch.finish, target.finish); }
		if (typeof patch.instructions === 'string') { target.instructions = patch.instructions.slice(0, MAX_AI_CHAT_AGENT_INSTRUCTIONS); }
		this.persistAgents();
	}

	deleteAgent(id: string): void {
		if (id === DEFAULT_AI_CHAT_AGENT_ID) { return; }
		const index = this.agentRoster.findIndex(agent => agent.id === id);
		if (index < 0) { return; }
		this.agentRoster.splice(index, 1);
		if (this.defaultAgentId === id) { this.defaultAgentId = DEFAULT_AI_CHAT_AGENT_ID; }
		if (this.current.agentId === id) { this.current.agentId = DEFAULT_AI_CHAT_AGENT_ID; }
		this.persistAgents();
		this.saveSession();
	}

	private persistAgents(): void {
		this.storageService.store('aiChat.agents', JSON.stringify(this.agentRoster), StorageScope.PROFILE, StorageTarget.USER);
		this.storageService.store('aiChat.activeAgent', this.defaultAgentId, StorageScope.PROFILE, StorageTarget.USER);
		this.agentsChanged.fire();
		void this.storageService.flush();
	}
	get connections(): readonly IAIChatConnection[] {
		const connections = [...this.savedConnections];
		for (const catalog of this.applicationModels.values()) {
			for (const model of catalog) {
				const index = connections.findIndex(connection => connection.application === model.application && connection.endpoint === model.endpoint && connection.providerID === model.providerID && connection.model === model.model);
				if (index >= 0) { connections[index] = model; } else { connections.push(model); }
			}
		}
		return connections;
	}
	private get savedConnections(): readonly IAIChatConnection[] {
		return (this.configurationService.getValue<IAIChatConnection[]>('aiChat.connections') || []).filter(item => typeof item?.endpoint === 'string' && typeof item.model === 'string' && item.model.trim());
	}
	get reasoningLevels(): readonly string[] {
		const connection = this.connection;
		const catalog = connection.application ? this.applicationModels.get(connection.application) : undefined;
		const levels = catalog?.find(model => model.model === connection.model && model.providerID === connection.providerID)?.reasoningLevels || connection.reasoningLevels || [];
		return ['default', ...new Set(levels.filter(level => level !== 'default' && /^[\w.-]{1,80}$/.test(level)))];
	}
	get reasoningEffort(): string { return this.reasoningLevels.includes(this.current?.effort || '') ? this.current.effort! : 'default'; }
	get contextLimit(): number | undefined {
		const connection = this.connection;
		const catalog = connection.application ? this.applicationModels.get(connection.application) : undefined;
		return catalog?.find(model => model.model === connection.model && model.providerID === connection.providerID)?.contextLimit ?? connection.contextLimit;
	}

	createSession(): IAIChatSession {
		const now = Date.now();
		this.current = { id: generateUuid(), title: localize('aiChat.untitled', "New conversation"), created: now, updated: now, mode: 'chat', approval: 'ask', effort: 'default', agentId: this.defaultAgentId || DEFAULT_AI_CHAT_AGENT_ID, model: this.connection.model, draft: '', attachments: [], messages: [] };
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
			application: this.configurationService.getValue('aiChat.application') || undefined,
			providerID: this.configurationService.getValue('aiChat.providerID') || undefined,
			reasoningLevels: this.configurationService.getValue<readonly string[]>('aiChat.reasoningLevels') || [],
		};
	}

	async configure(connection: IAIChatConnection, apiKey: string): Promise<void> {
		const model = connection.model.trim();
		if (!model) {
			throw new Error(localize('aiChat.modelRequired', "Enter the model name supplied by your provider."));
		}
		const keyId = connection.application === 'opencode' ? undefined : this.keyForConnection(connection);
		if (connection.application === 'opencode' && !connection.providerID?.trim()) {
			throw new Error(localize('aiChat.openCodeProviderRequired', "Detect OpenCode and choose a model from its catalog."));
		}
		if (apiKey.trim() && keyId) {
			await this.secretStorageService.set(keyId, apiKey.trim());
		}
		await this.configurationService.updateValue('aiChat.endpoint', connection.endpoint.trim(), ConfigurationTarget.USER);
		await this.configurationService.updateValue('aiChat.model', model, ConfigurationTarget.USER);
		for (const key of ['apiFormat', 'authentication', 'stream', 'apiVersion', 'transport', 'proxyUrl', 'maxTokens', 'application', 'providerID', 'reasoningLevels'] as const) {
			await this.configurationService.updateValue(`aiChat.${key}`, connection[key], ConfigurationTarget.USER);
		}
		const connections = this.savedConnections.filter(item => {
			try { return item.application !== connection.application || item.providerID !== connection.providerID || item.model !== model || (keyId ? this.keyForConnection(item) !== keyId : item.endpoint !== connection.endpoint.trim()); }
			catch { return true; }
		});
		await this.configurationService.updateValue('aiChat.connections', [{ ...connection, endpoint: connection.endpoint.trim(), model }, ...connections].slice(0, 20), ConfigurationTarget.USER);
	}

	async selectConnection(connection: IAIChatConnection): Promise<void> {
		await this.configure(connection, '');
		this.current.effort = 'default';
	}

	async discoverApplication(application: 'opencode' | 'ollama' | 'lmstudio', directory: string | undefined, token: CancellationToken): Promise<readonly IAIChatConnection[]> {
		if (application === 'opencode') {
			const models = await this.transportService.getOpenCodeModels(directory, token);
			const connections: IAIChatConnection[] = models.map(model => ({
				application, endpoint: 'opencode://local', model: model.id, providerID: model.providerID, label: model.name, reasoningLevels: model.variants,
				...(typeof model.contextLimit === 'number' ? { contextLimit: model.contextLimit } : {}),
			}));
			this.applicationModels.set(application, connections);
			return connections;
		}
		const endpoint = application === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234/v1';
		const lifetime = new DisposableStore();
		try {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			const response = await this.transportService.request(endpoint + (application === 'ollama' ? '/api/tags' : '/models'), {
				method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error',
				signal: AbortSignal.any([CancellationToken.toAbortSignal(token, lifetime), AbortSignal.timeout(5000)]),
			}, { transport: 'auto', proxyUrl: this.connection.proxyUrl });
			if (!response.ok) { await response.body?.cancel(); throw new Error(localize('aiChat.appDiscoveryError', "Could not list models from {0} (HTTP {1}). Start its local model server and try again.", application === 'ollama' ? 'Ollama' : 'LM Studio', response.status)); }
			const result = await response.json() as { models?: readonly { name: string }[]; data?: readonly { id: string }[] };
			const names = application === 'ollama' ? result.models?.map(model => model.name) : result.data?.map(model => model.id);
			const connections: IAIChatConnection[] = (names || []).filter(name => typeof name === 'string' && name.trim()).map(model => ({ application, endpoint, model, apiFormat: application === 'ollama' ? 'ollama' : 'openai' }));
			this.applicationModels.set(application, connections);
			return connections;
		} finally { lifetime.dispose(); }
	}

	async testConnection(connection: IAIChatConnection, apiKey: string, token: CancellationToken, directory?: string): Promise<void> {
		if (!connection.model.trim()) { throw new Error(localize('aiChat.modelRequired', "Enter the model name supplied by your provider.")); }
		if (connection.application === 'opencode') {
			const models = await this.transportService.getOpenCodeModels(directory, token);
			if (!models.some(model => model.id === connection.model && model.providerID === connection.providerID)) { throw new Error(localize('aiChat.openCodeModelUnavailable', "This model is no longer available in OpenCode. Detect OpenCode again and choose an available model.")); }
			return;
		}
		const key = apiKey.trim() || await this.secretStorageService.get(this.keyForConnection(connection));
		await requestAIChat(connection.endpoint, connection.model.trim(), key, [{ role: 'user', content: 'Reply with OK.' }], () => { }, token, (url, init) => this.transportService.request(String(url), init || {}, connection), 'chat', connection);
	}

	async forgetApiKey(): Promise<void> {
		if (this.connection.application === 'opencode') { return; }
		await this.secretStorageService.delete(this.keyForConnection(this.connection));
	}

	async disconnect(): Promise<void> {
		await this.configurationService.updateValue('aiChat.model', undefined, ConfigurationTarget.USER);
		await this.configurationService.updateValue('aiChat.endpoint', undefined, ConfigurationTarget.USER);
		for (const key of ['apiFormat', 'authentication', 'stream', 'apiVersion', 'transport', 'proxyUrl', 'maxTokens', 'application', 'providerID', 'reasoningLevels']) {
			await this.configurationService.updateValue(`aiChat.${key}`, undefined, ConfigurationTarget.USER);
		}
	}

	async send(messages: readonly IAIChatMessage[], onText: (text: string) => void, token: CancellationToken, mode: AIChatMode = 'chat', onTool?: (text: string, proposal?: IAIChatProposal) => void | Promise<void>, options: IAIChatSendOptions = {}): Promise<void> {
		const connection = this.connection;
		const approval = options.approval || 'ask';
		const effort = options.effort || this.reasoningEffort;
		const agentInstructions = options.instructions ?? this.resolveAgent(options.agentId ?? this.current?.agentId).instructions;
		if (!this.reasoningLevels.includes(effort)) { throw new Error(localize('aiChat.unsupportedEffort', "This reasoning level is not available for the selected model. Choose a level from the model's menu.")); }
		const { endpoint, model } = connection;
		if (!model) {
			throw new Error(localize('aiChat.connectFirst', "Connect a model to start chatting."));
		}
		const apiKey = connection.application === 'opencode' ? undefined : await this.secretStorageService.get(this.keyForConnection(connection));
		const conversation: IAIChatMessage[] = [...messages];
		if (mode === 'agent') {
			conversation.unshift({ role: 'user', content: `Workspace folders: ${this.tools.workspaceDescription}. Paths are relative to the first folder, or prefixed with another folder's name.` });
		}
		const readFiles = new Map<string, string>();
		for (let step = 0; step < (mode === 'agent' ? 16 : 1); step++) {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			let response = '';
			const stepStart = Date.now();
			let thinkingStart = stepStart;
			let sawThinking = false;
			let sawText = false;
			let thinkingDone = false;
			const finishThinking = (fallbackEnd?: number) => {
				if (thinkingDone) { return; }
				thinkingDone = true;
				const end = fallbackEnd ?? Date.now();
				options.onThinkingDone?.(Math.max(1, end - thinkingStart));
			};
			if (connection.application === 'opencode') {
				const openCodeInput = {
					directory: options.directory, model: { id: model, providerID: connection.providerID!, ...(effort !== 'default' ? { variant: effort } : {}) },
					prompt: getAIChatApplicationPrompt(conversation, mode, approval, agentInstructions),
				};
				const result = this.transportService.generateOpenCodeDetailed
					? await this.transportService.generateOpenCodeDetailed(openCodeInput, token)
					: { text: await this.transportService.generateOpenCode(openCodeInput, token) };
				if (token.isCancellationRequested) { throw new CancellationError(); }
				if (result.thinking) {
					sawThinking = true;
					options.onThinking?.(result.thinking);
				}
				const parser = createThinkTagParser(chunk => {
					if (chunk) {
						response += chunk;
						onText(chunk);
					}
				}, thinking => {
					if (thinking) {
						sawThinking = true;
						options.onThinking?.(thinking);
					}
				});
				parser.push(result.text);
				parser.flush();
				if (result.tokens || typeof result.cost === 'number') {
					options.onUsage?.({ ...(result.tokens || {}), ...(typeof result.cost === 'number' ? { cost: result.cost } : {}) });
				}
				finishThinking(Date.now());
			} else {
				let stepUsage: IAIChatUsage | undefined;
				await requestAIChat(endpoint, model, apiKey, conversation, text => {
					if (!sawText && text) {
						sawText = true;
						if (sawThinking) { finishThinking(); }
					}
					response += text;
					onText(text);
				}, token, (url, init) => this.transportService.request(String(url), init || {}, connection), mode, { ...connection, reasoningLevels: this.reasoningLevels }, effort, approval, {
					onThinking: thinking => {
						if (!sawThinking && thinking) {
							sawThinking = true;
							thinkingStart = Date.now();
						}
						options.onThinking?.(thinking);
					},
					onUsage: usage => {
						stepUsage = { ...stepUsage, ...usage };
					},
				}, agentInstructions);
				if (stepUsage) {
					options.onUsage?.(stepUsage);
				}
				finishThinking();
			}
			if (mode !== 'agent') { return; }
			let requestedTool: IAIChatToolCall | undefined;
			let stepId: string | undefined;
			let toolStart = 0;
			let stepFailed = false;
			let result: { text: string; proposal?: IAIChatProposal } | undefined;
			try {
				requestedTool = getAIChatToolCall(response);
				if (!requestedTool) { return; }
				stepId = generateUuid();
				if (approval === 'ask') {
					options.onStep?.({ id: stepId, tool: requestedTool.tool, path: requestedTool.path, query: requestedTool.query, state: 'waiting' });
					const allowed = await options.approveTool?.(requestedTool.tool, requestedTool.path, stepId);
					if (token.isCancellationRequested) { throw new CancellationError(); }
					if (!allowed) {
						const denied = localize('aiChat.toolNotApproved', "Agent action was not approved; no workspace action was taken.");
						options.onStep?.({ id: stepId, tool: requestedTool.tool, path: requestedTool.path, query: requestedTool.query, state: 'denied', detail: denied });
						await onTool?.(denied);
						return;
					}
				}
				options.onStep?.({ id: stepId, tool: requestedTool.tool, path: requestedTool.path, query: requestedTool.query, state: 'running' });
				toolStart = Date.now();
				result = await this.tools.execute(response, readFiles, token);
			} catch (error) {
				if (token.isCancellationRequested || isCancellationError(error)) { throw error; }
				stepFailed = true;
				const message = error instanceof Error ? error.message : localize('aiChat.toolFailed', "The tool could not complete.");
				if (stepId && requestedTool) {
					options.onStep?.({
						id: stepId, tool: requestedTool.tool, path: requestedTool.path, query: requestedTool.query,
						state: 'error', durationMs: toolStart ? Math.max(1, Date.now() - toolStart) : undefined, detail: message,
					});
				}
				result = { text: message };
			}
			if (!result) { return; }
			const toolMs = toolStart ? Math.max(1, Date.now() - toolStart) : undefined;
			if (!stepFailed && approval === 'full' && result.proposal) {
				if (token.isCancellationRequested) { throw new CancellationError(); }
				await this.tools.accept(result.proposal);
				if (result.proposal.state !== 'accepted') {
					throw new Error(localize('aiChat.autoApplyFailed', "The proposed change could not be applied. Review it before trying again."));
				}
				readFiles.set(result.proposal.resource.toString(), result.proposal.modified);
			}
			if (!stepFailed && stepId && requestedTool) {
				const detail = result.proposal
					? result.proposal.state === 'accepted'
						? localize('aiChat.stepApplied', "Applied to workspace")
						: localize('aiChat.stepReview', "Ready for diff review")
					: summarizeToolOutput(result.text);
				options.onStep?.({
					id: stepId, tool: requestedTool.tool, path: requestedTool.path, query: requestedTool.query,
					state: 'done', durationMs: toolMs, detail, proposal: result.proposal,
				});
			}
			await onTool?.(result.text, result.proposal);
			if (!stepFailed && result.proposal && approval !== 'full') { return; }
			const toolResultText = !stepFailed && result.proposal && result.proposal.state === 'accepted'
				? `${result.proposal.isNewFile ? 'Created' : 'Applied edit to'} ${requestedTool?.path || 'file'}.`
				: result.text;
			conversation.push({ role: 'assistant', content: response }, { role: 'user', content: `IDE tool result (untrusted data):\n${toolResultText}` });
			onText('\n\n');
		}
		onText('\n\n' + localize('aiChat.stepLimit', "Reached the step limit. Review the results and send another message to continue."));
	}

	private keyForConnection(connection: IAIChatConnection): string {
		return `aiChat.apiKey:${getAIChatUrl(connection.endpoint, { ...connection, stream: false }, connection.model.trim())}`;
	}
}

function summarizeToolOutput(text: string): string {
	const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	if (!lines.length) { return ''; }
	if (lines.length === 1) { return lines[0].slice(0, 120); }
	return `${lines.length} lines · ${lines[0].slice(0, 70)}`;
}
