/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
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
import { findAIChatToolBlock, IAIChatAttachment, IAIChatTaskItem, normalizeAIChatTaskStatus } from '../common/aiChatSession.js';

export interface IAIChatProposal {
	readonly resource: URI;
	readonly original: string;
	readonly modified: string;
	readonly isNewFile?: boolean;
	state: 'pending' | 'accepted' | 'rejected';
}

export interface IAIChatToolCall {
	tool: string;
	path: string;
	recursive?: boolean;
	query?: string;
	original?: string;
	modified?: string;
	content?: string;
	steps?: readonly IAIChatTaskItem[];
	url?: string;
	title?: string;
	question?: string;
	options?: readonly unknown[];
	multiSelect?: boolean;
	questions?: readonly unknown[];
}

const IGNORED_DIRECTORIES = new Set(['node_modules', '.git', '.build', 'out', 'dist']);

/** Reads one workspace tool request; execution still validates paths, trust, and file contents. */
export function getAIChatToolCall(content: string): IAIChatToolCall | undefined {
	const block = findAIChatToolBlock(content);
	if (!block || !block.complete) {
		return undefined;
	}
	const call = JSON.parse(block.rawJson.trim()) as Partial<IAIChatToolCall>;
	const path = typeof call?.path === 'string' ? call.path
		: (call?.tool === 'list_files' || call?.tool === 'search_text' || call?.tool === 'diagnostics' || call?.tool === 'plan_tasks' || call?.tool === 'ask_question') && call.path === undefined ? '.'
			: call?.tool === 'open_preview' && typeof call.url === 'string' ? call.url
				: undefined;
	if (!call || typeof call.tool !== 'string' || typeof path !== 'string') {
		throw new Error(localize('aiChat.invalidTool', "The model requested an invalid tool. Try again with a more specific instruction."));
	}
	return {
		tool: call.tool,
		path,
		recursive: call.recursive,
		query: call.query,
		original: call.original,
		modified: call.modified,
		content: call.content,
		steps: Array.isArray(call.steps) ? call.steps : undefined,
		url: typeof call.url === 'string' ? call.url : undefined,
		...(typeof call.title === 'string' ? { title: call.title } : {}),
		...(typeof call.question === 'string' ? { question: call.question } : {}),
		...(Array.isArray(call.options) ? { options: call.options } : {}),
		...(typeof call.multiSelect === 'boolean' ? { multiSelect: call.multiSelect } : {}),
		...(Array.isArray(call.questions) ? { questions: call.questions } : {}),
	};
}

/** Workspace tools and reviewed edits. UI code never writes files directly. */
export class AIChatTools {
	private previewOpener?: (target: { resource?: URI; url?: string }) => Promise<void>;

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

	setPreviewOpener(opener: ((target: { resource?: URI; url?: string }) => Promise<void>) | undefined): void {
		this.previewOpener = opener;
	}

	get workspaceDescription(): string {
		return this.workspaceService.getWorkspace().folders.map(folder => folder.name).join(', ');
	}

	async attachment(resource: URI): Promise<IAIChatAttachment> {
		const stat = await this.fileService.resolve(resource, { resolveMetadata: true });
		if (stat.isDirectory) {
			const children = (stat.children || []).slice(0, 100).map(child => child.name + (child.isDirectory ? '/' : ''));
			return { uri: resource.toString(), kind: 'folder', label: basename(resource) + '/', content: `Attached folder listing: ${basename(resource)}\n\n${children.join('\n') || '(empty)'}${(stat.children?.length || 0) > 100 ? '\n[Listing truncated to 100 entries.]' : ''}`.slice(0, 20_000) };
		}
		if ((stat.size || 0) > 1_000_000) { throw new Error(localize('aiChat.largeAttachment', "This file is too large to attach. Attach a selection from the editor instead.")); }
		const reference = await this.modelService.createModelReference(resource);
		try {
			const model = reference.object.textEditorModel;
			const text = model.getValue();
			return { uri: resource.toString(), kind: 'file', label: basename(resource), content: `Attached file: ${basename(resource)}\n\n\`\`\`${model.getLanguageId()}\n${text.slice(0, 20_000)}\n\`\`\`${text.length > 20_000 ? '\n[Truncated to 20,000 characters.]' : ''}` };
		} finally { reference.dispose(); }
	}

