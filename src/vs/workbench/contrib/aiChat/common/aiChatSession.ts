/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IAIChatMessage, IAIChatUsage } from './aiChatProtocol.js';

export type AIChatMode = 'chat' | 'plan' | 'agent';
export type AIChatApprovalMode = 'ask' | 'approve' | 'full';
/** Model-provided reasoning variant ID; "default" leaves the provider's setting unchanged. */
export type AIChatEffort = string;
export type AIChatStepState = 'waiting' | 'running' | 'done' | 'error' | 'denied';

export interface IAIChatAttachment {
	readonly uri: string;
	readonly label: string;
	readonly content: string;
}

export interface IAIChatTurnStep {
	readonly id: string;
	readonly tool: string;
	readonly path: string;
	readonly query?: string;
	state: AIChatStepState;
	durationMs?: number;
	detail?: string;
	proposalState?: 'pending' | 'accepted' | 'rejected';
}

export interface IAIChatTurn extends IAIChatMessage {
	readonly displayContent?: string;
	readonly model?: string;
	readonly mode?: AIChatMode;
	readonly agentId?: string;
	readonly timestamp?: number;
	readonly incomplete?: boolean;
	readonly attachments?: readonly IAIChatAttachment[];
	readonly thinking?: string;
	readonly thinkingMs?: number;
	readonly durationMs?: number;
	readonly steps?: readonly IAIChatTurnStep[];
	readonly usage?: IAIChatUsage;
}

export interface IAIChatSession {
	readonly id: string;
	title: string;
	created?: number;
	updated: number;
	mode: AIChatMode;
	approval?: AIChatApprovalMode;
	effort?: AIChatEffort;
	agentId?: string;
	model: string;
	draft: string;
	attachments: IAIChatAttachment[];
	messages: IAIChatTurn[];
	proposals?: IAIChatStoredProposal[];
}

export interface IAIChatStoredProposal {
	readonly resource: string;
	readonly original: string;
	readonly modified: string;
	readonly isNewFile?: boolean;
	state: 'pending' | 'accepted' | 'rejected';
}

/** Restores bounded workspace-local history without trusting stored object shapes. */
export function restoreAIChatSessions(raw: string | undefined): IAIChatSession[] {
	try {
		const data: IAIChatSession[] = JSON.parse(raw || '[]');
		if (!Array.isArray(data)) {
			return [];
		}
		return data.filter(session => session && typeof session.id === 'string' && typeof session.title === 'string' && typeof session.updated === 'number' && Array.isArray(session.messages)).slice(0, 30).map(session => ({
			id: session.id,
			title: session.title.slice(0, 120),
			created: typeof session.created === 'number' && Number.isFinite(session.created) ? session.created : session.updated,
			updated: session.updated,
			mode: session.mode === 'plan' || session.mode === 'agent' ? session.mode : 'chat',
			approval: session.approval === 'approve' || session.approval === 'full' ? session.approval : 'ask',
			effort: session.effort === 'quick' ? 'low' : session.effort === 'thorough' ? 'high' : session.effort === 'balanced' ? 'default' : typeof session.effort === 'string' && /^[\w.-]{1,80}$/.test(session.effort) ? session.effort : 'default',
			agentId: typeof session.agentId === 'string' && /^[\w-]{1,64}$/.test(session.agentId) ? session.agentId : undefined,
			model: typeof session.model === 'string' ? session.model : '',
			draft: typeof session.draft === 'string' ? session.draft.slice(0, 100_000) : '',
			attachments: validAttachments(session.attachments),
			proposals: Array.isArray(session.proposals) ? session.proposals.filter(proposal => proposal && typeof proposal.resource === 'string' && typeof proposal.original === 'string' && typeof proposal.modified === 'string' && proposal.original.length <= 100_000 && proposal.modified.length <= 100_000).slice(-3).map(proposal => ({ ...proposal, isNewFile: proposal.isNewFile === true ? true : undefined, state: proposal.state === 'accepted' || proposal.state === 'rejected' ? proposal.state : 'pending' })) : [],
			messages: session.messages.filter(message => message && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string').slice(-100).map(message => ({
				role: message.role,
				content: message.content.slice(0, 100_000),
				displayContent: typeof message.displayContent === 'string' ? message.displayContent.slice(0, 100_000) : undefined,
				model: typeof message.model === 'string' ? message.model : undefined,
				mode: message.mode === 'agent' || message.mode === 'plan' ? message.mode : 'chat',
				agentId: typeof message.agentId === 'string' && /^[\w-]{1,64}$/.test(message.agentId) ? message.agentId : undefined,
				timestamp: typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : undefined,
				incomplete: message.incomplete === true,
				attachments: validAttachments(message.attachments),
				thinking: typeof message.thinking === 'string' ? message.thinking.slice(0, 50_000) : undefined,
				thinkingMs: typeof message.thinkingMs === 'number' && Number.isFinite(message.thinkingMs) && message.thinkingMs >= 0 ? message.thinkingMs : undefined,
				durationMs: typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) && message.durationMs >= 0 ? message.durationMs : undefined,
				steps: validSteps(message.steps),
				usage: validUsage(message.usage),
			})),
		}));
	} catch {
		return [];
	}
}

