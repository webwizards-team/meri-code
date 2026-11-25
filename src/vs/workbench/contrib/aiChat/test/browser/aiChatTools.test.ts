/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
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
import { AIChatTools } from '../../browser/aiChatTools.js';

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
});
