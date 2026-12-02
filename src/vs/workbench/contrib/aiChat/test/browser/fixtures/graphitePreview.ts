/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../../../base/common/buffer.js';
import { mainWindow } from '../../../../../../base/browser/window.js';
import { Disposable } from '../../../../../../base/common/lifecycle.js';
import { onUnexpectedError } from '../../../../../../base/common/errors.js';
import { URI } from '../../../../../../base/common/uri.js';
import { IFileService } from '../../../../../../platform/files/common/files.js';
import { InMemoryFileSystemProvider } from '../../../../../../platform/files/common/inMemoryFilesystemProvider.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../../../common/contributions.js';
import { IEditorService } from '../../../../../services/editor/common/editorService.js';

/** A disposable sample workspace, loaded exclusively by test/graphite/preview.mjs. */
class GraphitePreview extends Disposable {
	constructor(
		@IFileService fileService: IFileService,
		@IEditorService editorService: IEditorService,
	) {
		super();
		const provider = this._register(new InMemoryFileSystemProvider());
		this._register(fileService.registerProvider('graphite-preview', provider));
		const root = URI.parse('graphite-preview:/workspace');
		void (async () => {
			await provider.mkdir(root);
			await provider.mkdir(URI.joinPath(root, 'src'));
			const files = {
				'src/workspace.ts': 'export interface Workspace {\n\tname: string;\n\tfiles: readonly string[];\n}\n\n/** Keep the editor at the center of the work. */\nexport function createWorkspace(name: string): Workspace {\n\treturn {\n\t\tname,\n\t\tfiles: [],\n\t};\n}\n\nconst workspace = createWorkspace("Meri Code");\nconsole.log(workspace.name);\n',
				'src/settings.json': '{\n\t"appearance": "graphite",\n\t"density": "comfortable",\n\t"assistant": { "mode": "chat" }\n}\n',
				'README.md': '# Meri Code\n\nA focused workspace for code and ideas.\n\nسلام! متن فارسی در کنار `createWorkspace()` و مسیر `src/workspace.ts`.\n',
			};
			for (const [name, content] of Object.entries(files)) {
				await provider.writeFile(URI.joinPath(root, name), VSBuffer.fromString(content).buffer, { create: true, overwrite: true, unlock: false, atomic: false });
			}
			if (!new URL(mainWindow.location.href).searchParams.has('home')) {
				await editorService.openEditor({ resource: URI.joinPath(root, 'src/workspace.ts'), options: { pinned: true } });
			}
		})().catch(onUnexpectedError);
	}
}

registerWorkbenchContribution2('workbench.test.graphitePreview', GraphitePreview, WorkbenchPhase.BlockStartup);
