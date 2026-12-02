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
import { AIChatApprovalMode, AIChatEffort, AIChatMode, AIChatStepState, findAIChatToolBlock, formatAIChatQuestionResult, IAIChatAttachment, IAIChatQuestionPrompt, IAIChatSession, IAIChatTaskItem, normalizeAIChatQuestionPrompt, parsePlanChecklistItems, restoreAIChatSessions, stripAIChatToolBlocks } from '../common/aiChatSession.js';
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
	readonly dualModel?: boolean;
	readonly resumeAgent?: boolean;
	readonly initialChecklist?: readonly IAIChatTaskItem[];
	readonly plannerConnection?: IAIChatConnection;
	readonly workerConnection?: IAIChatConnection;
	readonly approveTool?: (tool: string, path: string, stepId: string) => Promise<boolean>;
	readonly askQuestions?: (prompt: IAIChatQuestionPrompt, token: CancellationToken) => Promise<IAIChatQuestionPrompt>;
	readonly onInspectFile?: (path: string, token: CancellationToken) => Promise<void> | void;
	readonly beforeAcceptProposal?: (proposal: IAIChatProposal, token: CancellationToken) => Promise<void> | void;
	readonly afterAcceptProposal?: (proposal: IAIChatProposal, token: CancellationToken) => Promise<void> | void;
	readonly onThinking?: (text: string) => void;
	readonly onThinkingDone?: (durationMs: number) => void;
	readonly onPlan?: (text: string) => void;
	readonly onPlanDone?: (durationMs: number) => void;
	readonly onChecklist?: (steps: readonly IAIChatTaskItem[]) => void;
	readonly onPhaseChange?: (phase: 'planning' | 'executing', model: string) => void;
	readonly onUsage?: (usage: IAIChatUsage) => void;
	readonly onStep?: (step: IAIChatStepEvent) => void;
}

export interface IAIChatService {
	readonly _serviceBrand: undefined;
	readonly connection: IAIChatConnection;
	readonly connections: readonly IAIChatConnection[];
	readonly dualModelEnabled: boolean;
	readonly plannerConnection: IAIChatConnection;
	readonly workerConnection: IAIChatConnection;
	readonly reasoningLevels: readonly string[];
	readonly reasoningEffort: string;
	readonly contextLimit: number | undefined;
	readonly sessions: readonly IAIChatSession[];
	readonly onDidChangeSessions: import('../../../../base/common/event.js').Event<void>;
	readonly onDidRequestAttachment: import('../../../../base/common/event.js').Event<IAIChatAttachment>;
	readonly onDidRemoveSessionAttachment: import('../../../../base/common/event.js').Event<IAIChatAttachment>;
	readonly onDidSendSessionAttachments: import('../../../../base/common/event.js').Event<readonly IAIChatAttachment[]>;
	readonly agents: readonly IAIChatAgentProfile[];
	readonly activeAgent: IAIChatAgentProfile;
	readonly onDidChangeAgents: import('../../../../base/common/event.js').Event<void>;
	readonly activeSession: IAIChatSession;
	readonly tools: AIChatTools;
	reasoningLevelsFor(connection?: IAIChatConnection): readonly string[];
	setDualModelEnabled(enabled: boolean): Promise<void>;
	selectRoleConnection(role: 'planner' | 'worker', connection: IAIChatConnection): Promise<void>;
	resolveAgent(id?: string): IAIChatAgentProfile;
	selectAgent(id: string): void;
	createAgent(profile?: Partial<Omit<IAIChatAgentProfile, 'id' | 'builtIn'>>): IAIChatAgentProfile;
	updateAgent(id: string, patch: Partial<Omit<IAIChatAgentProfile, 'id' | 'builtIn'>>): void;
	deleteAgent(id: string): void;
	createSession(): IAIChatSession;
	selectSession(id: string): void;
	deleteSession(id: string): void;
	enqueueExternalAttachment(attachment: IAIChatAttachment): void;
	consumePendingExternalAttachments(): IAIChatAttachment[];
	notifyAttachmentRemoved(attachment: IAIChatAttachment): void;
	notifyAttachmentsSent(attachments: readonly IAIChatAttachment[]): void;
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

/** Returns whether two connection descriptors refer to the same provider/model target. */
export function connectionsMatch(a: IAIChatConnection | undefined, b: IAIChatConnection | undefined): boolean {
	if (!a || !b) { return false; }
	return a.model === b.model && a.endpoint === b.endpoint && a.providerID === b.providerID && a.application === b.application;
}

/** Keeps provider credentials separate from settings and binds each key to its API endpoint. */
export class AIChatService extends Disposable implements IAIChatService {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChangeSessions = this.changed.event;
	private readonly attachmentRequested = this._register(new Emitter<IAIChatAttachment>());
	readonly onDidRequestAttachment = this.attachmentRequested.event;
	private readonly attachmentRemoved = this._register(new Emitter<IAIChatAttachment>());
	readonly onDidRemoveSessionAttachment = this.attachmentRemoved.event;
	private readonly attachmentsSent = this._register(new Emitter<readonly IAIChatAttachment[]>());
	readonly onDidSendSessionAttachments = this.attachmentsSent.event;
	private readonly agentsChanged = this._register(new Emitter<void>());
	readonly onDidChangeAgents = this.agentsChanged.event;
	private readonly pendingExternalAttachments: IAIChatAttachment[] = [];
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

