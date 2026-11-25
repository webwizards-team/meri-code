/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IAIChatMessage } from './aiChatProtocol.js';

export type AIChatMode = 'chat' | 'plan' | 'agent';

export interface IAIChatAttachment {
	readonly uri: string;
	readonly label: string;
	readonly content: string;
}

export interface IAIChatTurn extends IAIChatMessage {
	readonly displayContent?: string;
	readonly model?: string;
	readonly mode?: AIChatMode;
	readonly incomplete?: boolean;
	readonly attachments?: readonly IAIChatAttachment[];
}

export interface IAIChatSession {
	readonly id: string;
	title: string;
	updated: number;
	mode: AIChatMode;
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
			updated: session.updated,
			mode: session.mode === 'plan' || session.mode === 'agent' ? session.mode : 'chat',
			model: typeof session.model === 'string' ? session.model : '',
			draft: typeof session.draft === 'string' ? session.draft.slice(0, 100_000) : '',
			attachments: validAttachments(session.attachments),
			proposals: Array.isArray(session.proposals) ? session.proposals.filter(proposal => proposal && typeof proposal.resource === 'string' && typeof proposal.original === 'string' && typeof proposal.modified === 'string' && proposal.original.length <= 100_000 && proposal.modified.length <= 100_000).slice(-3).map(proposal => ({ ...proposal, state: proposal.state === 'accepted' || proposal.state === 'rejected' ? proposal.state : 'pending' })) : [],
			messages: session.messages.filter(message => message && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string').slice(-100).map(message => ({
				role: message.role,
				content: message.content.slice(0, 100_000),
				displayContent: typeof message.displayContent === 'string' ? message.displayContent.slice(0, 100_000) : undefined,
				model: typeof message.model === 'string' ? message.model : undefined,
				mode: message.mode === 'agent' || message.mode === 'plan' ? message.mode : 'chat',
				incomplete: message.incomplete === true,
				attachments: validAttachments(message.attachments),
			})),
		}));
	} catch {
		return [];
	}
}

function validAttachments(value: readonly IAIChatAttachment[] | undefined): IAIChatAttachment[] {
	return Array.isArray(value) ? value.filter(item => item && typeof item.uri === 'string' && typeof item.label === 'string' && typeof item.content === 'string').slice(0, 8).map(item => ({ uri: item.uri, label: item.label.slice(0, 200), content: item.content.slice(0, 20_000) })) : [];
}

/** Extracts complete fenced blocks only; partially streamed code is never applied. */
export function getAIChatCodeBlocks(content: string): { language: string; code: string }[] {
	return [...content.matchAll(/^```(?<language>[\w+-]*)[^\S\r\n]*\r?\n(?<code>[\s\S]*?)^```[^\S\r\n]*$/gm)].filter(match => match.groups?.language !== 'ide-tool').map(match => ({ language: match.groups!.language, code: match.groups!.code.replace(/\r?\n$/, '') }));
}
