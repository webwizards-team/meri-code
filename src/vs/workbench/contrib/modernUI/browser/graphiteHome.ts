/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, Dimension, EventType, reset } from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { ColorScheme } from '../../../../platform/theme/common/theme.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorSerializer, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroupsService, IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchEnvironmentService } from '../../../services/environment/common/environmentService.js';
import { IHistoryService } from '../../../services/history/common/history.js';

class GraphiteHomeInput extends EditorInput {
	static readonly ID = 'workbench.input.graphiteHome';
	override get typeId(): string { return GraphiteHomeInput.ID; }
	readonly resource = undefined;
	override getName(): string { return localize('graphite.home', "Home"); }
	override getIcon(): ThemeIcon { return Codicon.home; }
	override matches(other: EditorInput | IUntypedEditorInput): boolean { return other instanceof GraphiteHomeInput; }
}

class GraphiteHomeSerializer implements IEditorSerializer {
	canSerialize(): boolean { return true; }
	serialize(): string { return ''; }
	deserialize(instantiationService: IInstantiationService): EditorInput {
		return instantiationService.createInstance(GraphiteHomeInput);
	}
}

/** A real editor tab: participates in editor groups, restoration, and normal keyboard navigation. */
class GraphiteHomePage extends EditorPane {
	static readonly ID = 'workbench.editor.graphiteHome';
	private container: HTMLElement | undefined;
	private readonly contentDisposables = this._register(new DisposableStore());

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IWorkspaceContextService private readonly workspaceService: IWorkspaceContextService,
		@IHistoryService private readonly historyService: IHistoryService,
		@IEditorService private readonly editorService: IEditorService,
		@ICommandService private readonly commandService: ICommandService,
		@IKeybindingService private readonly keybindingService: IKeybindingService,
		@ILabelService private readonly labelService: ILabelService,
	) {
		super(GraphiteHomePage.ID, group, telemetryService, themeService, storageService);
		this._register(workspaceService.onDidChangeWorkspaceFolders(() => this.render()));
		this._register(themeService.onDidColorThemeChange(() => {
			if (this.isVisible()) { this.render(); }
		}));
	}

	protected createEditor(parent: HTMLElement): void {
		this.container = append(parent, $('section.graphite-home', { 'aria-label': localize('graphite.homeLabel', "Meri Code Home"), tabindex: '0' }));
	}

	protected override setEditorVisible(visible: boolean): void {
		if (visible) {
			this.render();
		}
	}

	private render(): void {
		if (!this.container) {
			return;
		}
		this.contentDisposables.clear();
		reset(this.container);
		const content = append(this.container, $('.graphite-home-content'));
		const hero = append(content, $('.graphite-home-hero'));
		const masthead = append(hero, $('header.graphite-home-masthead'));
		const brandWrap = append(masthead, $('.graphite-home-brand'));
		append(brandWrap, $('span.graphite-home-wordmark', undefined, 'Meri Code'));
		append(brandWrap, $('span.graphite-home-kicker', undefined, localize('graphite.workspaceLabel', "Your development workspace")));
		const isDarkTheme = this.themeService.getColorTheme().type !== ColorScheme.LIGHT;
		append(masthead, $('span.graphite-home-theme-chip', undefined, isDarkTheme ? localize('graphite.darkThemeChip', "Meri Dark") : localize('graphite.lightThemeChip', "Meri Light")));
		const folders = this.workspaceService.getWorkspace().folders;
		append(hero, $('h1', undefined, folders.length === 1 ? folders[0].name : localize('graphite.homeTitle', "Space for your next idea.")));
		append(hero, $('p.graphite-home-intro', undefined, localize('graphite.homeIntro', "Pick up where you left off, explore your project, or work through an idea with your assistant.")));

		const actions = append(hero, $('.graphite-home-actions'));
		this.commandButton(actions, localize('graphite.openProject', "Open Project"), 'workbench.action.files.openFolder', Codicon.folderOpened, true);
		this.commandButton(actions, localize('graphite.findFile', "Find a File"), 'workbench.action.quickOpen', Codicon.search);
		this.commandButton(actions, localize('graphite.askAssistant', "Ask AI"), 'workbench.action.aiChat.open', Codicon.sparkle);

		const columns = append(content, $('.graphite-home-columns'));
		const recent = append(columns, $('section.graphite-home-section', { 'aria-label': localize('graphite.continue', "Continue Working") }));
		const recentHead = append(recent, $('.graphite-home-section-head'));
		append(recentHead, $('h2', undefined, localize('graphite.continue', "Continue Working")));
		const seen = new Set<string>();
		const files = this.historyService.getHistory().flatMap(editor => {
			const resource = editor.resource;
			if (!resource || !this.workspaceService.isInsideWorkspace(resource) || seen.has(resource.toString())) {
				return [];
			}
			seen.add(resource.toString());
			return [resource];
		}).slice(0, 5);
		for (const resource of files) {
			const button = this.button(recent, this.labelService.getUriBasenameLabel(resource), Codicon.fileCode, () => this.editorService.openEditor({ resource, options: { pinned: true } }));
			append(button, $('span.graphite-home-path', undefined, this.labelService.getUriLabel(resource, { relative: true })));
		}
		if (!files.length) {
			append(recent, $('p.graphite-home-empty', undefined, localize('graphite.noRecentFiles', "Files you open in this project will appear here.")));
			this.commandButton(recent, localize('graphite.browseFiles', "Browse Project Files"), 'workbench.view.explorer', Codicon.files);
		}
		const project = append(columns, $('section.graphite-home-section', { 'aria-label': localize('graphite.project', "Project") }));
		const projectHead = append(project, $('.graphite-home-section-head'));
		append(projectHead, $('h2', undefined, localize('graphite.project', "Project")));
		for (const folder of folders.slice(0, 5)) {
			const button = this.commandButton(project, folder.name, 'workbench.view.explorer', Codicon.folder);
			append(button, $('span.graphite-home-path', undefined, this.labelService.getUriLabel(folder.uri)));
		}
		if (!folders.length) {
			append(project, $('p.graphite-home-empty', undefined, localize('graphite.noProject', "Open a folder to bring your files and tools together.")));
		}
		this.commandButton(project, localize('graphite.recentProjects', "Recent Projects"), 'workbench.action.openRecent', Codicon.history);
		this.commandButton(project, localize('graphite.newFile', "New File"), 'workbench.action.files.newUntitledFile', Codicon.newFile);

		const footer = append(content, $('footer.graphite-home-footer'));
		append(footer, $('span', undefined, localize('graphite.toolsLabel', "Workspace & Preferences")));
		this.commandButton(footer, isDarkTheme ? localize('graphite.switchToLight', "Switch to Light") : localize('graphite.switchToDark', "Switch to Dark"), 'workbench.action.graphite.toggleTheme', Codicon.colorMode);
		this.commandButton(footer, localize('graphite.allCommands', "All Commands"), 'workbench.action.showCommands', Codicon.terminal);
		this.commandButton(footer, localize('graphite.customize', "Customize"), 'workbench.action.openSettings', Codicon.settingsGear);
	}

	private commandButton(parent: HTMLElement, label: string, command: string, icon: ThemeIcon, primary = false): HTMLButtonElement {
		const button = this.button(parent, label, icon, () => this.commandService.executeCommand(command));
		button.classList.toggle('primary', primary);
		const shortcut = this.keybindingService.lookupKeybinding(command)?.getLabel();
		if (shortcut) {
			append(button, $('kbd', undefined, shortcut));
		}
		return button;
	}

	private button(parent: HTMLElement, label: string, icon: ThemeIcon, run: () => Promise<object | void | undefined>): HTMLButtonElement {
		const button = append(parent, $<HTMLButtonElement>('button.graphite-home-button', { type: 'button' }));
		append(button, $('span' + ThemeIcon.asCSSSelector(icon), { 'aria-hidden': 'true' }));
		append(button, $('span.graphite-home-button-label', undefined, label));
		this.contentDisposables.add(addDisposableListener(button, EventType.CLICK, () => run().catch(onUnexpectedError)));
		return button;
	}

	layout(dimension: Dimension): void {
		if (this.container) {
			this.container.style.width = `${dimension.width}px`;
			this.container.style.height = `${dimension.height}px`;
		}
	}

	override focus(): void {
		super.focus();
		this.container?.focus();
	}
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(GraphiteHomePage, GraphiteHomePage.ID, localize('graphite.home', "Home")),
	[new SyncDescriptor(GraphiteHomeInput)]
);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(GraphiteHomeInput.ID, GraphiteHomeSerializer);