	async execute(content: string, readFiles: Map<string, string>, token: CancellationToken): Promise<{ text: string; proposal?: IAIChatProposal; checklist?: readonly IAIChatTaskItem[] } | undefined> {
		const call = getAIChatToolCall(content);
		if (!call) { return undefined; }
		if (token.isCancellationRequested) { throw new CancellationError(); }
		if (call.tool === 'plan_tasks') {
			const checklist = normalizeTaskChecklist(call.steps);
			return { text: 'Task checklist updated cleanly.', checklist };
		}
		if (!this.trustService.isWorkspaceTrusted()) {
			throw new Error(localize('aiChat.trust', "Trust this workspace before using Agent tools."));
		}
		if (call.tool === 'open_preview') {
			const rawTarget = (call.url ?? call.path ?? '').trim();
			if (/^https?:\/\//i.test(rawTarget)) {
				const parsed = validateLocalPreviewUrl(rawTarget);
				if (this.previewOpener) {
					await this.previewOpener({ url: parsed });
				}
				return { text: `Opened live browser preview at ${parsed}. Users can inspect and comment on page elements with Ctrl+Shift+C.` };
			}
			const previewUri = this.resolvePath(rawTarget);
			await this.fileService.stat(previewUri);
			if (this.previewOpener) {
				await this.previewOpener({ resource: previewUri });
			} else {
				await this.editorService.openEditor({ resource: previewUri });
			}
			return { text: `Opened live browser preview for ${basename(previewUri)}. Users can inspect and comment on page elements with Ctrl+Shift+C.` };
		}
		const resource = this.resolvePath(call.path);
		if (call.tool === 'list_files') {
			if (call.recursive) {
				const entries = await this.walkFiles(resource, call.path.trim() === '.' || !call.path.trim() ? '' : call.path.trim().replace(/\\/g, '/').replace(/\/+$/, ''), 200, token);
				return { text: entries.join('\n') || '(empty)' };
			}
			const stat = await this.fileService.resolve(resource);
			return { text: (stat.children || []).slice(0, 100).map(child => child.name + (child.isDirectory ? '/' : '')).join('\n') || '(empty)' };
		}
		if (call.tool === 'search_text') {
			const query = typeof call.query === 'string' ? call.query.trim() : '';
			if (!query) { throw new Error(localize('aiChat.searchQueryRequired', "Enter a non-empty search query for search_text.")); }
			const matches = await this.searchTextInWorkspace(resource, call.path.trim() === '.' || !call.path.trim() ? '' : call.path.trim().replace(/\\/g, '/').replace(/\/+$/, ''), query, token);
			return { text: matches.join('\n') || 'No matches found.' };
		}
		if (call.tool === 'diagnostics') {
			const isRoot = !call.path.trim() || call.path.trim() === '.' || call.path.trim() === './';
			const markers = this.markerService.read(isRoot ? { take: 40 } : { resource, take: 40 });
			return { text: JSON.stringify(markers.map(marker => ({ file: basename(marker.resource), line: marker.startLineNumber, severity: marker.severity, message: marker.message }))) };
		}
		if (call.tool === 'write_file' || call.tool === 'create_file') {
			const nextContent = typeof call.content === 'string' ? call.content : typeof call.modified === 'string' ? call.modified : undefined;
			if (typeof nextContent !== 'string') {
				throw new Error(localize('aiChat.writeContentRequired', "write_file requires a string content field."));
			}
			let exists = false;
			try {
				await this.fileService.stat(resource);
				exists = true;
			} catch {
				exists = false;
			}
			if (!exists) {
				return {
					text: 'New file proposed for user review; it has NOT been applied.',
					proposal: { resource, original: '', modified: nextContent, isNewFile: true, state: 'pending' },
				};
			}
			const reference = await this.modelService.createModelReference(resource);
			try {
				if (token.isCancellationRequested) { throw new CancellationError(); }
				const original = reference.object.textEditorModel.getValue();
				if (original !== '' && readFiles.get(resource.toString()) !== original) {
					throw new Error(localize('aiChat.readFirst', "The file must be read again before proposing a change."));
				}
				return {
					text: 'Change proposed for user review; it has NOT been applied.',
					proposal: { resource, original, modified: nextContent, state: 'pending' },
				};
			} finally {
				reference.dispose();
			}
		}
		if (call.tool !== 'read_file' && call.tool !== 'propose_edit') {
			throw new Error(localize('aiChat.unknownTool', "This tool is not available. Agent supports listing folders, searching text, reading files, diagnostics, creating files, and reviewed edits."));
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
			if (typeof call.original !== 'string' || typeof call.modified !== 'string') {
				throw new Error(localize('aiChat.uniqueEdit', "The proposed edit must identify exactly one existing text span."));
			}
			let modified: string | undefined;
			if (call.original === '' && original === '') {
				modified = call.modified;
			} else if (call.original && original.split(call.original).length === 2) {
				modified = original.replace(call.original, () => call.modified!);
			} else if (call.original && original.includes('\r\n') && !call.original.includes('\r\n')) {
				const crlfOriginal = call.original.replace(/\r?\n/g, '\r\n');
				if (original.split(crlfOriginal).length === 2) {
					modified = original.replace(crlfOriginal, () => call.modified!.replace(/\r?\n/g, '\r\n'));
				}
			}
			if (modified === undefined) {
				throw new Error(localize('aiChat.uniqueEdit', "The proposed edit must identify exactly one existing text span."));
			}
			return { text: 'Change proposed for user review; it has NOT been applied.', proposal: { resource, original, modified, state: 'pending' } };
		} finally {
			reference.dispose();
		}
	}