function validSteps(value: readonly IAIChatTurnStep[] | undefined): IAIChatTurnStep[] | undefined {
	if (!Array.isArray(value) || !value.length) { return undefined; }
	const steps = value.filter(step => step && typeof step.id === 'string' && typeof step.tool === 'string' && typeof step.path === 'string').slice(-32).map(step => ({
		id: step.id.slice(0, 64),
		tool: step.tool.slice(0, 40),
		path: step.path.slice(0, 400),
		query: typeof step.query === 'string' ? step.query.slice(0, 200) : undefined,
		state: (step.state === 'done' || step.state === 'error' || step.state === 'denied' ? step.state : 'done') as AIChatStepState,
		durationMs: typeof step.durationMs === 'number' && Number.isFinite(step.durationMs) && step.durationMs >= 0 ? step.durationMs : undefined,
		detail: typeof step.detail === 'string' ? step.detail.slice(0, 400) : undefined,
		proposalState: step.proposalState === 'pending' || step.proposalState === 'accepted' || step.proposalState === 'rejected' ? step.proposalState : undefined,
	}));
	return steps.length ? steps : undefined;
}

function validUsage(value: IAIChatUsage | undefined): IAIChatUsage | undefined {
	if (!value || typeof value !== 'object') { return undefined; }
	const input = typeof value.input === 'number' && Number.isFinite(value.input) ? value.input : undefined;
	const output = typeof value.output === 'number' && Number.isFinite(value.output) ? value.output : undefined;
	const reasoning = typeof value.reasoning === 'number' && Number.isFinite(value.reasoning) ? value.reasoning : undefined;
	const cacheRead = typeof value.cacheRead === 'number' && Number.isFinite(value.cacheRead) ? value.cacheRead : undefined;
	const cacheWrite = typeof value.cacheWrite === 'number' && Number.isFinite(value.cacheWrite) ? value.cacheWrite : undefined;
	const total = typeof value.total === 'number' && Number.isFinite(value.total) ? value.total : undefined;
	const cost = typeof value.cost === 'number' && Number.isFinite(value.cost) ? value.cost : undefined;
	if (input === undefined && output === undefined && reasoning === undefined && cacheRead === undefined && cacheWrite === undefined && total === undefined && cost === undefined) { return undefined; }
	return { ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { output } : {}), ...(reasoning !== undefined ? { reasoning } : {}), ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheWrite !== undefined ? { cacheWrite } : {}), ...(total !== undefined ? { total } : {}), ...(cost !== undefined ? { cost } : {}) };
}

function validAttachments(value: readonly IAIChatAttachment[] | undefined): IAIChatAttachment[] {
	return Array.isArray(value) ? value.filter(item => item && typeof item.uri === 'string' && typeof item.label === 'string' && typeof item.content === 'string').slice(0, 8).map(item => ({ uri: item.uri, label: item.label.slice(0, 200), content: item.content.slice(0, 20_000) })) : [];
}

/** Extracts complete fenced blocks only; partially streamed code is never applied. */
export function getAIChatCodeBlocks(content: string): { language: string; code: string }[] {
	return [...content.matchAll(/^```(?<language>[\w+-]*)[^\S\r\n]*\r?\n(?<code>[\s\S]*?)^```[^\S\r\n]*$/gm)].filter(match => match.groups?.language !== 'ide-tool').map(match => ({ language: match.groups!.language, code: match.groups!.code.replace(/\r?\n$/, '') }));
}
