/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { URI } from '../../../../../base/common/uri.js';
import { IBulkEditService } from '../../../../../editor/browser/services/bulkEditService.js';
import { ILanguageService } from '../../../../../editor/common/languages/language.js';
import { IResolvedTextEditorModel, ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { createTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { IMarkerService } from '../../../../../platform/markers/common/markers.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../../platform/workspace/common/workspaceTrust.js';
import { testWorkspace } from '../../../../../platform/workspace/test/common/testWorkspace.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { AIChatTools, getAIChatToolCall } from '../../browser/aiChatTools.js';

suite('AI Chat workspace tools', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function setupTools() {
		const instantiation = store.add(new TestInstantiationService());
		const model = store.add(createTextModel('const value = 1;'));
		const resolved = new class extends mock<IResolvedTextEditorModel>() {
			override readonly textEditorModel = model;
			override isReadonly(): boolean { return false; }
		};
		let reads = 0;
		let edits = 0;
		instantiation.stub(IFileService, {}, 'stat', async () => ({ size: model.getValueLength() }));
		instantiation.stub(ITextModelService, {}, 'createModelReference', async () => { reads++; return { object: resolved, dispose: () => { } }; });
		instantiation.stub(ILanguageService, {});
		instantiation.stub(IBulkEditService, {}, 'apply', async () => { edits++; return { isApplied: true, ariaSummary: '' }; });
		instantiation.stub(IEditorService, {}, 'openEditor', async () => undefined);
		instantiation.stub(IMarkerService, {}, 'read', () => []);
		instantiation.stub(IWorkspaceContextService, {}, 'getWorkspace', () => testWorkspace(URI.parse('file:///workspace')));
		instantiation.stub(IWorkspaceTrustManagementService, { isWorkspaceTrusted: () => true });
		return { tools: instantiation.createInstance(AIChatTools), model, instantiation, counts: () => ({ reads, edits }) };
	}

	const request = (tool: string, path: string, extra = {}) => '```ide-tool\n' + JSON.stringify({ tool, path, ...extra }) + '\n```';

	test('rejects absolute and escaping paths before reading a file', async () => {
		const { tools, counts } = setupTools();
		for (const path of ['../secret', 'src/../../secret', '/secret', 'C:\\secret', 'https://example.com']) {
			await assert.rejects(tools.execute(request('read_file', path), new Map(), CancellationToken.None), /relative path/);
		}
		assert.deepStrictEqual(counts(), { reads: 0, edits: 0 });
	});

	test('requires a read and a unique text span, then proposes without changing the file', async () => {
		const { tools, model, counts } = setupTools();
		const reads = new Map<string, string>();
		await assert.rejects(tools.execute(request('propose_edit', 'main.ts', { original: '1', modified: '2' }), reads, CancellationToken.None), /read again/);
		await tools.execute(request('read_file', 'main.ts'), reads, CancellationToken.None);
		await assert.rejects(tools.execute(request('propose_edit', 'main.ts', { original: 'missing', modified: '2' }), reads, CancellationToken.None), /exactly one/);
		const result = await tools.execute(request('propose_edit', 'main.ts', { original: '1', modified: '2' }), reads, CancellationToken.None);
		assert.deepStrictEqual({ source: model.getValue(), proposed: result?.proposal?.modified, edits: counts().edits }, { source: 'const value = 1;', proposed: 'const value = 2;', edits: 0 });
	});

	test('refuses stale proposals and tools in an untrusted workspace', async () => {
		const { tools, model, instantiation, counts } = setupTools();
		const reads = new Map<string, string>();
		await tools.execute(request('read_file', 'main.ts'), reads, CancellationToken.None);
		const result = await tools.execute(request('propose_edit', 'main.ts', { original: '1', modified: '2' }), reads, CancellationToken.None);
		model.setValue('const value = 3;');
		await assert.rejects(tools.accept(result!.proposal!), /file changed/);
		instantiation.stub(IWorkspaceTrustManagementService, 'isWorkspaceTrusted', () => false);
		await assert.rejects(tools.execute(request('read_file', 'main.ts'), reads, CancellationToken.None), /Trust this workspace/);
		assert.strictEqual(counts().edits, 0);
	});

	test('attaches a bounded folder listing without reading the contents of its files', async () => {
		const { tools, instantiation, counts } = setupTools();
		instantiation.stub(IFileService, {}, 'resolve', async () => ({
			isDirectory: true,
			children: Array.from({ length: 101 }, (_, index) => ({ name: `entry-${index}`, isDirectory: index === 0 })),
		}));
		const attachment = await tools.attachment(URI.parse('file:///workspace/src'));
		assert.deepStrictEqual({ label: attachment.label, first: attachment.content.includes('entry-0/'), omitted: !attachment.content.includes('entry-100'), truncated: attachment.content.includes('100 entries'), reads: counts().reads }, {
			label: 'src/', first: true, omitted: true, truncated: true, reads: 0,
		});
	});

	test('refuses large attachments before opening a text model', async () => {
		const { tools, instantiation, counts } = setupTools();
		instantiation.stub(IFileService, {}, 'resolve', async () => ({ isDirectory: false, size: 1_000_001 }));
		await assert.rejects(tools.attachment(URI.parse('file:///workspace/large.txt')), /too large/);
		assert.strictEqual(counts().reads, 0);
	});

	test('creates new files with write_file and applies CRLF-tolerant edits', async () => {
		const { tools, instantiation } = setupTools();
		const written: { uri: string; content: string }[] = [];
		instantiation.stub(IFileService, {}, 'stat', async (resource: URI) => {
			if (resource.path.endsWith('landing.html')) { throw new Error('ENOENT'); }
			return { size: 16 };
		});
		instantiation.stub(IFileService, {}, 'writeFile', async (resource: URI, content: VSBuffer) => {
			written.push({ uri: resource.toString(), content: content.toString() });
			return {} as never;
		});
		const created = await tools.execute(request('write_file', 'src/landing.html', { content: '<h1>Graphite</h1>' }), new Map(), CancellationToken.None);
		assert.strictEqual(created?.proposal?.isNewFile, true);
		await tools.accept(created!.proposal!);
		assert.deepStrictEqual({ state: created!.proposal!.state, written }, {
			state: 'accepted',
			written: [{ uri: 'file:///workspace/src/landing.html', content: '<h1>Graphite</h1>' }],
		});

		const crlfModel = store.add(createTextModel('const a = 1;\r\nconst b = 2;'));
		instantiation.stub(ITextModelService, {}, 'createModelReference', async () => ({
			object: { textEditorModel: crlfModel, isReadonly: () => false } as never,
			dispose: () => { },
		}));
		const reads = new Map<string, string>();
		await tools.execute(request('read_file', 'crlf.ts'), reads, CancellationToken.None);
		const edited = await tools.execute(request('propose_edit', 'crlf.ts', { original: 'const a = 1;\nconst b = 2;', modified: 'const a = 10;\nconst b = 2;' }), reads, CancellationToken.None);
		assert.strictEqual(edited?.proposal?.modified, 'const a = 10;\r\nconst b = 2;');
	});

	test('lists workspace root recursively and searches workspace text', async () => {
		const { tools, instantiation } = setupTools();
		instantiation.stub(IFileService, {}, 'resolve', async (resource: URI) => {
			if (resource.path === '/workspace') {
				return {
					isDirectory: true, resource,
					children: [
						{ name: 'src', isDirectory: true, resource: URI.parse('file:///workspace/src') },
						{ name: 'node_modules', isDirectory: true, resource: URI.parse('file:///workspace/node_modules') },
					],
				};
			}
			return {
				isDirectory: true, resource,
				children: [{ name: 'app.ts', isDirectory: false, size: 30, resource: URI.parse('file:///workspace/src/app.ts') }],
			};
		});
		instantiation.stub(IFileService, {}, 'readFile', async () => ({ value: VSBuffer.fromString('export const landingTitle = "Graphite";') }));
		const list = await tools.execute(request('list_files', '.', { recursive: true }), new Map(), CancellationToken.None);
		const search = await tools.execute(request('search_text', '.', { query: 'landingTitle' }), new Map(), CancellationToken.None);
		assert.deepStrictEqual({ hasApp: list?.text.includes('src/app.ts'), skippedModules: !list?.text.includes('node_modules'), search: search?.text }, {
			hasApp: true, skippedModules: true, search: 'src/app.ts:1: export const landingTitle = "Graphite";',
		});
	});

	test('validates plan_tasks checklists and opens local workspace or localhost previews via open_preview', async () => {
		const { tools } = setupTools();
		await assert.rejects(tools.execute('```ide-tool\n{"tool":"plan_tasks","steps":[]}\n```', new Map(), CancellationToken.None), /non-empty array/);
		const planned = await tools.execute('```ide-tool\n' + JSON.stringify({
			tool: 'plan_tasks',
			steps: [
				{ title: '  Inspect structure  ', status: 'done' },
				{ title: 'Style primary CTA', status: 'in_progress' },
				{ title: 'Check contrast', status: 'unknown' },
			],
		}) + '\n```', new Map(), CancellationToken.None);
		assert.deepStrictEqual(planned?.checklist, [
			{ title: 'Inspect structure', status: 'done' },
			{ title: 'Style primary CTA', status: 'in_progress' },
			{ title: 'Check contrast', status: 'pending' },
		]);

		const openedTargets: { resource?: string; url?: string }[] = [];
		tools.setPreviewOpener(async target => {
			openedTargets.push({ resource: target.resource?.toString(), url: target.url });
		});

		const filePreview = await tools.execute(request('open_preview', 'login.html'), new Map(), CancellationToken.None);
		assert.ok(filePreview?.text.includes('login.html'));
		const localPreview = await tools.execute('```ide-tool\n{"tool":"open_preview","url":"http://127.0.0.1:5173/login"}\n```', new Map(), CancellationToken.None);
		assert.ok(localPreview?.text.includes('http://127.0.0.1:5173/login'));
		assert.deepStrictEqual(openedTargets, [
			{ resource: 'file:///workspace/login.html', url: undefined },
			{ resource: undefined, url: 'http://127.0.0.1:5173/login' },
		]);

		await assert.rejects(tools.execute('```ide-tool\n{"tool":"open_preview","url":"https://example.com"}\n```', new Map(), CancellationToken.None), /localhost/);
		await assert.rejects(tools.execute(request('open_preview', '../secret.html'), new Map(), CancellationToken.None), /relative path/);
	});

	test('parses and executes inline unfenced and single-line fenced ide-tool blocks cleanly', async () => {
		const { tools, counts } = setupTools();
		assert.deepStrictEqual(
			getAIChatToolCall('...and visual structure.ide-tool {"tool":"read_file","path":"src/workspace.ts"}'),
			{
				tool: 'read_file',
				path: 'src/workspace.ts',
				recursive: undefined,
				query: undefined,
				original: undefined,
				modified: undefined,
				content: undefined,
				steps: undefined,
				url: undefined,
			},
		);
		assert.deepStrictEqual(
			getAIChatToolCall('Inspecting.```ide-tool {"tool":"list_files"} ```')?.tool,
			'list_files',
		);
		assert.strictEqual(getAIChatToolCall('Use ide-tool blocks without braces to mention tools.'), undefined);
		assert.throws(() => getAIChatToolCall('```ide-tool\n{broken json}\n```'), SyntaxError);
		assert.throws(() => getAIChatToolCall('Checking.ide-tool {"path":"src/workspace.ts"}'), /invalid tool/i);

		const readResult = await tools.execute('Checking structure.ide-tool {"tool":"read_file","path":"src/workspace.ts"}', new Map(), CancellationToken.None);
		assert.ok(readResult?.text.includes('const value = 1;'));
		assert.strictEqual(counts().reads, 1);
	});

	test('parses structured and shorthand ask_question tool blocks cleanly', () => {
		const structured = getAIChatToolCall('```ide-tool\n{"tool":"ask_question","title":"Auth Choice","questions":[{"question":"Which method?","options":[{"label":"Email","recommended":true},"OAuth"]}]}\n```');
		assert.strictEqual(structured?.tool, 'ask_question');
		assert.strictEqual(structured?.path, '.');
		assert.strictEqual(structured?.title, 'Auth Choice');
		assert.strictEqual(structured?.questions?.length, 1);

		const shorthand = getAIChatToolCall('Checking preference.ide-tool {"tool":"ask_question","question":"Dark or light?","options":["Dark (Recommended)","Light"]}');
		assert.strictEqual(shorthand?.tool, 'ask_question');
		assert.strictEqual(shorthand?.question, 'Dark or light?');
		assert.deepStrictEqual(shorthand?.options, ['Dark (Recommended)', 'Light']);
	});
});
