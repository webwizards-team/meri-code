/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../base/common/errors.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import { basename, dirname, joinPath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { IBulkEditService, ResourceTextEdit } from '../../../../editor/browser/services/bulkEditService.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { IAIChatCommandRequest, IAIChatCommandResult } from '../../../../platform/ai/common/aiApplications.js';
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

export interface IAIChatDelegateTaskSpec {
	readonly id?: string;
	readonly agentId: string;
	readonly title: string;
	readonly brief: string;
	readonly mode: 'read' | 'edit';
	readonly scopePaths?: readonly string[];
	readonly dependsOn?: readonly string[];
}

export interface IAIChatToolExecutionScope {
	readonly readOnly?: boolean;
	readonly allowedWritePaths?: readonly string[];
	readonly allowCommands?: boolean;
}

export interface IAIChatToolCall {
	tool: string;
	path: string;
	newPath?: string;
	command?: string;
	cwd?: string;
	timeoutMs?: number;
	recursive?: boolean;
	query?: string;
	original?: string;
	modified?: string;
	content?: string;
	steps?: readonly IAIChatTaskItem[];
	tasks?: readonly IAIChatDelegateTaskSpec[];
	url?: string;
	title?: string;
	question?: string;
	options?: readonly unknown[];
	multiSelect?: boolean;
	questions?: readonly unknown[];
}

/** Normalizes a workspace-relative path using forward slashes without trailing slashes. */
export function normalizeWorkspaceRelativePath(rawPath: string): string {
	const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
	return normalized || '.';
}

/** Checks whether a workspace-relative target path falls under at least one allowed scope path. */
export function isWorkspacePathInScope(targetPath: string, allowedPaths: readonly string[]): boolean {
	if (!allowedPaths.length) { return true; }
	const target = normalizeWorkspaceRelativePath(targetPath);
	for (const rawAllowed of allowedPaths) {
		const allowed = normalizeWorkspaceRelativePath(rawAllowed);
		if (allowed === '.' || target === allowed || target.startsWith(`${allowed}/`)) {
			return true;
		}
	}
	return false;
}

/** Returns whether two scope-path sets can touch overlapping files or directories. */
export function scopePathsMatchOrOverlap(first: readonly string[] | undefined, second: readonly string[] | undefined): boolean {
	const aList = first?.length ? first.map(normalizeWorkspaceRelativePath) : ['.'];
	const bList = second?.length ? second.map(normalizeWorkspaceRelativePath) : ['.'];
	for (const a of aList) {
		for (const b of bList) {
			if (a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) {
				return true;
			}
		}
	}
	return false;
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
		: (call?.tool === 'list_files' || call?.tool === 'search_text' || call?.tool === 'diagnostics' || call?.tool === 'plan_tasks' || call?.tool === 'ask_question' || call?.tool === 'delegate_tasks') && call.path === undefined ? '.'
			: call?.tool === 'run_command' && call.path === undefined ? (typeof call.cwd === 'string' && call.cwd.trim() ? call.cwd.trim() : '.')
				: call?.tool === 'open_preview' && typeof call.url === 'string' ? call.url
					: undefined;
	if (!call || typeof call.tool !== 'string' || typeof path !== 'string') {
		throw new Error(localize('aiChat.invalidTool', "The model requested an invalid tool. Try again with a more specific instruction."));
	}
	return {
		tool: call.tool,
		path,
		...(typeof call.newPath === 'string' ? { newPath: call.newPath } : {}),
		...(typeof call.command === 'string' ? { command: call.command } : {}),
		...(typeof call.cwd === 'string' ? { cwd: call.cwd } : {}),
		...(typeof call.timeoutMs === 'number' && Number.isFinite(call.timeoutMs) ? { timeoutMs: call.timeoutMs } : {}),
		recursive: call.recursive,
		query: call.query,
		original: call.original,
		modified: call.modified,
		content: call.content,
		steps: Array.isArray(call.steps) ? call.steps : undefined,
		...(Array.isArray(call.tasks) ? { tasks: normalizeDelegateTasks(call.tasks) } : {}),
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
	private commandRunner?: (request: IAIChatCommandRequest, token: CancellationToken) => Promise<IAIChatCommandResult>;
	private allowVirtualCommandWorkspace = true;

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

	/** Wires or overrides desktop command execution for run_command. */
	setCommandRunner(runner?: (request: IAIChatCommandRequest, token: CancellationToken) => Promise<IAIChatCommandResult>, allowVirtualWorkspace = true): void {
		this.commandRunner = runner;
		this.allowVirtualCommandWorkspace = allowVirtualWorkspace;
	}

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

	async execute(content: string, readFiles: Map<string, string>, token: CancellationToken, scope?: IAIChatToolExecutionScope): Promise<{ text: string; proposal?: IAIChatProposal; checklist?: readonly IAIChatTaskItem[] } | undefined> {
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
		const isWriteTool = call.tool === 'write_file' || call.tool === 'create_file' || call.tool === 'propose_edit' || call.tool === 'delete_file' || call.tool === 'rename_file';
		if (isWriteTool && scope?.readOnly) {
			throw new Error(localize('aiChat.readOnlyTeammate', "This teammate is in read-only mode and cannot modify files. Report your findings to Meri instead."));
		}
		const commandsAllowed = scope?.allowCommands !== false && (scope?.allowCommands === true || !scope?.readOnly);
		if (call.tool === 'run_command' && !commandsAllowed) {
			throw new Error(localize('aiChat.commandsDisallowed', "This teammate is not allowed to run workspace commands."));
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
		if (call.tool === 'run_command') {
			const command = typeof call.command === 'string' ? call.command.trim() : '';
			if (!command) {
				throw new Error(localize('aiChat.commandRequired', "run_command requires a non-empty command string."));
			}
			const cwdUri = this.resolvePath(call.cwd ?? call.path ?? '.');
			const cwdStat = await this.fileService.stat(cwdUri);
			if (!cwdStat.isDirectory) {
				throw new Error(localize('aiChat.commandCwdDirectory', "Command working directory must be an existing folder inside the workspace."));
			}
			const runner = this.commandRunner;
			if (!runner || (!this.allowVirtualCommandWorkspace && cwdUri.scheme !== 'file')) {
				throw new Error(localize('aiChat.desktopCommandRequired', "Running workspace commands requires the Meri Code desktop app with a local workspace folder."));
			}
			const timeoutMs = typeof call.timeoutMs === 'number' && Number.isFinite(call.timeoutMs)
				? Math.max(1000, Math.min(60_000, Math.round(call.timeoutMs)))
				: undefined;
			const commandResult = await runner({ command, cwd: cwdUri.fsPath || cwdUri.path, timeoutMs }, token);
			const status = commandResult.timedOut
				? `Exit code: ${commandResult.exitCode} (timed out)`
				: `Exit code: ${commandResult.exitCode}`;
			const output = commandResult.output?.trim() ? commandResult.output : '(no output)';
			return { text: `${status}\n${output}` };
		}
		const resource = this.resolvePath(call.path);
		if (isWriteTool && scope?.allowedWritePaths?.length) {
			if (!isWorkspacePathInScope(call.path, scope.allowedWritePaths) || (call.tool === 'rename_file' && typeof call.newPath === 'string' && !isWorkspacePathInScope(call.newPath, scope.allowedWritePaths))) {
				throw new Error(localize('aiChat.outsideScope', "Assigned scope restricts edits to: {0}.", scope.allowedWritePaths.join(', ')));
			}
		}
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
		if (call.tool === 'delete_file') {
			const stat = await this.fileService.stat(resource);
			if (stat.isDirectory) {
				throw new Error(localize('aiChat.deleteFileOnly', "delete_file only removes files, not folders."));
			}
			await this.fileService.del(resource);
			readFiles.delete(resource.toString());
			return { text: `Deleted ${call.path.trim()}.` };
		}
		if (call.tool === 'rename_file') {
			const rawTarget = typeof call.newPath === 'string' ? call.newPath.trim() : '';
			if (!rawTarget) {
				throw new Error(localize('aiChat.renameTargetRequired', "rename_file requires a newPath target inside the workspace."));
			}
			const targetUri = this.resolvePath(rawTarget);
			if (targetUri.toString() === resource.toString()) {
				return { text: `No change needed; ${call.path.trim()} is already at that path.` };
			}
			await this.fileService.createFolder(dirname(targetUri));
			await this.fileService.move(resource, targetUri, false);
			const cached = readFiles.get(resource.toString());
			if (cached !== undefined) {
				readFiles.delete(resource.toString());
				readFiles.set(targetUri.toString(), cached);
			}
			return { text: `Renamed ${call.path.trim()} to ${rawTarget}.` };
		}
		if (call.tool !== 'read_file' && call.tool !== 'propose_edit') {
			throw new Error(localize('aiChat.unknownTool', "This tool is not available. Agent supports listing folders, searching text, reading files, diagnostics, creating files, reviewed edits, renaming/deleting files, and running workspace commands."));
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

function normalizeDelegateTasks(tasks: readonly unknown[] | undefined): IAIChatDelegateTaskSpec[] | undefined {
	if (!Array.isArray(tasks) || !tasks.length) { return undefined; }
	const valid: IAIChatDelegateTaskSpec[] = [];
	for (const raw of tasks) {
		if (!raw || typeof raw !== 'object') { continue; }
		const item = raw as Record<string, unknown>;
		const agentId = typeof item.agentId === 'string' && item.agentId.trim() ? item.agentId.trim().slice(0, 64)
			: typeof item.agent === 'string' && item.agent.trim() ? item.agent.trim().slice(0, 64)
				: '';
		const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 160) : '';
		const brief = typeof item.brief === 'string' && item.brief.trim()
			? item.brief.trim().slice(0, 4_000)
			: typeof item.prompt === 'string' && item.prompt.trim()
				? item.prompt.trim().slice(0, 4_000)
				: '';
		if (!agentId || !title || !brief) { continue; }
		const rawScopes = Array.isArray(item.scopePaths) ? item.scopePaths : Array.isArray(item.files) ? item.files : [];
		const scopePaths = rawScopes
			.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
			.slice(0, 8)
			.map(p => normalizeWorkspaceRelativePath(p))
			.filter(p => !p.startsWith('/') && !p.includes(':') && !p.split('/').includes('..'));
		const dependsOn = Array.isArray(item.dependsOn)
			? item.dependsOn.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).slice(0, 4).map(d => d.trim().slice(0, 64))
			: undefined;
		valid.push({
			...(typeof item.id === 'string' && item.id.trim() ? { id: item.id.trim().slice(0, 64) } : {}),
			agentId,
			title,
			brief,
			mode: item.mode === 'edit' ? 'edit' : 'read',
			...(scopePaths.length ? { scopePaths } : {}),
			...(dependsOn?.length ? { dependsOn } : {}),
		});
		if (valid.length >= 4) { break; }
	}
	return valid.length ? valid : undefined;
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