	enqueueExternalAttachment(attachment: IAIChatAttachment): void {
		const idx = this.pendingExternalAttachments.findIndex(item => item.uri === attachment.uri && item.elementId === attachment.elementId);
		if (idx >= 0) {
			this.pendingExternalAttachments[idx] = attachment;
		} else {
			if (this.pendingExternalAttachments.length >= 8) {
				this.pendingExternalAttachments.shift();
			}
			this.pendingExternalAttachments.push(attachment);
		}
		this.attachmentRequested.fire(attachment);
	}

	consumePendingExternalAttachments(): IAIChatAttachment[] {
		if (!this.pendingExternalAttachments.length) {
			return [];
		}
		return this.pendingExternalAttachments.splice(0, this.pendingExternalAttachments.length);
	}

	notifyAttachmentRemoved(attachment: IAIChatAttachment): void {
		this.attachmentRemoved.fire(attachment);
	}

	notifyAttachmentsSent(attachments: readonly IAIChatAttachment[]): void {
		if (attachments.length) {
			this.attachmentsSent.fire(attachments);
		}
	}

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
		return this.reasoningLevelsFor(this.dualModelEnabled && this.current?.mode === 'agent' ? this.plannerConnection : this.connection);
	}
	reasoningLevelsFor(connection: IAIChatConnection = this.connection): readonly string[] {
		const catalog = connection.application ? this.applicationModels.get(connection.application) : undefined;
		const levels = catalog?.find(model => model.model === connection.model && model.providerID === connection.providerID)?.reasoningLevels || connection.reasoningLevels || [];
		return ['default', ...new Set(levels.filter(level => level !== 'default' && /^[\w.-]{1,80}$/.test(level)))];
	}
	get reasoningEffort(): string { return this.reasoningLevels.includes(this.current?.effort || '') ? this.current.effort! : 'default'; }
	get contextLimit(): number | undefined {
		const connection = this.dualModelEnabled && this.current?.mode === 'agent' ? this.plannerConnection : this.connection;
		const catalog = connection.application ? this.applicationModels.get(connection.application) : undefined;
		return catalog?.find(model => model.model === connection.model && model.providerID === connection.providerID)?.contextLimit ?? connection.contextLimit;
	}
	get dualModelEnabled(): boolean {
		return this.configurationService.getValue<boolean>('aiChat.dualModelEnabled') === true;
	}
	get plannerConnection(): IAIChatConnection {
		return this.resolveRoleConnection('aiChat.plannerConnection');
	}
	get workerConnection(): IAIChatConnection {
		return this.resolveRoleConnection('aiChat.workerConnection');
	}
	private resolveRoleConnection(settingKey: 'aiChat.plannerConnection' | 'aiChat.workerConnection'): IAIChatConnection {
		const saved = this.configurationService.getValue<Partial<IAIChatConnection> | undefined>(settingKey);
		const model = typeof saved?.model === 'string' ? saved.model.trim() : '';
		const endpoint = typeof saved?.endpoint === 'string' ? saved.endpoint.trim() : '';
		if (!model || !endpoint) {
			return this.connection;
		}
		const normalized: IAIChatConnection = {
			...saved,
			endpoint,
			model,
			apiFormat: saved?.apiFormat || 'auto',
			authentication: saved?.authentication || 'auto',
			stream: saved?.stream !== false,
			transport: saved?.transport || 'auto',
			reasoningLevels: saved?.reasoningLevels || [],
		};
		return this.connections.find(item => connectionsMatch(item, normalized)) || normalized;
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

	private normalizeConnection(connection: IAIChatConnection): IAIChatConnection {
		const model = connection.model.trim();
		if (!model) {
			throw new Error(localize('aiChat.modelRequired', "Enter the model name supplied by your provider."));
		}
		if (connection.application === 'opencode' && !connection.providerID?.trim()) {
			throw new Error(localize('aiChat.openCodeProviderRequired', "Detect OpenCode and choose a model from its catalog."));
		}
		return { ...connection, endpoint: connection.endpoint.trim(), model };
	}

	private async upsertSavedConnection(normalized: IAIChatConnection): Promise<void> {
		const keyId = normalized.application === 'opencode' ? undefined : this.keyForConnection(normalized);
		const connections = this.savedConnections.filter(item => {
			try { return item.application !== normalized.application || item.providerID !== normalized.providerID || item.model !== normalized.model || (keyId ? this.keyForConnection(item) !== keyId : item.endpoint !== normalized.endpoint); }
			catch { return true; }
		});
		await this.configurationService.updateValue('aiChat.connections', [normalized, ...connections].slice(0, 20), ConfigurationTarget.USER);
	}

	async configure(connection: IAIChatConnection, apiKey: string): Promise<void> {
		const normalized = this.normalizeConnection(connection);
		const keyId = normalized.application === 'opencode' ? undefined : this.keyForConnection(normalized);
		if (apiKey.trim() && keyId) {
			await this.secretStorageService.set(keyId, apiKey.trim());
		}
		await this.configurationService.updateValue('aiChat.endpoint', normalized.endpoint, ConfigurationTarget.USER);
		await this.configurationService.updateValue('aiChat.model', normalized.model, ConfigurationTarget.USER);
		for (const key of ['apiFormat', 'authentication', 'stream', 'apiVersion', 'transport', 'proxyUrl', 'maxTokens', 'application', 'providerID', 'reasoningLevels'] as const) {
			await this.configurationService.updateValue(`aiChat.${key}`, normalized[key], ConfigurationTarget.USER);
		}
		await this.upsertSavedConnection(normalized);
	}

	async selectConnection(connection: IAIChatConnection): Promise<void> {
		await this.configure(connection, '');
		this.current.effort = 'default';
	}

	async setDualModelEnabled(enabled: boolean): Promise<void> {
		await this.configurationService.updateValue('aiChat.dualModelEnabled', Boolean(enabled), ConfigurationTarget.USER);
		if (!this.reasoningLevels.includes(this.current?.effort || '')) {
			this.current.effort = 'default';
		}
		this.changed.fire();
	}

	async selectRoleConnection(role: 'planner' | 'worker', connection: IAIChatConnection): Promise<void> {
		const normalized = this.normalizeConnection(connection);
		const settingKey = role === 'planner' ? 'aiChat.plannerConnection' : 'aiChat.workerConnection';
		await this.configurationService.updateValue(settingKey, normalized, ConfigurationTarget.USER);
		await this.upsertSavedConnection(normalized);
		if (role === 'planner' && !this.reasoningLevelsFor(normalized).includes(this.current?.effort || '')) {
			this.current.effort = 'default';
		}
		this.changed.fire();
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
		await this.configurationService.updateValue('aiChat.dualModelEnabled', false, ConfigurationTarget.USER);
		for (const key of ['apiFormat', 'authentication', 'stream', 'apiVersion', 'transport', 'proxyUrl', 'maxTokens', 'application', 'providerID', 'reasoningLevels', 'plannerConnection', 'workerConnection']) {
			await this.configurationService.updateValue(`aiChat.${key}`, undefined, ConfigurationTarget.USER);
		}
	}

	async send(messages: readonly IAIChatMessage[], onText: (text: string) => void, token: CancellationToken, mode: AIChatMode = 'chat', onTool?: (text: string, proposal?: IAIChatProposal) => void | Promise<void>, options: IAIChatSendOptions = {}): Promise<void> {
		const approval = options.approval || 'ask';
		const effort = options.effort || this.reasoningEffort;
		const agentInstructions = options.instructions ?? this.resolveAgent(options.agentId ?? this.current?.agentId).instructions;
		const useDualModel = mode === 'agent' && (options.dualModel ?? this.dualModelEnabled);
		const conversation: IAIChatMessage[] = [...messages];
		if (mode === 'agent') {
			conversation.unshift({ role: 'user', content: `Workspace folders: ${this.tools.workspaceDescription}. Paths are relative to the first folder, or prefixed with another folder's name.` });
		}

		if (!useDualModel) {
			const connection = this.connection;
			if (!connection.model) {
				throw new Error(localize('aiChat.connectFirst', "Connect a model to start chatting."));
			}
			if (!this.reasoningLevelsFor(connection).includes(effort)) {
				throw new Error(localize('aiChat.unsupportedEffort', "This reasoning level is not available for the selected model. Choose a level from the model's menu."));
			}
			const apiKey = connection.application === 'opencode' ? undefined : await this.secretStorageService.get(this.keyForConnection(connection));
			if (mode !== 'agent') {
				const reply = await this.runModelPass(connection, apiKey, conversation, mode, effort, approval, agentInstructions, onText, token, options);
				if (!reply.trim()) {
					throw new Error(localize('aiChat.emptyReasoningOnly', "The model finished thinking without returning a response. Try again, reduce reasoning effort, or switch to another model."));
				}
				return;
			}
			await this.runAgentLoop(connection, apiKey, conversation, effort, approval, agentInstructions, onText, token, onTool, options, options.initialChecklist || []);
			return;
		}

		const planner = options.plannerConnection || this.plannerConnection;
		const worker = options.workerConnection || this.workerConnection;
		if (!planner.model || !worker.model) {
			throw new Error(localize('aiChat.connectFirst', "Connect a model to start chatting."));
		}
		if (options.resumeAgent) {
			const workerApiKey = worker.application === 'opencode' ? undefined : await this.secretStorageService.get(this.keyForConnection(worker));
			options.onPhaseChange?.('executing', worker.model);
			await this.runAgentLoop(worker, workerApiKey, conversation, 'default', approval, agentInstructions, onText, token, onTool, options, options.initialChecklist || []);
			return;
		}
		if (!this.reasoningLevelsFor(planner).includes(effort)) {
			throw new Error(localize('aiChat.unsupportedEffort', "This reasoning level is not available for the selected model. Choose a level from the model's menu."));
		}
		const [plannerApiKey, workerApiKey] = await Promise.all([
			planner.application === 'opencode' ? Promise.resolve(undefined) : this.secretStorageService.get(this.keyForConnection(planner)),
			worker.application === 'opencode' ? Promise.resolve(undefined) : this.secretStorageService.get(this.keyForConnection(worker)),
		]);

		// Phase 1: Planner analyzes the request and outputs an actionable blueprint for the Worker.
		const plannerStepId = generateUuid();
		options.onPhaseChange?.('planning', planner.model);
		options.onStep?.({ id: plannerStepId, tool: 'plan', path: planner.model, state: 'running' });
		const planStarted = Date.now();
		let planText = '';
		const plannerInstructions = [DUAL_MODEL_PLANNER_INSTRUCTIONS, agentInstructions].filter(Boolean).join('\n\n');
		try {
			await this.runModelPass(planner, plannerApiKey, conversation, 'plan', effort, approval, plannerInstructions, chunk => {
				planText += chunk;
				options.onPlan?.(chunk);
			}, token, options);
		} catch (error) {
			if (!token.isCancellationRequested && !isCancellationError(error)) {
				options.onStep?.({
					id: plannerStepId, tool: 'plan', path: planner.model, state: 'error',
					durationMs: Math.max(1, Date.now() - planStarted),
					detail: error instanceof Error ? error.message : localize('aiChat.plannerFailed', "Planner failed."),
				});
			}
			throw error;
		}
		const planDuration = Math.max(1, Date.now() - planStarted);
		options.onPlanDone?.(planDuration);
		options.onStep?.({
			id: plannerStepId, tool: 'plan', path: planner.model, state: 'done',
			durationMs: planDuration,
			detail: localize('aiChat.planReadyForWorker', "Executing with {0}", worker.model),
		});

		const initialChecklist = parsePlanChecklistItems(planText).map((item, idx) => ({
			title: item.title,
			status: (idx === 0 ? 'in_progress' : 'pending') as IAIChatTaskItem['status'],
		}));
		if (initialChecklist.length) {
			options.onChecklist?.(initialChecklist);
		}

		// Phase 2: Worker executes the blueprint step-by-step using workspace tools.
		const workerConversation: IAIChatMessage[] = [
			...conversation,
			{
				role: 'user',
				content: `Coordinator plan (prepared by ${planner.model}):\n${planText}\n\nExecute this plan carefully using your IDE workspace tools. Read existing non-empty files before modifying them, keep your task progress updated with plan_tasks when steps change, verify diagnostics or open live browser previews when appropriate, and concisely summarize what was checked and changed.`,
			},
		];
		options.onPhaseChange?.('executing', worker.model);
		await this.runAgentLoop(worker, workerApiKey, workerConversation, 'default', approval, agentInstructions, onText, token, onTool, options, initialChecklist);
	}

	private async runModelPass(
		connection: IAIChatConnection,
		apiKey: string | undefined,
		conversation: readonly IAIChatMessage[],
		callMode: AIChatMode,
		effort: AIChatEffort,
		approval: AIChatApprovalMode,
		instructions: string,
		onText: (text: string) => void,
		token: CancellationToken,
		options: IAIChatSendOptions,
	): Promise<string> {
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
				directory: options.directory,
				model: { id: connection.model, providerID: connection.providerID!, ...(effort !== 'default' ? { variant: effort } : {}) },
				prompt: getAIChatApplicationPrompt(conversation, callMode, approval, instructions),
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
			await requestAIChat(connection.endpoint, connection.model, apiKey, conversation, text => {
				if (!sawText && text) {
					sawText = true;
					if (sawThinking) { finishThinking(); }
				}
				response += text;
				onText(text);
			}, token, (url, init) => this.transportService.request(String(url), init || {}, connection), callMode, { ...connection, reasoningLevels: this.reasoningLevelsFor(connection) }, effort, approval, {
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
			}, instructions);
			if (stepUsage) {
				options.onUsage?.(stepUsage);
			}
			finishThinking();
		}
		return response;
	}

