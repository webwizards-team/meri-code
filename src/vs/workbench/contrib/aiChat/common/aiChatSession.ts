/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IAIChatImagePart, IAIChatMessage, IAIChatUsage } from './aiChatProtocol.js';

export type AIChatMode = 'chat' | 'plan' | 'agent';
export type AIChatApprovalMode = 'ask' | 'approve' | 'full';
/** Model-provided reasoning variant ID; "default" leaves the provider's setting unchanged. */
export type AIChatEffort = string;
export type AIChatStepState = 'waiting' | 'running' | 'done' | 'error' | 'denied';
export type AIChatTaskStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';
export type AIChatAttachmentKind = 'file' | 'folder' | 'element' | 'selection' | 'image';
export type AIChatQuestionPromptStatus = 'pending' | 'answered' | 'skipped' | 'cancelled';

export interface IAIChatQuestionOption {
	readonly label: string;
	readonly description?: string;
	readonly recommended?: boolean;
}

export interface IAIChatQuestionItem {
	readonly id: string;
	readonly question: string;
	readonly multiSelect?: boolean;
	readonly options: readonly IAIChatQuestionOption[];
}

export interface IAIChatQuestionAnswer {
	readonly questionId: string;
	readonly question: string;
	readonly selectedOptions: readonly string[];
	readonly customAnswer?: string;
}

export interface IAIChatQuestionPrompt {
	readonly id: string;
	readonly title?: string;
	readonly questions: readonly IAIChatQuestionItem[];
	status: AIChatQuestionPromptStatus;
	answers?: readonly IAIChatQuestionAnswer[];
}

export interface IAIChatTaskItem {
	readonly title: string;
	readonly status: AIChatTaskStatus;
}

export interface IAIChatAttachment {
	readonly uri: string;
	readonly label: string;
	readonly content: string;
	readonly kind?: AIChatAttachmentKind;
	readonly detail?: string;
	readonly sourcePath?: string;
	readonly elementId?: string;
	readonly mimeType?: string;
	readonly dataUrl?: string;
}

export interface IAIChatTurnStep {
	readonly id: string;
	readonly tool: string;
	readonly path: string;
	readonly query?: string;
	agentId?: string;
	agentName?: string;
	state: AIChatStepState;
	durationMs?: number;
	detail?: string;
	proposalState?: 'pending' | 'accepted' | 'rejected';
}

export type AIChatTeamTaskState = 'queued' | 'running' | 'waiting' | 'done' | 'error' | 'cancelled';

export interface IAIChatTeamTaskRecord {
	readonly id: string;
	readonly agentId: string;
	readonly agentName: string;
	readonly title: string;
	readonly mode: 'read' | 'edit';
	readonly scopePaths?: readonly string[];
	readonly model?: string;
	state: AIChatTeamTaskState;
	durationMs?: number;
	detail?: string;
	toolCount?: number;
	editCount?: number;
}

