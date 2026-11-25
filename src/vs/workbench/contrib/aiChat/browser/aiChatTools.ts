/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IBulkEditService, ResourceTextEdit } from '../../../../editor/browser/services/bulkEditService.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IMarkerService } from '../../../../platform/markers/common/markers.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IAIChatAttachment } from '../common/aiChatSession.js';

export interface IAIChatProposal {
	readonly resource: URI;
	readonly original: string;
	readonly modified: string;
	state: 'pending' | 'accepted' | 'rejected';
}

interface IAIChatToolCall {
	tool: 'list_files' | 'read_file' | 'diagnostics' | 'propose_edit';
	path: string;
	original?: string;
	modified?: string;
}

/** Workspace tools and reviewed edits. UI code never writes files directly. */
export class AIChatTools {
	constructor(
		@IFileService private readonly fileService: IFileService,
		@ITextModelService private readonly modelService: ITextModelService,
		@ILanguageService private readonly languageService: ILanguageService,
		@IBulkEditService private readonly bulkEditService: IBulkEditService,
		@IEditorService private readonly editorService: IEditorService,
		@IMarkerService private readonly markerService: IMarkerService,
		@IWorkspaceContextService private readonly workspaceService: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trustService: IWorkspaceTrustManagementService,
	) { }

	get workspaceDescription(): string {
		return this.workspaceService.getWorkspace().folders.map(folder => folder.name).join(', ');
	}

	async attachment(resource: URI): Promise<IAIChatAttachment> {
		const reference = await this.modelService.createModelReference(resource);
		try {
			const model = reference.object.textEditorModel;
			const text = model.getValue();
			return { uri: resource.toString(), label: basename(resource), content: `Attached file: ${basename(resource)}\n\n\`\`\`${model.getLanguageId()}\n${text.slice(0, 20_000)}\n\`\`\`${text.length > 20_000 ? '\n[Truncated to 20,000 characters.]' : ''}` };
		} finally { reference.dispose(); }
	}

	async execute(content: string, readFiles: Map<string, string>, token: CancellationToken): Promise<{ text: string; proposal?: IAIChatProposal } | undefined> {
		const match = /^```ide-tool\s*\r?\n(?<json>[\s\S]*?)^```/m.exec(content);
		if (!match) { return undefined; }
		if (token.isCancellationRequested) { throw new CancellationError(); }
		if (!this.trustService.isWorkspaceTrusted()) {
			throw new Error(localize('aiChat.trust', "Trust this workspace before using Agent tools."));
		}
		const call = JSON.parse(match.groups!.json) as IAIChatToolCall;
		if (!call || typeof call.path !== 'string') {
			throw new Error(localize('aiChat.invalidTool', "The model requested an invalid tool. Try again with a more specific instruction."));
		}
		const resource = this.resolvePath(call.path);
		if (call.tool === 'list_files') {
			const stat = await this.fileService.resolve(resource);
			return { text: (stat.children || []).slice(0, 100).map(child => child.name + (child.isDirectory ? '/' : '')).join('\n') || '(empty)' };
		}
		if (call.tool === 'diagnostics') {
			return { text: JSON.stringify(this.markerService.read({ resource, take: 40 }).map(marker => ({ line: marker.startLineNumber, severity: marker.severity, message: marker.message }))) };
		}
		if (call.tool !== 'read_file' && call.tool !== 'propose_edit') {
			throw new Error(localize('aiChat.unknownTool', "This tool is not available. Agent supports reading files, listing folders, diagnostics, and reviewed edits."));
		}
		const stat = await this.fileService.stat(resource);
		if (stat.size > 1_000_000) { throw new Error(localize('aiChat.largeFile', "This file is too large for Agent. Attach a selection instead.")); }
		const reference = await this.modelService.createModelReference(resource);
		try {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			const original = reference.object.textEditorModel.getValue();
			if (call.tool === 'read_file') {
				readFiles.set(resource.toString(), original);
				return { text: original.slice(0, 40_000) + (original.length > 40_000 ? '\n[Truncated; propose edits only to the visible text.]' : '') };
			}
			if (readFiles.get(resource.toString()) !== original) {
				throw new Error(localize('aiChat.readFirst', "The file must be read again before proposing a change."));
			}
			if (typeof call.original !== 'string' || !call.original || typeof call.modified !== 'string' || original.split(call.original).length !== 2) {
				throw new Error(localize('aiChat.uniqueEdit', "The proposed edit must identify exactly one existing text span."));
			}
			return { text: 'Change proposed for user review; it has NOT been applied.', proposal: { resource, original, modified: original.replace(call.original, () => call.modified!), state: 'pending' } };
		} finally {
			reference.dispose();
		}
	}