	private async runAgentLoop(
		connection: IAIChatConnection,
		apiKey: string | undefined,
		conversation: IAIChatMessage[],
		effort: AIChatEffort,
		approval: AIChatApprovalMode,
		agentInstructions: string,
		onText: (text: string) => void,
		token: CancellationToken,
		onTool: ((text: string, proposal?: IAIChatProposal) => void | Promise<void>) | undefined,
		options: IAIChatSendOptions,
		initialChecklist: readonly IAIChatTaskItem[] = [],
	): Promise<void> {
		const readFiles = new Map<string, string>();
		let activeChecklist: IAIChatTaskItem[] = [...initialChecklist];
		let emptyRetries = 0;
		for (let step = 0; step < 16; step++) {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			const response = await this.runModelPass(connection, apiKey, conversation, 'agent', effort, approval, agentInstructions, onText, token, options);
			let requestedTool: IAIChatToolCall | undefined;
			let stepId: string | undefined;
			let toolStart = 0;
			let stepFailed = false;
			let result: { text: string; proposal?: IAIChatProposal; checklist?: readonly IAIChatTaskItem[] } | undefined;
			const trimmedResponse = response.trim();
			if (!trimmedResponse) {
				if (emptyRetries < 1) {
					emptyRetries++;
					conversation.push({
						role: 'user',
						content: 'Your previous turn produced only internal reasoning or empty output with no visible answer or tool call. Emit ONE complete ```ide-tool\n{...}\n``` JSON action right now (for example plan_tasks, list_files, write_file, propose_edit, or open_preview), or give a concise final answer.',
					});
					continue;
				}
				throw new Error(localize('aiChat.emptyReasoningAgent', "The model stopped after thinking without returning a response or tool action. Try again, reduce reasoning effort, or switch to another model."));
			}
			const toolBlock = findAIChatToolBlock(response);
			if (toolBlock && !toolBlock.complete) {
				if (emptyRetries < 1) {
					emptyRetries++;
					conversation.push({
						role: 'user',
						content: 'Your previous ```ide-tool block was incomplete or not closed properly. Output ONE complete valid ```ide-tool\n{...}\n``` JSON block right now.',
					});
					continue;
				}
				throw new Error(localize('aiChat.incompleteToolAgent', "The model stopped before completing its tool request. Try again or switch to another model."));
			}
			try {
				requestedTool = getAIChatToolCall(response);
				if (!requestedTool) {
					if (activeChecklist.some(item => item.status === 'in_progress')) {
						activeChecklist = activeChecklist.map(item => item.status === 'in_progress' ? { title: item.title, status: 'done' } : item);
						options.onChecklist?.(activeChecklist);
					}
					return;
				}
				emptyRetries = 0;
				if (requestedTool.tool === 'plan_tasks') {
					result = await this.tools.execute(response, readFiles, token);
					if (result?.checklist?.length) {
						activeChecklist = [...result.checklist];
						options.onChecklist?.(activeChecklist);
						conversation.push({ role: 'assistant', content: response }, { role: 'user', content: `IDE tool result (untrusted data):\n${result.text}` });
						if (stripAIChatToolBlocks(response).trim()) {
							onText('\n\n');
						}
						continue;
					}
				}
				if (requestedTool.tool === 'ask_question') {
					stepId = generateUuid();
					const prompt = normalizeAIChatQuestionPrompt(
						requestedTool.questions,
						requestedTool.title,
						requestedTool.question,
						requestedTool.options,
						requestedTool.multiSelect,
						stepId,
					);
					if (!prompt) {
						throw new Error(localize('aiChat.invalidAskQuestion', "ask_question requires at least one valid question."));
					}
					if (!options.askQuestions) {
						throw new Error(localize('aiChat.askQuestionUnavailable', "Interactive questions are unavailable in this context."));
					}
					const stepPath = prompt.questions[0]?.question.slice(0, 80) || '.';
					options.onStep?.({ id: stepId, tool: requestedTool.tool, path: stepPath, state: 'waiting' });
					toolStart = Date.now();
					const answeredPrompt = await options.askQuestions(prompt, token);
					if (token.isCancellationRequested) { throw new CancellationError(); }
					const answerText = formatAIChatQuestionResult(answeredPrompt);
					options.onStep?.({
						id: stepId, tool: requestedTool.tool, path: stepPath,
						state: 'done', durationMs: Math.max(1, Date.now() - toolStart), detail: summarizeToolOutput(answerText),
					});
					conversation.push({ role: 'assistant', content: response }, { role: 'user', content: `IDE tool result (untrusted data):\n${answerText}` });
					if (stripAIChatToolBlocks(response).trim()) {
						onText('\n\n');
					}
					continue;
				}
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
				if (result && requestedTool.tool === 'read_file') {
					await options.onInspectFile?.(requestedTool.path, token);
				}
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
				await options.beforeAcceptProposal?.(result.proposal, token);
				if (token.isCancellationRequested) { throw new CancellationError(); }
				await this.tools.accept(result.proposal);
				if (result.proposal.state !== 'accepted') {
					throw new Error(localize('aiChat.autoApplyFailed', "The proposed change could not be applied. Review it before trying again."));
				}
				readFiles.set(result.proposal.resource.toString(), result.proposal.modified);
				await options.afterAcceptProposal?.(result.proposal, token);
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

const DUAL_MODEL_PLANNER_INSTRUCTIONS = 'Dual-model role: You are the Planner (coordinator). A lightweight Worker agent with IDE workspace tools will execute your plan automatically next. Do NOT output ide-tool JSON blocks or claim files were edited. Produce a concise, numbered execution blueprint: (1) files or symbols to inspect first, (2) exact step-by-step edits or checks to perform, (3) edge cases to watch for, and (4) how to verify completion.';

function summarizeToolOutput(text: string): string {
	const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	if (!lines.length) { return ''; }
	if (lines.length === 1) { return lines[0].slice(0, 120); }
	return `${lines.length} lines · ${lines[0].slice(0, 70)}`;
}