export interface IAIChatTurn extends IAIChatMessage {
	readonly displayContent?: string;
	readonly model?: string;
	readonly plannerModel?: string;
	readonly workerModel?: string;
	readonly teamEnabled?: boolean;
	readonly plan?: string;
	readonly checklist?: readonly IAIChatTaskItem[];
	readonly teamTasks?: readonly IAIChatTeamTaskRecord[];
	readonly questions?: readonly IAIChatQuestionPrompt[];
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
				plannerModel: typeof message.plannerModel === 'string' ? message.plannerModel.slice(0, 200) : undefined,
				workerModel: typeof message.workerModel === 'string' ? message.workerModel.slice(0, 200) : undefined,
				teamEnabled: message.teamEnabled === true ? true : undefined,
				plan: typeof message.plan === 'string' ? message.plan.slice(0, 20_000) : undefined,
				checklist: validChecklist(message.checklist),
				teamTasks: validTeamTasks(message.teamTasks),
				questions: validQuestionPrompts(message.questions),
				mode: message.mode === 'agent' || message.mode === 'plan' ? message.mode : 'chat',
				agentId: typeof message.agentId === 'string' && /^[\w-]{1,64}$/.test(message.agentId) ? message.agentId : undefined,
				timestamp: typeof message.timestamp === 'number' && Number.isFinite(message.timestamp) ? message.timestamp : undefined,
				incomplete: message.incomplete === true,
				attachments: validAttachments(message.attachments),
				images: validMessageImages(message.images),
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
	const steps = value.filter(step => step && typeof step.id === 'string' && typeof step.tool === 'string' && typeof step.path === 'string').slice(-48).map(step => ({
		id: step.id.slice(0, 64),
		tool: step.tool.slice(0, 40),
		path: step.path.slice(0, 400),
		query: typeof step.query === 'string' ? step.query.slice(0, 200) : undefined,
		...(typeof step.agentId === 'string' && step.agentId.trim() ? { agentId: step.agentId.trim().slice(0, 64) } : {}),
		...(typeof step.agentName === 'string' && step.agentName.trim() ? { agentName: step.agentName.trim().slice(0, 40) } : {}),
		state: (step.state === 'done' || step.state === 'error' || step.state === 'denied' ? step.state : 'done') as AIChatStepState,
		durationMs: typeof step.durationMs === 'number' && Number.isFinite(step.durationMs) && step.durationMs >= 0 ? step.durationMs : undefined,
		detail: typeof step.detail === 'string' ? step.detail.slice(0, 400) : undefined,
		proposalState: step.proposalState === 'pending' || step.proposalState === 'accepted' || step.proposalState === 'rejected' ? step.proposalState : undefined,
	}));
	return steps.length ? steps : undefined;
}

function validTeamTasks(value: readonly IAIChatTeamTaskRecord[] | undefined): IAIChatTeamTaskRecord[] | undefined {
	if (!Array.isArray(value) || !value.length) { return undefined; }
	const items = value
		.filter(task => task && typeof task.id === 'string' && typeof task.agentId === 'string' && typeof task.title === 'string' && task.title.trim())
		.slice(-16)
		.map(task => ({
			id: task.id.slice(0, 64),
			agentId: task.agentId.slice(0, 64),
			agentName: typeof task.agentName === 'string' && task.agentName.trim() ? task.agentName.trim().slice(0, 40) : task.agentId.slice(0, 40),
			title: task.title.trim().slice(0, 200),
			mode: (task.mode === 'edit' ? 'edit' : 'read') as 'read' | 'edit',
			...(Array.isArray(task.scopePaths) ? { scopePaths: task.scopePaths.filter((p: unknown): p is string => typeof p === 'string' && p.trim().length > 0).slice(0, 8).map((p: string) => p.trim().slice(0, 200)) } : {}),
			...(typeof task.model === 'string' && task.model.trim() ? { model: task.model.trim().slice(0, 120) } : {}),
			state: (task.state === 'done' || task.state === 'error' || task.state === 'cancelled' ? task.state : 'cancelled') as AIChatTeamTaskState,
			...(typeof task.durationMs === 'number' && Number.isFinite(task.durationMs) && task.durationMs >= 0 ? { durationMs: task.durationMs } : {}),
			...(typeof task.detail === 'string' ? { detail: task.detail.slice(0, 300) } : {}),
			...(typeof task.toolCount === 'number' && Number.isFinite(task.toolCount) && task.toolCount >= 0 ? { toolCount: task.toolCount } : {}),
			...(typeof task.editCount === 'number' && Number.isFinite(task.editCount) && task.editCount >= 0 ? { editCount: task.editCount } : {}),
		}));
	return items.length ? items : undefined;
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

const IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp|gif)$/i;
const IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const IMAGE_BASE64_RE = /^[A-Za-z0-9+/=]+$/;