registerAction2(class extends Action2 {
	constructor() {
		super({ id: 'workbench.action.graphite.home', title: localize2('graphite.homeCommand', "Meri Code: Open Home"), f1: true });
	}
	async run(accessor: ServicesAccessor): Promise<void> {
		const editorService = accessor.get(IEditorService);
		const input = editorService.editors.find(editor => editor instanceof GraphiteHomeInput) ?? accessor.get(IInstantiationService).createInstance(GraphiteHomeInput);
		await editorService.openEditor(input, { pinned: true, revealIfOpened: true });
	}
});

/** Startup only supplies an empty editor area; restored work and explicit startup choices win. */
class GraphiteHomeStartup extends Disposable {
	constructor(
		@IConfigurationService configurationService: IConfigurationService,
		@IEditorService editorService: IEditorService,
		@IEditorGroupsService editorGroupsService: IEditorGroupsService,
		@ICommandService commandService: ICommandService,
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
	) {
		super();
		void editorGroupsService.whenReady.then(async () => {
			const startup = configurationService.inspect<string>('workbench.startupEditor');
			if (!this._store.isDisposed && configurationService.getValue<boolean>('graphite.enabled') && configurationService.getValue<boolean>('graphite.homeOnStartup') && !environmentService.skipWelcome && !editorService.activeEditor && !startup.userValue && !startup.workspaceValue && !startup.workspaceFolderValue) {
				await commandService.executeCommand('workbench.action.graphite.home');
			}
		}).catch(onUnexpectedError);
	}
}
registerWorkbenchContribution2('workbench.contrib.graphiteHomeStartup', GraphiteHomeStartup, WorkbenchPhase.AfterRestored);