	private resolvePath(path: string): URI {
		const normalized = path.replace(/\\/g, '/');
		if (normalized.startsWith('/') || normalized.includes(':') || normalized.split('/').includes('..') || normalized.includes('\0')) {
			throw new Error(localize('aiChat.workspacePath', "Use a relative path inside the current workspace."));
		}
		const folders = this.workspaceService.getWorkspace().folders;
		const named = folders.find(folder => normalized.startsWith(folder.name + '/'));
		const folder = named || folders[0];
		if (!folder) { throw new Error(localize('aiChat.workspaceRequired', "Open a workspace folder to use Agent tools.")); }
		return joinPath(folder.uri, named ? normalized.slice(named.name.length + 1) : normalized);
	}

	async preview(proposal: IAIChatProposal): Promise<void> {
		const lifetime = new DisposableStore();
		try {
			const language = this.languageService.createByFilepathOrFirstLine(proposal.resource);
			const original = lifetime.add(await this.modelService.createSyntheticDocument(proposal.original, language));
			const modified = lifetime.add(await this.modelService.createSyntheticDocument(proposal.modified, language));
			const editor = await this.editorService.openEditor({ original: { resource: original.object.textEditorModel.uri }, modified: { resource: modified.object.textEditorModel.uri }, label: localize('aiChat.diff', "AI proposal: {0}", basename(proposal.resource)), options: { pinned: true } });
			if (editor?.input) {
				lifetime.add(editor.input.onWillDispose(() => lifetime.dispose()));
			} else { lifetime.dispose(); }
		} catch (error) {
			lifetime.dispose();
			throw error;
		}
	}

	async accept(proposal: IAIChatProposal): Promise<void> {
		if (proposal.state !== 'pending') { return; }
		const reference = await this.modelService.createModelReference(proposal.resource);
		try {
			const model = reference.object.textEditorModel;
			if (reference.object.isReadonly() || model.getValue() !== proposal.original) {
				throw new Error(localize('aiChat.staleProposal', "The file changed or is read-only. Ask for a fresh proposal before applying it."));
			}
			let prefix = 0;
			while (prefix < proposal.original.length && prefix < proposal.modified.length && proposal.original[prefix] === proposal.modified[prefix]) { prefix++; }
			let oldEnd = proposal.original.length;
			let newEnd = proposal.modified.length;
			while (oldEnd > prefix && newEnd > prefix && proposal.original[oldEnd - 1] === proposal.modified[newEnd - 1]) { oldEnd--; newEnd--; }
			const start = model.getPositionAt(prefix);
			const end = model.getPositionAt(oldEnd);
			const range = { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column };
			const result = await this.bulkEditService.apply([new ResourceTextEdit(proposal.resource, { range, text: proposal.modified.slice(prefix, newEnd) }, model.getVersionId())], { label: localize('aiChat.apply', "Apply AI change"), code: 'aiChat.apply', confirmBeforeUndo: false });
			if (result.isApplied) {
				proposal.state = 'accepted';
				await this.editorService.openEditor({ resource: proposal.resource });
			}
		} finally { reference.dispose(); }
	}
}