	private async walkFiles(root: URI, prefix: string, limit: number, token: CancellationToken): Promise<string[]> {
		const results: string[] = [];
		const queue: { uri: URI; rel: string }[] = [{ uri: root, rel: prefix }];
		while (queue.length && results.length < limit) {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			const current = queue.shift()!;
			const stat = await this.fileService.resolve(current.uri);
			for (const child of stat.children || []) {
				if (results.length >= limit) { break; }
				if (child.isDirectory && IGNORED_DIRECTORIES.has(child.name)) { continue; }
				const rel = current.rel ? `${current.rel}/${child.name}` : child.name;
				results.push(rel + (child.isDirectory ? '/' : ''));
				if (child.isDirectory) {
					queue.push({ uri: child.resource, rel });
				}
			}
		}
		return results;
	}

	private async searchTextInWorkspace(root: URI, prefix: string, query: string, token: CancellationToken): Promise<string[]> {
		const needle = query.toLowerCase();
		const matches: string[] = [];
		const queue: { uri: URI; rel: string }[] = [{ uri: root, rel: prefix }];
		while (queue.length && matches.length < 50) {
			if (token.isCancellationRequested) { throw new CancellationError(); }
			const current = queue.shift()!;
			const stat = await this.fileService.resolve(current.uri, { resolveMetadata: true });
			if (!stat.isDirectory) {
				await this.searchFile(stat.resource, current.rel || basename(stat.resource), stat.size, needle, matches);
				continue;
			}
			for (const child of stat.children || []) {
				if (matches.length >= 50) { break; }
				if (child.isDirectory && IGNORED_DIRECTORIES.has(child.name)) { continue; }
				const rel = current.rel ? `${current.rel}/${child.name}` : child.name;
				if (child.isDirectory) {
					queue.push({ uri: child.resource, rel });
				} else {
					await this.searchFile(child.resource, rel, child.size, needle, matches);
				}
			}
		}
		return matches;
	}

	private async searchFile(resource: URI, rel: string, size: number | undefined, needle: string, matches: string[]): Promise<void> {
		if ((size || 0) > 512_000) { return; }
		try {
			const content = (await this.fileService.readFile(resource)).value;
			const text = content.toString();
			if (text.includes('\0')) { return; }
			const lines = text.split(/\r?\n/);
			for (let i = 0; i < lines.length && matches.length < 50; i++) {
				if (lines[i].toLowerCase().includes(needle)) {
					matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
				}
			}
		} catch { /* Ignore unreadable or binary files during workspace search. */ }
	}

	resolveWorkspaceUri(path: string): URI {
		return this.resolvePath(path);
	}

	private resolvePath(path: string): URI {
		const raw = path.trim().replace(/\\/g, '/');
		if (raw.startsWith('/') || raw.includes(':') || raw.split('/').includes('..') || raw.includes('\0')) {
			throw new Error(localize('aiChat.workspacePath', "Use a relative path inside the current workspace."));
		}
		const normalized = raw.replace(/\/+$/, '') || '.';
		const folders = this.workspaceService.getWorkspace().folders;
		const named = folders.find(folder => normalized === folder.name || normalized.startsWith(folder.name + '/'));
		const folder = named || folders[0];
		if (!folder) { throw new Error(localize('aiChat.workspaceRequired', "Open a workspace folder to use Agent tools.")); }
		if (normalized === '.' || (named && normalized === named.name)) {
			return folder.uri;
		}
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
		if (proposal.isNewFile) {
			let alreadyExists = false;
			try {
				await this.fileService.stat(proposal.resource);
				alreadyExists = true;
			} catch {
				alreadyExists = false;
			}
			if (alreadyExists) {
				throw new Error(localize('aiChat.staleNewFile', "This file already exists. Ask for a fresh proposal before applying it."));
			}
			await this.fileService.writeFile(proposal.resource, VSBuffer.fromString(proposal.modified));
			proposal.state = 'accepted';
			await this.editorService.openEditor({ resource: proposal.resource });
			return;
		}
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

function normalizeTaskChecklist(steps: readonly IAIChatTaskItem[] | undefined): IAIChatTaskItem[] {
	if (!Array.isArray(steps) || !steps.length) {
		throw new Error(localize('aiChat.invalidPlanTasks', "plan_tasks requires a non-empty array of steps."));
	}
	const valid = steps
		.filter(step => step && typeof step.title === 'string' && step.title.trim())
		.slice(0, 12)
		.map(step => ({
			title: step.title.trim().slice(0, 160),
			status: normalizeAIChatTaskStatus(step.status),
		}));
	if (!valid.length) {
		throw new Error(localize('aiChat.invalidPlanTasks', "plan_tasks requires a non-empty array of steps."));
	}
	return valid;
}

function validateLocalPreviewUrl(rawUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(localize('aiChat.invalidPreviewUrl', "Preview URL is invalid."));
	}
	const host = parsed.hostname.toLowerCase();
	const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
	if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !isLocal) {
		throw new Error(localize('aiChat.previewLocalOnly', "Live preview URLs must point to localhost or a relative workspace file."));
	}
	return parsed.toString();
}