function validMessageImages(value: readonly IAIChatImagePart[] | undefined): IAIChatImagePart[] | undefined {
	if (!Array.isArray(value) || !value.length) { return undefined; }
	const images = value
		.filter(img => img && typeof img.mimeType === 'string' && IMAGE_MIME_RE.test(img.mimeType) && typeof img.base64 === 'string' && img.base64.length > 0 && img.base64.length <= 550_000 && IMAGE_BASE64_RE.test(img.base64))
		.slice(0, 4)
		.map(img => ({
			mimeType: img.mimeType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : img.mimeType.toLowerCase(),
			base64: img.base64,
			...(typeof img.name === 'string' && img.name.trim() ? { name: img.name.trim().slice(0, 120) } : {}),
		}));
	return images.length ? images : undefined;
}

function validAttachments(value: readonly IAIChatAttachment[] | undefined): IAIChatAttachment[] {
	return Array.isArray(value) ? value.filter(item => item && typeof item.uri === 'string' && typeof item.label === 'string' && typeof item.content === 'string').slice(0, 8).map(item => ({
		uri: item.uri,
		label: item.label.slice(0, 200),
		content: item.content.slice(0, 20_000),
		...(item.kind === 'file' || item.kind === 'folder' || item.kind === 'element' || item.kind === 'selection' || item.kind === 'image' ? { kind: item.kind } : {}),
		...(typeof item.detail === 'string' ? { detail: item.detail.slice(0, 300) } : {}),
		...(typeof item.sourcePath === 'string' ? { sourcePath: item.sourcePath.slice(0, 400) } : {}),
		...(typeof item.elementId === 'string' ? { elementId: item.elementId.slice(0, 80) } : {}),
		...(typeof item.mimeType === 'string' && IMAGE_MIME_RE.test(item.mimeType) ? { mimeType: item.mimeType.toLowerCase() === 'image/jpg' ? 'image/jpeg' : item.mimeType.toLowerCase() } : {}),
		...(typeof item.dataUrl === 'string' && item.dataUrl.length <= 600_000 && IMAGE_DATA_URL_RE.test(item.dataUrl) ? { dataUrl: item.dataUrl } : {}),
	})) : [];
}

/** Normalizes a task item status string, falling back to `pending` for unrecognized values. */
export function normalizeAIChatTaskStatus(status: unknown): AIChatTaskStatus {
	return status === 'pending' || status === 'in_progress' || status === 'done' || status === 'failed' || status === 'skipped' ? status : 'pending';
}

function validChecklist(value: readonly IAIChatTaskItem[] | undefined): IAIChatTaskItem[] | undefined {
	if (!Array.isArray(value) || !value.length) { return undefined; }
	const items = value
		.filter(item => item && typeof item.title === 'string' && item.title.trim())
		.slice(0, 12)
		.map(item => ({
			title: item.title.trim().slice(0, 200),
			status: normalizeAIChatTaskStatus(item.status),
		}));
	return items.length ? items : undefined;
}

function validQuestionPrompts(value: readonly IAIChatQuestionPrompt[] | undefined): IAIChatQuestionPrompt[] | undefined {
	if (!Array.isArray(value) || !value.length) { return undefined; }
	const prompts: IAIChatQuestionPrompt[] = [];
	for (const raw of value.slice(-6)) {
		if (!raw || typeof raw !== 'object' || !Array.isArray(raw.questions)) { continue; }
		const normalized = normalizeAIChatQuestionPrompt(
			raw.questions,
			raw.title,
			undefined,
			undefined,
			undefined,
			typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 64) : `q-prompt-${prompts.length + 1}`,
		);
		if (!normalized) { continue; }
		const status: AIChatQuestionPromptStatus = raw.status === 'answered' || raw.status === 'skipped' || raw.status === 'cancelled'
			? raw.status
			: 'cancelled';
		const answers = Array.isArray(raw.answers)
			? (raw.answers as readonly Partial<IAIChatQuestionAnswer>[])
				.filter((ans): ans is Partial<IAIChatQuestionAnswer> & { questionId: string; question: string } => Boolean(ans && typeof ans.questionId === 'string' && typeof ans.question === 'string'))
				.slice(0, 6)
				.map(ans => ({
					questionId: ans.questionId.slice(0, 64),
					question: ans.question.slice(0, 400),
					selectedOptions: Array.isArray(ans.selectedOptions)
						? (ans.selectedOptions as readonly unknown[]).filter((opt): opt is string => typeof opt === 'string' && opt.trim().length > 0).slice(0, 8).map(opt => opt.trim().slice(0, 140))
						: [],
					...(typeof ans.customAnswer === 'string' && ans.customAnswer.trim() ? { customAnswer: ans.customAnswer.trim().slice(0, 500) } : {}),
				}))
			: undefined;
		prompts.push({
			...normalized,
			status,
			...(answers?.length ? { answers } : {}),
		});
	}
	return prompts.length ? prompts : undefined;
}

