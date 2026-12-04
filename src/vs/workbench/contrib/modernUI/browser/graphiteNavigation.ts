/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, EventType } from '../../../../base/browser/dom.js';
import { getDefaultHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ViewContainerLocation } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { IPaneCompositePartService } from '../../../services/panecomposite/browser/panecomposite.js';
import { ITitleService } from '../../../services/title/browser/titleService.js';
import { createAIChatMascot } from '../../aiChat/browser/aiChatMascot.js';
import { DEFAULT_AI_CHAT_AGENT } from '../../aiChat/common/aiChatAgents.js';

interface IGraphiteTool extends IQuickPickItem {
	readonly command: string;
}

/** Project navigation uses native commands and leaves contributed views in the native view switcher. */
class GraphiteNavigation extends Disposable {
	private readonly controls = this._register(new DisposableStore());
	private readonly buttons = new Map<string, HTMLButtonElement>();

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@ICommandService private readonly commandService: ICommandService,
		@IPaneCompositePartService private readonly paneCompositeService: IPaneCompositePartService,
		@IEditorService private readonly editorService: IEditorService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IKeybindingService private readonly keybindingService: IKeybindingService,
		@IHoverService private readonly hoverService: IHoverService,
		@ITitleService private readonly titleService: ITitleService,
	) {
		super();
		this._register(configurationService.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('graphite') || event.affectsConfiguration('window.titleBarStyle')) {
				this.render();
			}
		}));
		this._register(paneCompositeService.onDidPaneCompositeOpen(() => this.updateActive()));
		this._register(paneCompositeService.onDidPaneCompositeClose(() => this.updateActive()));
		this._register(editorService.onDidActiveEditorChange(() => this.updateActive()));
		this._register(layoutService.onDidChangePartVisibility(() => this.updateActive()));
		this.render();
	}

	private render(): void {
		this.controls.clear();
		this.buttons.clear();
		if (!this.configurationService.getValue<boolean>('graphite.enabled') || !this.configurationService.getValue<boolean>('graphite.workspaceNavigation')) {
			return;
		}
		const navigation = $('nav.graphite-navigation', { 'aria-label': localize('graphite.navigation', "Project Navigation") });
		if (!this.titleService.registerNavigationControl) {
			return;
		}
		this.controls.add(this.titleService.registerNavigationControl(navigation));
		const actions = [
			{ id: 'workbench.action.graphite.home', label: 'Meri Code', icon: Codicon.layers, view: 'home' },
			{ id: 'workbench.view.explorer', label: localize('graphite.files', "Files"), icon: Codicon.files, view: 'workbench.view.explorer' },
			{ id: 'workbench.view.search', label: localize('graphite.search', "Search"), icon: Codicon.search, view: 'workbench.view.search' },
			{ id: 'workbench.view.scm', label: localize('graphite.changes', "Changes"), icon: Codicon.sourceControl, view: 'workbench.view.scm' },
			{ id: 'tools', label: localize('graphite.tools', "Tools"), icon: Codicon.ellipsis, view: 'tools' },
		];
		let navGroup: HTMLElement | undefined;
		for (const action of actions) {
			const isHome = action.view === 'home';
			const parent = isHome ? navigation : (navGroup ??= append(navigation, $('.graphite-nav-group')));
			const label = isHome ? localize('graphite.openHome', "Meri Code Home") : action.label;
			const button = append(parent, $<HTMLButtonElement>('button.graphite-nav-button', { type: 'button', 'aria-label': label }));
			button.classList.toggle('graphite-brand', isHome);
			if (isHome) {
				const logo = append(button, $('span.graphite-brand-logo', { 'aria-hidden': 'true' }));
				const mascot = this.controls.add(createAIChatMascot({
					agent: DEFAULT_AI_CHAT_AGENT,
					size: 20,
					state: 'idle',
					interactive: false,
					shadow: false,
					decorative: true,
				}));
				logo.appendChild(mascot.element);
			} else {
				append(button, $('span' + ThemeIcon.asCSSSelector(action.icon), { 'aria-hidden': 'true' }));
			}
			append(button, $('span.graphite-nav-label', undefined, action.label));
			if (isHome) {
				append(navigation, $('span.graphite-nav-divider', { 'aria-hidden': 'true' }));
			}
			this.buttons.set(action.view, button);
			this.controls.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), button, () => {
				const binding = this.keybindingService.lookupKeybinding(action.id)?.getLabel();
				return binding ? localize('graphite.navigationShortcut', "{0} ({1})", label, binding) : label;
			}));
			this.controls.add(addDisposableListener(button, EventType.CLICK, () => {
				const result = action.id === 'tools' ? this.openTools() : this.commandService.executeCommand(action.id);
				result.catch(onUnexpectedError);
			}));
		}
		this.updateActive();
	}

	private updateActive(): void {
		const activeView = this.layoutService.isVisible(Parts.SIDEBAR_PART) ? this.paneCompositeService.getActivePaneComposite(ViewContainerLocation.Sidebar)?.getId() : undefined;
		for (const [id, button] of this.buttons) {
			const active = id === 'home' ? this.editorService.activeEditor?.typeId === 'workbench.input.graphiteHome' : id === activeView;
			button.classList.toggle('active', active);
			button.setAttribute('aria-pressed', String(active));
		}
	}

	private async openTools(): Promise<void> {
		const tools: IGraphiteTool[] = [
			{ label: localize('graphite.terminal', "Terminal"), command: 'workbench.action.terminal.toggleTerminal' },
			{ label: localize('graphite.run', "Run and Debug"), command: 'workbench.view.debug' },
			{ label: localize('graphite.extensions', "Extensions"), command: 'workbench.view.extensions' },
			{ label: localize('graphite.assistant', "AI Chat"), command: 'workbench.action.aiChat.open' },
			{ label: localize('graphite.toggleTheme', "Switch Light / Dark Theme"), command: 'workbench.action.graphite.toggleTheme' },
			{ label: localize('graphite.views', "All Views"), command: 'workbench.action.openView' },
			{ label: localize('graphite.commands', "Command Palette"), command: 'workbench.action.showCommands' },
			{ label: localize('graphite.settings', "Settings"), command: 'workbench.action.openSettings' },
		];
		const selected = await this.quickInputService.pick(tools.map(tool => ({ ...tool, detail: this.keybindingService.lookupKeybinding(tool.command)?.getLabel() ?? undefined })), {
			placeHolder: localize('graphite.toolsPlaceholder', "Open a development tool"),
			matchOnDetail: true,
		});
		if (selected) {
			await this.commandService.executeCommand(selected.command);
		}
	}
}

registerWorkbenchContribution2('workbench.contrib.graphiteNavigation', GraphiteNavigation, WorkbenchPhase.AfterRestored);