/** Parses numbered or bulleted plan lines into structured live checklist items. */
export function parsePlanChecklistItems(planText: string): IAIChatTaskItem[] {
	const items: IAIChatTaskItem[] = [];
	for (const rawLine of planText.split(/\r?\n/)) {
		const match = /^\s*(?:\d+[.)]|[-*+])\s+(?:\[([ xX])\]\s+)?(.+)$/.exec(rawLine);
		if (!match) { continue; }
		const checked = match[1]?.toLowerCase() === 'x';
		const cleaned = match[2]
			.replace(/\*\*(.+?)\*\*/g, '$1')
			.replace(/`([^`]+)`/g, '$1')
			.trim()
			.slice(0, 160);
		if (!cleaned) { continue; }
		items.push({ title: cleaned, status: checked ? 'done' : items.every(item => item.status === 'done') ? 'in_progress' : 'pending' });
		if (items.length >= 12) { break; }
	}
	return items;
}

/** Extracts complete fenced blocks only; partially streamed code is never applied. */
export function getAIChatCodeBlocks(content: string): { language: string; code: string }[] {
	return [...content.matchAll(/^```(?<language>[\w+-]*)[^\S\r\n]*\r?\n(?<code>[\s\S]*?)^```[^\S\r\n]*$/gm)].filter(match => match.groups?.language !== 'ide-tool').map(match => ({ language: match.groups!.language, code: match.groups!.code.replace(/\r?\n$/, '') }));
}

export interface IAIChatExtractedToolBlock {
	rawJson: string;
	complete: boolean;
}

interface IAIChatToolSpan extends IAIChatExtractedToolBlock {
	start: number;
	end: number;
}

function extractBalancedJsonObject(text: string, openIdx: number): { json: string; endIdx: number } | undefined {
	if (text[openIdx] !== '{') {
		return undefined;
	}
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = openIdx; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inString = false;
			}
			continue;
		}
		if (ch === '"') {
			inString = true;
		} else if (ch === '{') {
			depth++;
		} else if (ch === '}') {
			depth--;
			if (depth === 0) {
				return { json: text.slice(openIdx, i + 1), endIdx: i + 1 };
			}
		}
	}
	return undefined;
}

function findNextAIChatToolSpan(content: string, startAt = 0): IAIChatToolSpan | undefined {
	const fencedRegex = /(?:^|[\s.!?:,;)\]\}])([ \t]*```ide-tool\b[^\S\r\n]*)/g;
	const inlineRegex = /(?:^|[\s.!?:,;)\]\}])([ \t]*ide-tool(?:\s*:)?\s*\{)/g;
	fencedRegex.lastIndex = startAt;
	inlineRegex.lastIndex = startAt;

	const fencedMatch = fencedRegex.exec(content);
	const inlineMatch = inlineRegex.exec(content);

	const fencedStart = fencedMatch ? fencedMatch.index + fencedMatch[0].length - fencedMatch[1].length : Number.POSITIVE_INFINITY;
	const inlineStart = inlineMatch ? inlineMatch.index + inlineMatch[0].length - inlineMatch[1].length : Number.POSITIVE_INFINITY;

	if (!fencedMatch && !inlineMatch) {
		return undefined;
	}

	if (fencedStart <= inlineStart && fencedMatch) {
		const afterMarker = fencedMatch.index + fencedMatch[0].length;
		const rest = content.slice(afterMarker);
		const leadingWs = /^\s*/.exec(rest)?.[0].length ?? 0;
		const bodyStart = afterMarker + leadingWs;

		if (content[bodyStart] === '{') {
			const balanced = extractBalancedJsonObject(content, bodyStart);
			if (balanced) {
				const closeMatch = /^\s*```[^\S\r\n]*/.exec(content.slice(balanced.endIdx));
				if (closeMatch) {
					return {
						start: fencedStart,
						end: balanced.endIdx + closeMatch[0].length,
						rawJson: balanced.json,
						complete: true,
					};
				}
				return { start: fencedStart, end: content.length, rawJson: '', complete: false };
			}
		}

		const fallbackClose = /(?:^|\r?\n)[ \t]*```[^\S\r\n]*(?=\r?\n|$)|[ \t]*```[^\S\r\n]*(?=\r?\n|$)/.exec(content.slice(afterMarker));
		if (fallbackClose) {
			const closeStart = afterMarker + fallbackClose.index;
			return {
				start: fencedStart,
				end: closeStart + fallbackClose[0].length,
				rawJson: content.slice(afterMarker, closeStart).trim(),
				complete: true,
			};
		}
		return { start: fencedStart, end: content.length, rawJson: '', complete: false };
	}

	if (inlineMatch) {
		const afterMarker = inlineMatch.index + inlineMatch[0].length;
		const braceIdx = afterMarker - 1;
		const balanced = extractBalancedJsonObject(content, braceIdx);
		if (balanced) {
			return {
				start: inlineStart,
				end: balanced.endIdx,
				rawJson: balanced.json,
				complete: true,
			};
		}
		return { start: inlineStart, end: content.length, rawJson: '', complete: false };
	}

	return undefined;
}

/** Finds the first fenced or inline `ide-tool` JSON block, tracking whether it finished streaming. */
export function findAIChatToolBlock(content: string): IAIChatExtractedToolBlock | undefined {
	const span = findNextAIChatToolSpan(content, 0);
	return span ? { rawJson: span.rawJson, complete: span.complete } : undefined;
}

/** Strips complete and in-flight fenced or inline `ide-tool` blocks without altering surrounding prose. */
export function stripAIChatToolBlocks(content: string): string {
	let result = '';
	let cursor = 0;
	while (cursor < content.length) {
		const span = findNextAIChatToolSpan(content, cursor);
		if (!span) {
			result += content.slice(cursor);
			break;
		}
		result += content.slice(cursor, span.start);
		cursor = span.end;
	}
	return result.replace(/[ \t]+(?=\r?\n|$)/g, '').replace(/\n{3,}/g, '\n\n');
}

function parseQuestionOption(raw: unknown): { option: IAIChatQuestionOption; isGenericOther: boolean } | undefined {
	let rawLabel = '';
	let description: string | undefined;
	let explicitRecommended = false;
	if (typeof raw === 'string') {
		rawLabel = raw;
	} else if (raw && typeof raw === 'object') {
		const obj = raw as Record<string, unknown>;
		for (const key of ['label', 'title', 'text', 'value', 'name']) {
			if (typeof obj[key] === 'string' && obj[key].trim()) {
				rawLabel = obj[key];
				break;
			}
		}
		if (typeof obj.description === 'string' && obj.description.trim()) {
			description = obj.description.trim().slice(0, 180);
		}
		explicitRecommended = obj.recommended === true || obj.isRecommended === true;
	}
	let label = rawLabel.trim().slice(0, 140);
	if (!label) { return undefined; }
	let recommended = explicitRecommended;
	const recSuffix = /\s*[\[(](?:recommended|\u067E\u06CC\u0634\u0646\u0647\u0627\u062F\u06CC)[\])]\s*$/i;
	if (recSuffix.test(label)) {
		recommended = true;
		label = label.replace(recSuffix, '').trim();
	}
	if (!label) { return undefined; }
	const isGenericOther = /^(?:other|custom|custom answer|none of the above|\u0633\u0627\u06CC\u0631|\u067E\u0627\u0633\u062E \u062F\u0644\u062E\u0648\u0627\u0647|\u06AF\u0632\u06CC\u0646\u0647 \u062F\u0644\u062E\u0648\u0627\u0647|\u063A\u06CC\u0631\u0647)(?:[\s.:\u2026-]+)?$/i.test(label);
	return {
		option: {
			label,
			...(description ? { description } : {}),
			...(recommended ? { recommended: true } : {}),
		},
		isGenericOther,
	};
}

/** Normalizes structured or shorthand `ask_question` tool payloads into a clean prompt card model. */
export function normalizeAIChatQuestionPrompt(
	rawQuestions: unknown,
	rawTitle?: unknown,
	rawSingleQuestion?: unknown,
	rawSingleOptions?: unknown,
	rawSingleMultiSelect?: unknown,
	id = 'q-prompt-1',
): IAIChatQuestionPrompt | undefined {
	const rawList: unknown[] = Array.isArray(rawQuestions)
		? rawQuestions
		: typeof rawSingleQuestion === 'string' && rawSingleQuestion.trim()
			? [{ question: rawSingleQuestion, options: rawSingleOptions, multiSelect: rawSingleMultiSelect }]
			: [];
	const questions: IAIChatQuestionItem[] = [];
	for (const rawItem of rawList.slice(0, 6)) {
		if (!rawItem || typeof rawItem !== 'object') { continue; }
		const obj = rawItem as Record<string, unknown>;
		const questionText = [obj.question, obj.prompt, obj.title, obj.text].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim().slice(0, 400);
		if (!questionText) { continue; }
		const rawOptions = Array.isArray(obj.options) ? obj.options : [];
		const parsedOptions = rawOptions.slice(0, 10).map(parseQuestionOption).filter((item): item is NonNullable<typeof item> => Boolean(item));
		const nonOther = parsedOptions.filter(item => !item.isGenericOther);
		const chosenList = nonOther.length > 0 ? nonOther : parsedOptions;
		const seen = new Set<string>();
		const options: IAIChatQuestionOption[] = [];
		for (const item of chosenList) {
			const key = item.option.label.toLowerCase();
			if (seen.has(key)) { continue; }
			seen.add(key);
			options.push(item.option);
			if (options.length >= 8) { break; }
		}
		const itemId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : `q-${questions.length + 1}`;
		questions.push({
			id: itemId,
			question: questionText,
			...(obj.multiSelect === true ? { multiSelect: true } : {}),
			options,
		});
	}
	if (!questions.length) {
		return undefined;
	}
	const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim().slice(0, 120) : undefined;
	return {
		id,
		...(title ? { title } : {}),
		questions,
		status: 'pending',
	};
}

/** Formats user answers from an interactive question prompt into a clear tool result for the Agent. */
export function formatAIChatQuestionResult(prompt: IAIChatQuestionPrompt): string {
	if (prompt.status === 'skipped' || !prompt.answers?.length) {
		return 'User skipped answering the clarifying question(s). Proceed using sensible defaults (prefer Recommended options where provided).';
	}
	const lines: string[] = [];
	for (const answer of prompt.answers) {
		const qItem = prompt.questions.find(q => q.id === answer.questionId);
		const parts: string[] = [];
		for (const opt of answer.selectedOptions) {
			const matched = qItem?.options.find(o => o.label === opt);
			parts.push(matched?.recommended ? `${opt} (Recommended)` : opt);
		}
		if (answer.customAnswer?.trim()) {
			parts.push(`Custom: ${answer.customAnswer.trim()}`);
		}
		if (parts.length) {
			lines.push(`- ${answer.question} -> ${parts.join(', ')}`);
		}
	}
	if (!lines.length) {
		return 'User skipped answering the clarifying question(s). Proceed using sensible defaults (prefer Recommended options where provided).';
	}
	return `User answered clarifying question(s):\n${lines.join('\n')}`;
}

export interface IAIChatEditHunk {
	readonly startLineNumber: number;
	readonly startColumn: number;
	readonly endLineNumber: number;
	readonly endColumn: number;
	readonly firstChangedLine: number;
	readonly lastChangedLine: number;
	readonly hasRemovedLines: boolean;
	readonly afterLineNumber: number;
	readonly removedText: string;
	readonly addedText: string;
	readonly addedLines: readonly string[];
}

function positionAtOffset(text: string, offset: number): { lineNumber: number; column: number } {
	let lineNumber = 1;
	let column = 1;
	const clamped = Math.max(0, Math.min(offset, text.length));
	for (let i = 0; i < clamped; i++) {
		if (text.charCodeAt(i) === 10 /* \n */) {
			lineNumber++;
			column = 1;
		} else if (text.charCodeAt(i) !== 13 /* \r */) {
			column++;
		}
	}
	return { lineNumber, column };
}

/** Computes the exact selection range and replacement preview text between original and modified content. */
export function computeAIChatEditHunk(original: string, modified: string): IAIChatEditHunk {
	let prefix = 0;
	while (prefix < original.length && prefix < modified.length && original[prefix] === modified[prefix]) {
		prefix++;
	}
	let oldEnd = original.length;
	let newEnd = modified.length;
	while (oldEnd > prefix && newEnd > prefix && original[oldEnd - 1] === modified[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	const start = positionAtOffset(original, prefix);
	const end = positionAtOffset(original, oldEnd);
	const originalLines = original.split(/\r?\n/);
	const lineStartIdx = Math.max(0, start.lineNumber - 1);
	const lineEndIdx = Math.max(lineStartIdx, end.lineNumber - 1);
	let prefixLine = 0;
	const modifiedLines = modified.split(/\r?\n/);
	while (prefixLine < originalLines.length && prefixLine < modifiedLines.length && originalLines[prefixLine] === modifiedLines[prefixLine]) {
		prefixLine++;
	}
	let oldLineEnd = originalLines.length;
	let newLineEnd = modifiedLines.length;
	while (oldLineEnd > prefixLine && newLineEnd > prefixLine && originalLines[oldLineEnd - 1] === modifiedLines[newLineEnd - 1]) {
		oldLineEnd--;
		newLineEnd--;
	}
	const hasRemovedLines = oldLineEnd > prefixLine && original.length > 0;
	const firstChangedLine = Math.max(1, Math.min(originalLines.length, prefixLine + 1));
	const lastChangedLine = hasRemovedLines ? Math.max(firstChangedLine, oldLineEnd) : firstChangedLine;
	const afterLineNumber = hasRemovedLines ? lastChangedLine : Math.min(originalLines.length, prefixLine);
	const previewLines = modifiedLines.slice(prefixLine, newLineEnd);
	return {
		startLineNumber: Math.min(start.lineNumber, Math.max(1, originalLines.length)),
		startColumn: start.column,
		endLineNumber: Math.max(start.lineNumber, Math.min(end.lineNumber, Math.max(1, originalLines.length))),
		endColumn: Math.max(start.column, end.column),
		firstChangedLine,
		lastChangedLine,
		hasRemovedLines,
		afterLineNumber,
		removedText: originalLines.slice(lineStartIdx, lineEndIdx + 1).join('\n'),
		addedText: previewLines.join('\n'),
		addedLines: previewLines.length ? previewLines : [''],
	};
}
