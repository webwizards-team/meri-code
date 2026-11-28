/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/aiChat.css';
import * as dom from '../../../../base/browser/dom.js';
import { IRenderedMarkdown } from '../../../../base/browser/markdownRenderer.js';
import { getDefaultHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { DisposableStore, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isWeb } from '../../../../base/common/platform.js';
import { basename } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { getCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorMarkdownCodeBlockRenderer } from '../../../../editor/browser/widget/markdownRenderer/browser/editorMarkdownCodeBlockRenderer.js';
import { localize } from '../../../../nls.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IMarkdownRendererService } from '../../../../platform/markdown/browser/markdownRenderer.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AIChatApiFormat, AIChatAuthentication, IAIChatMessage, IAIChatUsage } from '../common/aiChatProtocol.js';
import { AI_CHAT_MASCOT_PALETTE, AI_CHAT_MASCOT_SHAPES, AIChatMascotState, DEFAULT_AI_CHAT_AGENT, getAIChatMascotShape, IAIChatAgentProfile } from '../common/aiChatAgents.js';
import { AIChatApprovalMode, AIChatEffort, AIChatMode, getAIChatCodeBlocks, IAIChatAttachment, IAIChatTurn, IAIChatTurnStep } from '../common/aiChatSession.js';
import { createAIChatMascot, IAIChatMascotWidget } from './aiChatMascot.js';
import { IAIChatConnection, IAIChatService, IAIChatStepEvent } from './aiChatService.js';
import { IAIChatProposal } from './aiChatTools.js';

interface IResponseView {
	content: string;
	thinking: string;
	thinkingMs: number;
	durationMs: number;
	steps: IAIChatTurnStep[];
	usage?: IAIChatUsage;
	running?: boolean;
	thinkingActive?: boolean;
	needThinkingSeparator?: boolean;
	startedAt?: number;
	expanded: boolean;
	hasManualToggle?: boolean;
	readonly mode?: AIChatMode;
	readonly effort?: AIChatEffort;
	readonly agentId?: string;
	readonly mascot?: IAIChatMascotWidget;
	readonly activity: HTMLElement;
	readonly activityToggle: HTMLButtonElement;
	readonly activityStatusIcon: HTMLElement;
	readonly activityChevron: HTMLElement;
	readonly activityPrimary: HTMLElement;
	readonly activityMeta: HTMLElement;
	readonly activityCollapse: HTMLElement;
	readonly activityBody: HTMLElement;
	readonly thinkingBlock: HTMLElement;
	readonly thinkingBody: HTMLElement;
	readonly stepsList: HTMLElement;
	readonly pendingApprovals: Map<string, (allow: boolean, allowReads?: boolean) => void>;
	readonly body: HTMLElement;
	readonly rendered: MutableDisposable<IRenderedMarkdown>;
	readonly copyButton: HTMLButtonElement;
	readonly codeActions: DisposableStore;
	readonly model?: string;
}

/** A model-independent coding conversation beside the editor. */
export class AIChatView extends ViewPane {
	static readonly ID = 'workbench.panel.aiChat';

	private readonly messageDisposables = this._register(new DisposableStore());
	private readonly request = this._register(new MutableDisposable<CancellationTokenSource>());
	private readonly activityTimer = this._register(new MutableDisposable());
	private readonly renderScheduler = this._register(new RunOnceScheduler(() => this.renderResponse(), 60));
	private readonly draftScheduler = this._register(new RunOnceScheduler(() => { void this.persistDraft(); }, 250));
	private readonly attachmentDisposables = this._register(new DisposableStore());
	private readonly modelMenuDisposables = this._register(new DisposableStore());
	private readonly effortMenuDisposables = this._register(new DisposableStore());
	private readonly agentMenuDisposables = this._register(new DisposableStore());
	private readonly agentPanelDisposables = this._register(new DisposableStore());
	private readonly agentFinishTimeout = this._register(new MutableDisposable());
	private readonly connectionTest = this._register(new MutableDisposable<CancellationTokenSource>());
	private readonly applicationDiscovery = this._register(new MutableDisposable<CancellationTokenSource>());
	private readonly buttonLabels = new WeakMap<HTMLButtonElement, HTMLElement>();
	private readonly menuTriggers = new Map<HTMLElement, HTMLButtonElement>();
	private readonly menuOptions = new Map<HTMLElement, HTMLButtonElement[]>();
	private readonly menuDescriptions = new WeakMap<HTMLButtonElement, HTMLElement>();
	private readonly codeRenderer: EditorMarkdownCodeBlockRenderer;
	private response: IResponseView | undefined;
	private root!: HTMLElement;
	private welcome!: HTMLElement;
	private welcomeMascotButton!: HTMLButtonElement;
	private welcomeMascot!: IAIChatMascotWidget;
	private welcomeAgentName!: HTMLElement;
	private transcript!: HTMLElement;
	private messages!: HTMLElement;
	private connectionPanel!: HTMLElement;
	private contextPanel!: HTMLElement;
	private contextBody!: HTMLElement;
	private agentPanel!: HTMLElement;
	private agentPanelTitle!: HTMLElement;
	private agentPanelPreview!: IAIChatMascotWidget;
	private agentPanelState: AIChatMascotState = 'idle';
	private editingAgentId: string | undefined;
	private agentDraft: IAIChatAgentProfile = { ...DEFAULT_AI_CHAT_AGENT };
	private agentNameInput!: HTMLInputElement;
	private agentInstructionsInput!: HTMLTextAreaElement;
	private agentShapeNameLabel!: HTMLElement;
	private agentShapeGrid!: HTMLElement;
	private agentSwatchRow!: HTMLElement;
	private agentGlassesRow!: HTMLElement;
	private agentFinishRow!: HTMLElement;
	private agentStateRow!: HTMLElement;
	private readonly agentSwatchButtons: HTMLButtonElement[] = [];
	private readonly agentGlassesButtons: HTMLButtonElement[] = [];
	private readonly agentFinishButtons: HTMLButtonElement[] = [];
	private readonly agentStateButtons: HTMLButtonElement[] = [];
	private agentSaveButton!: HTMLButtonElement;
	private agentResetButton!: HTMLButtonElement;
	private agentDeleteButton!: HTMLButtonElement;
	private tokenPill!: HTMLButtonElement;
	private tokenPillLabel!: HTMLElement;
	private tokenRingProgress!: SVGCircleElement;
	private providerButton!: HTMLButtonElement;
	private settingsButton!: HTMLButtonElement;
	private attachButton!: HTMLButtonElement;
	private attachmentList!: HTMLElement;
	private sessionTitle!: HTMLButtonElement;
	private agentButton!: HTMLButtonElement;
	private agentButtonMascot!: IAIChatMascotWidget;
	private modeButton!: HTMLButtonElement;
	private approvalButton!: HTMLButtonElement;
	private effortButton!: HTMLButtonElement;
	private renderedEffortLevels = '';
	private workspaceButton!: HTMLButtonElement;
	private branchOption!: HTMLButtonElement;
	private worktreeOption!: HTMLButtonElement;
	private addMenu!: HTMLElement;
	private agentMenu!: HTMLElement;
	private modelMenu!: HTMLElement;
	private modeMenu!: HTMLElement;
	private approvalMenu!: HTMLElement;
	private effortMenu!: HTMLElement;
	private contextMenu!: HTMLElement;
	private approvalAnchor!: HTMLElement;
	private testButton!: HTMLButtonElement;
	private retryButton!: HTMLButtonElement;
	private jumpButton!: HTMLButtonElement;
	private following = true;
	private recalledDraft: string | undefined;
	private recallIndex = -1;
	private sendButton!: HTMLButtonElement;
	private saveButton!: HTMLButtonElement;
	private disconnectButton!: HTMLButtonElement;
	private endpointInput!: HTMLInputElement;
	private modelInput!: HTMLInputElement;
	private keyInput!: HTMLInputElement;
	private apiFormatInput!: HTMLSelectElement;
	private authenticationInput!: HTMLSelectElement;
	private streamInput!: HTMLSelectElement;
	private transportInput!: HTMLSelectElement;
	private proxyInput!: HTMLInputElement;
	private apiVersionInput!: HTMLInputElement;
	private maxTokensInput!: HTMLInputElement;
	private reasoningLevelsInput!: HTMLInputElement;
	private providerFields!: HTMLElement;
	private applicationSummary!: HTMLElement;
	private editingConnection: IAIChatConnection | undefined;
	private savingConnection = false;
	private input!: HTMLTextAreaElement;
	private error!: HTMLElement;
	private status!: HTMLElement;

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IEditorService private readonly editorService: IEditorService,
		@IAIChatService private readonly chatService: IAIChatService,
		@IMarkdownRendererService private readonly markdownRenderer: IMarkdownRendererService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IFileDialogService private readonly fileDialogService: IFileDialogService,
		@ICommandService private readonly commandService: ICommandService,
		@IWorkspaceContextService private readonly workspaceService: IWorkspaceContextService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this.codeRenderer = instantiationService.createInstance(EditorMarkdownCodeBlockRenderer);
		this._register(configurationService.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('aiChat') && this.root) {
				this.updateControls();
			}
		}));
		this._register(chatService.onDidChangeAgents(() => {
			if (this.root) {
				this.updateAgentUI();
			}
		}));
		this._register(workspaceService.onDidChangeWorkspaceFolders(() => this.updateControls()));
		this._register(CommandsRegistry.onDidRegisterCommand(id => {
			if (id === 'git.checkout' || id === 'git.createWorktree') { this.updateControls(); }
		}));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		this.root = container;
		container.classList.add('ai-chat');
		const heading = dom.append(container, dom.$('.ai-chat-heading'));
		this.sessionTitle = this.button(heading, this.chatService.activeSession.title, Codicon.edit, () => { void this.renameSession(); });
		this.sessionTitle.classList.add('ai-chat-session-title');
		this.sessionTitle.dir = 'auto';
		this.tokenPill = this.createTokenPill(heading);
		this.button(heading, localize('aiChat.history', "Search Conversations"), Codicon.history, () => { void this.showHistory(); }, true);
		this.button(heading, localize('aiChat.new', "New Chat"), Codicon.add, () => this.newChat(), true);
		this.settingsButton = this.button(heading, localize('aiChat.settings', "Model Settings"), Codicon.settingsGear, () => this.toggleConnection(), true);
		this.renderConnection(container);
		this.renderContextPanelContainer(container);
		this.renderAgentPanel(container);

		const transcriptWrap = dom.append(container, dom.$('.ai-chat-transcript-wrap'));
		this.transcript = dom.append(transcriptWrap, dom.$('.ai-chat-transcript', { role: 'log', 'aria-label': localize('aiChat.conversation', "AI conversation"), 'aria-live': 'off', tabindex: '0' }));
		this._register(dom.addDisposableListener(this.transcript, dom.EventType.SCROLL, () => {
			this.following = this.transcript.scrollHeight - this.transcript.scrollTop - this.transcript.clientHeight < 48;
			this.jumpButton.hidden = this.following;
		}));
		this.welcome = dom.append(this.transcript, dom.$('.ai-chat-welcome'));
		const hero = dom.append(this.welcome, dom.$('.ai-chat-welcome-hero'));
		this.welcomeMascotButton = dom.append(hero, dom.$('button.ai-chat-button.ai-chat-mark.ai-chat-welcome-mascot-btn', {
			type: 'button',
			'aria-label': localize('aiChat.customizeActiveAgent', "Customize agent mascot and instructions"),
		})) as HTMLButtonElement;
		this.welcomeMascot = this._register(createAIChatMascot({
			agent: this.chatService.activeAgent,
			size: 46,
			state: 'idle',
			interactive: true,
			trackPointerRoot: this.welcome,
		}));
		this.welcomeMascotButton.appendChild(this.welcomeMascot.element);
		this.welcomeAgentName = dom.append(this.welcomeMascotButton, dom.$('span.ai-chat-welcome-agent-name', { dir: 'auto' }, this.chatService.activeAgent.name));
		const customizeHint = dom.append(this.welcomeMascotButton, dom.$('span.ai-chat-welcome-agent-edit', { 'aria-hidden': 'true' }));
		customizeHint.classList.add(...ThemeIcon.asClassNameArray(Codicon.edit));
		this._register(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), this.welcomeMascotButton, () => localize('aiChat.customizeActiveAgent', "Customize agent mascot and instructions")));
		this._register(dom.addDisposableListener(this.welcomeMascotButton, dom.EventType.CLICK, () => {
			this.openAgentStudio(this.chatService.activeAgent.id);
		}));
		dom.append(this.welcome, dom.$('h2', undefined, localize('aiChat.welcome', "Let's build something.")));
		dom.append(this.welcome, dom.$('p', undefined, localize('aiChat.description', "A place to think through code, find answers, and turn ideas into your next change.")));
		const suggestions = dom.append(this.welcome, dom.$('.ai-chat-suggestions'));
		for (const suggestion of [
			{ label: localize('aiChat.explain', "Explain this file"), icon: Codicon.book, prompt: localize('aiChat.explainPrompt', "Explain what this code does and how its main parts work together.") },
			{ label: localize('aiChat.review', "Find potential bugs"), icon: Codicon.bug, prompt: localize('aiChat.reviewPrompt', "Review this code for potential bugs. Explain each issue and suggest a fix.") },
			{ label: localize('aiChat.tests', "Help me write tests"), icon: Codicon.beaker, prompt: localize('aiChat.testsPrompt', "Suggest useful tests for this code, including edge cases, and explain what they verify.") },
		]) {
			const button = this.button(suggestions, suggestion.label, suggestion.icon, () => {
				this.input.value = suggestion.prompt;
				this.attachCurrentFile();
				this.updateControls();
				this.input.focus();
			});
			const arrow = dom.append(button, dom.$('span.ai-chat-suggestion-arrow', { 'aria-hidden': 'true' }));
			arrow.classList.add(...ThemeIcon.asClassNameArray(Codicon.arrowRight));
		}
		this.messages = dom.append(this.transcript, dom.$('.ai-chat-messages'));
		this.jumpButton = this.button(transcriptWrap, localize('aiChat.latest', "Jump to latest"), Codicon.arrowDown, () => {
			this.following = true;
			this.transcript.scrollTop = this.transcript.scrollHeight;
			this.jumpButton.hidden = true;
		});
		this.jumpButton.classList.add('ai-chat-jump');
		this.jumpButton.hidden = true;

		const composerArea = dom.append(container, dom.$('.ai-chat-composer-area'));
		this.error = dom.append(composerArea, dom.$('.ai-chat-error', { role: 'alert' }));
		this.error.hidden = true;
		this.retryButton = this.button(composerArea, localize('aiChat.retryAction', "Retry Last Request"), Codicon.refresh, () => { void this.retry(); });
		this.retryButton.hidden = true;
		const composerStack = dom.append(composerArea, dom.$('.ai-chat-composer-stack'));
		const contextBar = dom.append(composerStack, dom.$('.ai-chat-context'));
		const computer = dom.append(contextBar, dom.$('span.ai-chat-context-item.ai-chat-context-computer'));
		const computerIcon = dom.append(computer, dom.$('span', { 'aria-hidden': 'true' }));
		computerIcon.classList.add(...ThemeIcon.asClassNameArray(Codicon.deviceDesktop));
		dom.append(computer, dom.$('span.ai-chat-context-computer-label', undefined, localize('aiChat.localWorkspace', "This computer")));
		this.workspaceButton = this.button(contextBar, this.chatService.tools.workspaceDescription || localize('aiChat.openProject', "Open Project"), Codicon.folder, () => {
			void this.fileDialogService.pickFolderAndOpen({ forceNewWindow: false }).catch(error => this.showError(error));
		});
		this.workspaceButton.classList.add('ai-chat-workspace');
		const contextAnchor = dom.append(contextBar, dom.$('.ai-chat-menu-anchor.ai-chat-context-actions'));
		const contextButton = this.button(contextAnchor, localize('aiChat.moreWorkspaceActions', "More workspace actions"), Codicon.ellipsis, () => this.toggleMenu(this.contextMenu), true);
		contextButton.classList.add('ai-chat-menu-trigger');
		contextButton.setAttribute('aria-haspopup', 'menu');
		this.contextMenu = this.createMenu('ai-chat-context-menu ai-chat-popover-below', contextButton);
		this.branchOption = this.addMenuOption(this.contextMenu, localize('aiChat.switchBranch', "Switch Branch…"), localize('aiChat.switchBranchHint', "Choose a branch in the current Git repository"), Codicon.gitBranch, undefined, () => this.runCommand('git.checkout'));
		this.worktreeOption = this.addMenuOption(this.contextMenu, localize('aiChat.newWorktree', "New Worktree…"), localize('aiChat.newWorktreeHint', "Create an isolated Git working folder"), Codicon.worktree, undefined, () => this.runCommand('git.createWorktree'));
		this.addMenuOption(this.contextMenu, localize('aiChat.settings', "Model Settings"), localize('aiChat.settingsHint', "Configure the model connection"), Codicon.settingsGear, undefined, () => this.toggleConnection());
		const composer = dom.append(composerStack, dom.$('.ai-chat-composer'));
		this.attachmentList = dom.append(composer, dom.$('.ai-chat-attachments', { 'aria-label': localize('aiChat.context', "Attached context") }));
		this.input = dom.append(composer, dom.$('textarea.ai-chat-input')) as HTMLTextAreaElement;
		this.input.rows = 1;
		this.input.dir = 'auto';
		this.input.placeholder = localize('aiChat.placeholder', "Ask about your code… @ to attach a file");
		this.input.setAttribute('aria-label', localize('aiChat.inputLabel', "Message AI Chat"));
		this._register(dom.addDisposableListener(this.input, dom.EventType.INPUT, (event: InputEvent) => {
			if (this.input.value.length > 100_000) { this.input.value = this.input.value.slice(0, 100_000); }
			this.recallIndex = -1;
			this.chatService.updateDraft(this.input.value);
			if (!this.request.value) { this.status.textContent = localize('aiChat.savingDraft', "Saving draft…"); }
			this.updateControls();
			this.resizeInput();
			this.draftScheduler.schedule();
			if (event.data === '@' && !event.isComposing) { void this.pickAttachment(true); }
		}));
		this._register(dom.addDisposableListener(this.input, dom.EventType.KEY_DOWN, (event: KeyboardEvent) => {
			if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				void this.send();
			} else if (event.key === 'Escape' && this.request.value) {
				this.request.value.cancel();
			} else if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && event.altKey) {
				event.preventDefault();
				this.recallPrompt(event.key === 'ArrowUp' ? 1 : -1);
			}
		}));
		const actions = dom.append(composer, dom.$('.ai-chat-composer-actions'));
		const tools = dom.append(actions, dom.$('.ai-chat-composer-tools'));
		const addAnchor = dom.append(tools, dom.$('.ai-chat-menu-anchor'));
		this.attachButton = this.button(addAnchor, localize('aiChat.addContext', "Add context or action"), Codicon.add, () => this.toggleMenu(this.addMenu), true);
		this.attachButton.classList.add('ai-chat-menu-trigger');
		this.attachButton.setAttribute('aria-haspopup', 'menu');
		this.addMenu = this.createMenu('ai-chat-add-menu', this.attachButton);
		this.addMenuOption(this.addMenu, localize('aiChat.filesAndFolders', "Files and Folders…"), localize('aiChat.filesAndFoldersHint', "Attach text files or a folder listing"), Codicon.attach, undefined, () => { void this.pickFilesAndFolders(); });
		this.addMenuOption(this.addMenu, localize('aiChat.attachCurrent', "Current File or Selection"), localize('aiChat.attachCurrentHint', "Add the open editor to this message"), Codicon.file, undefined, () => this.attachCurrentFile());
		this.addMenuOption(this.addMenu, localize('aiChat.searchFiles', "Search Workspace Files…"), localize('aiChat.searchFilesHint', "Find a file to add as context"), Codicon.search, undefined, () => { void this.pickAttachment(false); });
		this.addMenuOption(this.addMenu, localize('aiChat.startPlanning', "Plan mode"), localize('aiChat.planHint', "Create a plan with steps, risks, and validation"), Codicon.lightbulb, undefined, () => this.setMode('plan'));
		this.addMenuOption(this.addMenu, localize('aiChat.switchToAgent', "Agent mode"), localize('aiChat.agentHint', "Read workspace files and propose changes for review"), Codicon.robot, undefined, () => this.setMode('agent'));
		this.addMenuOption(this.addMenu, localize('aiChat.workInProject', "Work in a Project…"), localize('aiChat.workInProjectHint', "Open a folder for your conversation"), Codicon.folder, undefined, () => {
			void this.fileDialogService.pickFolderAndOpen({ forceNewWindow: false }).catch(error => this.showError(error));
		});
		this.addMenuOption(this.addMenu, localize('aiChat.extensions', "Extensions…"), localize('aiChat.extensionsHint', "Browse tools and integrations for your workspace"), Codicon.extensions, undefined, () => this.runCommand('workbench.view.extensions'));
		const agentAnchor = dom.append(tools, dom.$('.ai-chat-menu-anchor.ai-chat-agent-anchor'));
		this.agentButton = this.button(agentAnchor, this.chatService.activeAgent.name, Codicon.chevronDown, () => {
			this.renderAgentMenuOptions();
			this.toggleMenu(this.agentMenu);
		});
		this.agentButton.classList.add('ai-chat-agent-trigger', 'ai-chat-menu-trigger');
		this.agentButton.setAttribute('aria-haspopup', 'menu');
		this.agentButtonMascot = this._register(createAIChatMascot({
			agent: this.chatService.activeAgent,
			size: 16,
			state: 'idle',
			shadow: false,
		}));
		this.agentButton.prepend(this.agentButtonMascot.element);
		this.agentMenu = this.createMenu('ai-chat-agent-menu', this.agentButton);
		const modeAnchor = dom.append(tools, dom.$('.ai-chat-menu-anchor'));
		this.modeButton = this.button(modeAnchor, localize('aiChat.modeChat', "Chat"), Codicon.chevronDown, () => this.toggleMenu(this.modeMenu));
		this.modeButton.classList.add('ai-chat-mode');
		this.modeButton.classList.add('ai-chat-menu-trigger');
		this.modeButton.setAttribute('aria-haspopup', 'menu');
		this.modeMenu = this.createMenu('ai-chat-mode-menu', this.modeButton);
		this.addMenuOption(this.modeMenu, this.modeLabel('chat'), localize('aiChat.chatHint', "Ask questions and explore attached code"), Codicon.commentDiscussion, 'chat', () => this.setMode('chat'));
		this.addMenuOption(this.modeMenu, this.modeLabel('plan'), localize('aiChat.planHint', "Create a plan with steps, risks, and validation"), Codicon.lightbulb, 'plan', () => this.setMode('plan'));
		this.addMenuOption(this.modeMenu, this.modeLabel('agent'), localize('aiChat.agentHint', "Read workspace files and propose changes for review"), Codicon.robot, 'agent', () => this.setMode('agent'));
		this.approvalAnchor = dom.append(tools, dom.$('.ai-chat-menu-anchor.ai-chat-approval-anchor'));
		this.approvalButton = this.button(this.approvalAnchor, this.approvalLabel(this.chatService.activeSession.approval || 'ask'), Codicon.chevronDown, () => this.toggleMenu(this.approvalMenu));
		this.approvalButton.classList.add('ai-chat-approval', 'ai-chat-menu-trigger');
		this.approvalButton.setAttribute('aria-haspopup', 'menu');
		this.approvalMenu = this.createMenu('ai-chat-approval-menu', this.approvalButton);
		this.addMenuOption(this.approvalMenu, this.approvalLabel('ask'), localize('aiChat.askApprovalHint', "Ask before every Agent workspace action"), Codicon.shield, 'ask', () => this.setApproval('ask'));
		this.addMenuOption(this.approvalMenu, this.approvalLabel('approve'), localize('aiChat.approveForMeHint', "Allow safe reads; keep edits under review"), Codicon.check, 'approve', () => this.setApproval('approve'));
		this.addMenuOption(this.approvalMenu, this.approvalLabel('full'), localize('aiChat.fullAccessHint', "Auto-apply edits inside this workspace; no shell or outside-workspace access"), Codicon.warning, 'full', () => this.setApproval('full'));
		const models = dom.append(actions, dom.$('.ai-chat-composer-models'));
		const modelAnchor = dom.append(models, dom.$('.ai-chat-menu-anchor.ai-chat-model-anchor'));
		this.providerButton = this.button(modelAnchor, localize('aiChat.connect', "Connect a model"), Codicon.chevronDown, () => { void this.pickModel(); });
		this.providerButton.classList.add('ai-chat-provider');
		this.modelMenu = this.createMenu('ai-chat-model-menu', this.providerButton);
		const effortAnchor = dom.append(models, dom.$('.ai-chat-menu-anchor.ai-chat-effort-anchor'));
		this.effortButton = this.button(effortAnchor, this.effortLabel(this.chatService.reasoningEffort), Codicon.chevronDown, () => this.toggleMenu(this.effortMenu));
		this.effortButton.classList.add('ai-chat-effort', 'ai-chat-menu-trigger');
		this.effortMenu = this.createMenu('ai-chat-effort-menu', this.effortButton);
		this.sendButton = this.button(models, localize('aiChat.send', "Send"), Codicon.arrowUp, () => {
			if (this.request.value) {
				this.request.value.cancel();
			} else {
				void this.send();
			}
		}, true);
		this.sendButton.classList.add('ai-chat-send');
		this._register(dom.addDisposableListener(dom.getWindow(this.root).document, dom.EventType.POINTER_DOWN, event => {
			const target = event.target as Node;
			if (![...this.menuTriggers].some(([menu, trigger]) => menu.contains(target) || trigger.contains(target))) { this.closeMenus(); }
		}));
		this._register(dom.addDisposableListener(this.root, dom.EventType.KEY_DOWN, event => {
			if (event.key === 'Escape') {
				const open = [...this.menuTriggers].find(([menu]) => !menu.hidden);
				if (open) {
					event.preventDefault();
					event.stopPropagation();
					this.closeMenus();
					open[1].focus();
				}
			} else if (event.key === 'Tab') {
				const open = [...this.menuTriggers].find(([menu]) => !menu.hidden);
				if (open) {
					if (open[0].contains(event.target as Node)) { open[1].focus(); }
					this.closeMenus();
				}
			}
		}));
		const footer = dom.append(composerArea, dom.$('.ai-chat-footer'));
		this.status = dom.append(footer, dom.$('span', { role: 'status', 'aria-live': 'polite' }));
		dom.append(footer, dom.$('span', undefined, localize('aiChat.newline', "Shift+Enter for a new line")));
		this.status.textContent = localize('aiChat.ready', "Ready when you are");
		this.restoreSession();
	}

	private renderConnection(parent: HTMLElement): void {
		this.connectionPanel = dom.append(parent, dom.$('.ai-chat-connection', { 'aria-label': localize('aiChat.connectionSettings', "Model connection settings") }));
		this.connectionPanel.hidden = true;
		dom.append(this.connectionPanel, dom.$('h3', undefined, localize('aiChat.modelConnections', "Model connections")));
		dom.append(this.connectionPanel, dom.$('p', undefined, localize('aiChat.connectedAppsHelp', "Connect an app to use the models already set up on this computer.")));
		const apps = dom.append(this.connectionPanel, dom.$('.ai-chat-connection-actions'));
		this.button(apps, localize('aiChat.detectOpenCode', "Detect OpenCode"), Codicon.plug, () => { void this.connectApplication('opencode'); });
		this.button(apps, localize('aiChat.connectApp', "Connect an App…"), Codicon.add, () => { void this.connectApplication(); });
		this.button(apps, localize('aiChat.useApiKey', "Use an API Key…"), Codicon.key, () => {
			this.editingConnection = undefined;
			this.providerFields.hidden = false;
			this.applicationSummary.hidden = true;
			this.endpointInput.value = 'https://api.openai.com/v1';
			this.modelInput.value = '';
			this.reasoningLevelsInput.value = '';
			this.apiFormatInput.value = 'auto';
			this.authenticationInput.value = 'auto';
			this.keyInput.value = '';
			this.modelInput.focus();
		});
		this.applicationSummary = dom.append(this.connectionPanel, dom.$('p.ai-chat-app-summary'));
		this.applicationSummary.hidden = true;
		this.providerFields = dom.append(this.connectionPanel, dom.$('.ai-chat-provider-fields'));
		dom.append(this.providerFields, dom.$('p', undefined, localize('aiChat.providerHelp', "Connect a hosted provider, a compatible gateway, or a local model server.")));
		this.button(this.providerFields, localize('aiChat.providerPreset', "Choose Provider…"), Codicon.server, () => { void this.pickProviderPreset(); });
		this.apiFormatInput = this.selectField(this.providerFields, localize('aiChat.apiFormat', "API format"), [
			['auto', localize('aiChat.automaticFormat', "Automatic (detect from URL)")], ['openai', 'OpenAI Chat Completions'], ['responses', 'OpenAI Responses'],
			['anthropic', 'Anthropic Messages'], ['gemini', 'Google Gemini'], ['ollama', 'Ollama'], ['azure', 'Azure OpenAI'],
		]);
		this.endpointInput = this.field(localize('aiChat.baseUrl', "API base URL"), 'url', 'https://api.openai.com/v1', this.providerFields);
		this.modelInput = this.field(localize('aiChat.modelName', "Model name"), 'text', localize('aiChat.modelExample', "Your provider's model ID"), this.providerFields);
		this.keyInput = this.field(localize('aiChat.apiKey', "API key (optional for local models)"), 'password', localize('aiChat.keyPlaceholder', "Leave blank to keep a saved key"), this.providerFields);
		this.keyInput.autocomplete = 'off';
		const advanced = dom.append(this.providerFields, dom.$('details.ai-chat-connection-advanced'));
		dom.append(advanced, dom.$('summary', undefined, localize('aiChat.advancedConnection', "Advanced connection settings")));
		this.authenticationInput = this.selectField(advanced, localize('aiChat.authenticationMethod', "Authentication"), [
			['auto', localize('aiChat.defaultAuthentication', "Provider default")], ['bearer', 'Bearer token'], ['api-key', 'api-key'], ['x-api-key', 'x-api-key'], ['x-goog-api-key', 'x-goog-api-key'], ['none', localize('aiChat.noAuthentication', "None")],
		]);
		this.streamInput = this.selectField(advanced, localize('aiChat.responseMode', "Response mode"), [['true', localize('aiChat.streaming', "Streaming")], ['false', localize('aiChat.nonStreaming', "Non-streaming (JSON)")]]);
		this.transportInput = this.selectField(advanced, localize('aiChat.transport', "Connection method"), [
			['auto', localize('aiChat.automaticTransport', "Automatic")], ['direct', localize('aiChat.directTransport', "Direct")], ['proxy', localize('aiChat.proxyTransport', "Trusted proxy")],
		]);
		this.proxyInput = this.field(localize('aiChat.proxyUrl', "Trusted proxy URL"), 'url', localize('aiChat.proxyExample', "Your model proxy endpoint"), advanced);
		dom.append(advanced, dom.$('p.ai-chat-secret-note', undefined, localize('aiChat.proxyTrust', "A proxy receives your messages and API key. Only use a server you trust. Automatic uses the configured proxy, native networking on desktop, or browser requests on the web.")));
		this.apiVersionInput = this.field(localize('aiChat.apiVersion', "API version (Azure or Anthropic)"), 'text', localize('aiChat.versionExample', "Required for Azure; optional for Anthropic"), advanced);
		this.maxTokensInput = this.field(localize('aiChat.maxTokens', "Maximum output tokens (optional)"), 'number', localize('aiChat.maxTokensDefault', "Provider default; 4096 for Anthropic"), advanced);
		this.maxTokensInput.min = '1';
		this.maxTokensInput.step = '1';
		this.reasoningLevelsInput = this.field(localize('aiChat.reasoningLevels', "Supported reasoning levels (optional)"), 'text', 'low, medium, high', advanced);
		dom.append(advanced, dom.$('p.ai-chat-secret-note', undefined, localize('aiChat.reasoningLevelsHelp', "Enter only levels supported by this model's API. OpenCode connections get their levels automatically.")));
		const actions = dom.append(this.connectionPanel, dom.$('.ai-chat-connection-actions'));
		this.saveButton = this.button(actions, localize('aiChat.save', "Save Connection"), undefined, () => { void this.saveConnection(); });
		this.saveButton.classList.add('ai-chat-primary');
		this.testButton = this.button(actions, localize('aiChat.test', "Test Connection"), undefined, () => { void this.testConnection(); });
		this.button(actions, localize('aiChat.cancel', "Cancel"), undefined, () => this.toggleConnection(false));
		this.disconnectButton = this.button(actions, localize('aiChat.disconnect', "Disconnect"), undefined, () => {
			void this.chatService.disconnect().then(() => {
				this.keyInput.value = '';
				this.toggleConnection(false);
				this.newChat();
			}, error => this.showError(error));
		});
		this.button(this.connectionPanel, localize('aiChat.forgetKey', "Forget Saved API Key"), undefined, () => {
			void this.chatService.forgetApiKey().then(() => {
				this.keyInput.value = '';
				this.status.textContent = localize('aiChat.keyRemoved', "Saved API key removed");
			}, error => this.showError(error));
		});
		dom.append(this.connectionPanel, dom.$('p.ai-chat-secret-note', undefined, isWeb
			? localize('aiChat.webSecrets', "Keys stay in this browser session. Use a trusted proxy if the provider does not allow browser requests.")
			: localize('aiChat.desktopSecrets', "API keys are kept in secret storage, separate from your settings.")));
	}

	private field(label: string, type: string, placeholder: string, parent = this.connectionPanel): HTMLInputElement {
		const wrapper = dom.append(parent, dom.$('label.ai-chat-field'));
		dom.append(wrapper, dom.$('span', undefined, label));
		const input = dom.append(wrapper, dom.$('input', { type, placeholder, 'aria-label': label })) as HTMLInputElement;
		input.spellcheck = false;
		return input;
	}

	private selectField(parent: HTMLElement, label: string, options: readonly (readonly [string, string])[]): HTMLSelectElement {
		const wrapper = dom.append(parent, dom.$('label.ai-chat-field'));
		dom.append(wrapper, dom.$('span', undefined, label));
		const select = dom.append(wrapper, dom.$('select', { 'aria-label': label })) as HTMLSelectElement;
		for (const [value, text] of options) { dom.append(select, dom.$('option', { value }, text)); }
		return select;
	}

	private async pickProviderPreset(): Promise<void> {
		const providers: { label: string; endpoint: string; apiFormat: AIChatApiFormat; model?: string }[] = [
			{ label: 'HMS', endpoint: 'https://100milionseek.top/v1', apiFormat: 'openai', model: 'deepseek-v4.1-flash-free' },
			{ label: 'OpenAI (Chat Completions)', endpoint: 'https://api.openai.com/v1', apiFormat: 'openai' },
			{ label: 'OpenAI (Responses)', endpoint: 'https://api.openai.com/v1', apiFormat: 'responses' },
			{ label: 'Anthropic', endpoint: 'https://api.anthropic.com/v1', apiFormat: 'anthropic' },
			{ label: 'Google Gemini', endpoint: 'https://generativelanguage.googleapis.com/v1beta', apiFormat: 'gemini' },
			{ label: 'Azure OpenAI', endpoint: '', apiFormat: 'azure' },
			{ label: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1', apiFormat: 'openai' },
			{ label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1', apiFormat: 'openai' },
			{ label: 'Groq', endpoint: 'https://api.groq.com/openai/v1', apiFormat: 'openai' },
			{ label: 'Ollama', endpoint: 'http://localhost:11434', apiFormat: 'ollama' },
			{ label: 'LM Studio', endpoint: 'http://localhost:1234/v1', apiFormat: 'openai' },
			{ label: localize('aiChat.customProvider', "Custom OpenAI-Compatible Provider"), endpoint: '', apiFormat: 'openai' },
		];
		const picked = await this.quickInputService.pick(providers.map(provider => ({ ...provider, description: provider.endpoint })), { placeHolder: localize('aiChat.pickProvider', "Choose a provider, then enter its model ID and API key"), matchOnDescription: true });
		if (!picked) { return; }
		this.endpointInput.value = picked.endpoint;
		this.apiFormatInput.value = picked.apiFormat;
		this.modelInput.value = picked.model || '';
		this.authenticationInput.value = 'auto';
		this.apiVersionInput.value = '';
		this.keyInput.value = '';
		this.modelInput.focus();
	}

	private readConnection(): IAIChatConnection {
		if (this.editingConnection?.application === 'opencode') { return this.editingConnection; }
		const maxTokens = this.maxTokensInput.value.trim() ? Number(this.maxTokensInput.value) : undefined;
		if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1)) {
			throw new Error(localize('aiChat.invalidMaxTokens', "Maximum output tokens must be a positive whole number."));
		}
		const reasoningLevels = [...new Set(this.reasoningLevelsInput.value.split(',').map(level => level.trim()).filter(Boolean))];
		if (reasoningLevels.some(level => !/^[\w.-]{1,80}$/.test(level))) { throw new Error(localize('aiChat.invalidReasoningLevels', "Enter comma-separated reasoning level IDs supplied by your model provider.")); }
		return {
			...(this.editingConnection?.endpoint === this.endpointInput.value ? { application: this.editingConnection.application } : {}),
			endpoint: this.endpointInput.value, model: this.modelInput.value, apiFormat: this.apiFormatInput.value as AIChatApiFormat,
			authentication: this.authenticationInput.value as AIChatAuthentication, stream: this.streamInput.value !== 'false',
			transport: this.transportInput.value as IAIChatConnection['transport'], proxyUrl: this.proxyInput.value.trim(), apiVersion: this.apiVersionInput.value.trim(), maxTokens, reasoningLevels,
		};
	}

	private button(parent: HTMLElement, label: string, icon: ThemeIcon | undefined, action: () => void, iconOnly = false, store: DisposableStore = this._store): HTMLButtonElement {
		const button = dom.append(parent, dom.$('button.ai-chat-button', { type: 'button', 'aria-label': label })) as HTMLButtonElement;
		if (icon) {
			const glyph = dom.append(button, dom.$('span', { 'aria-hidden': 'true' }));
			glyph.classList.add(...ThemeIcon.asClassNameArray(icon));
		}
		if (iconOnly) {
			button.classList.add('ai-chat-icon-button');
			store.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), button, label));
		} else {
			this.buttonLabels.set(button, dom.append(button, dom.$('span.ai-chat-button-label', undefined, label)));
		}
		store.add(dom.addDisposableListener(button, dom.EventType.CLICK, action));
		return button;
	}

	private toggleConnection(show = this.connectionPanel.hidden): void {
		if (this.request.value) {
			return;
		}
		this.connectionPanel.hidden = !show;
		if (show) {
			this.toggleContextPanel(false);
			this.toggleAgentPanel(false);
			this.closeMenus();
		}
		if (!show) { this.connectionTest.value?.cancel(); }
		if (show) {
			const connection = this.chatService.connection;
			this.editingConnection = connection;
			this.providerFields.hidden = connection.application === 'opencode';
			this.applicationSummary.hidden = connection.application !== 'opencode';
			this.applicationSummary.textContent = localize('aiChat.openCodeConnectionSummary', "{0} · {1} via OpenCode. Provider settings and API keys stay in OpenCode.", connection.model, connection.providerID || '');
			this.endpointInput.value = connection.endpoint;
			this.modelInput.value = connection.model;
			this.keyInput.value = '';
			this.apiFormatInput.value = connection.apiFormat || 'auto';
			this.authenticationInput.value = connection.authentication || 'auto';
			this.streamInput.value = String(connection.stream !== false);
			this.transportInput.value = connection.transport || 'auto';
			this.proxyInput.value = connection.proxyUrl || '';
			this.apiVersionInput.value = connection.apiVersion || '';
			this.maxTokensInput.value = connection.maxTokens ? String(connection.maxTokens) : '';
			this.reasoningLevelsInput.value = (connection.reasoningLevels || []).join(', ');
			if (!this.providerFields.hidden) { this.modelInput.focus(); }
		}
	}

	private async saveConnection(): Promise<void> {
		if (this.saveButton.disabled) {
			return;
		}
		this.saveButton.disabled = true;
		this.savingConnection = true;
		this.updateControls();
		this.error.hidden = true;
		try {
			await this.chatService.configure(this.readConnection(), this.keyInput.value);
			this.keyInput.value = '';
			this.toggleConnection(false);
			this.status.textContent = localize('aiChat.saved', "Connection saved");
			this.updateControls();
			this.input.focus();
		} catch (error) {
			this.showError(error);
		} finally {
			this.savingConnection = false;
			this.saveButton.disabled = false;
			this.updateControls();
		}
	}

	private attachCurrentFile(): void {
		const editor = getCodeEditor(this.editorService.activeTextEditorControl);
		const model = editor?.getModel();
		if (!editor || !model) {
			this.showError(new Error(localize('aiChat.openFile', "Open a text file in the editor to attach it.")));
			return;
		}
		const selection = editor.getSelection();
		const selected = selection && !selection.isEmpty();
		const text = selected ? model.getValueInRange(selection) : model.getValue();
		const name = basename(model.uri);
		this.addAttachment({
			uri: model.uri.toString(),
			label: selected ? localize('aiChat.selectionLabel', "{0} (selection)", name) : name,
			content: `Attached ${selected ? 'selection' : 'file'}: ${name}\n\n\`\`\`${model.getLanguageId()}\n${text.slice(0, 20_000)}\n\`\`\`${text.length > 20_000 ? '\n[Attachment truncated to 20,000 characters.]' : ''}`,
		});
		this.error.hidden = true;
		this.updateControls();
	}

	private appendMessage(role: 'user' | 'assistant', content: string, attachment?: string, model?: string, turn?: Partial<IAIChatTurn>, running = false): IResponseView {
		this.welcome.hidden = true;
		const article = dom.append(this.messages, dom.$(`article.ai-chat-message.ai-chat-message-${role}`));
		const header = dom.append(article, dom.$('.ai-chat-message-header'));
		let mascot: IAIChatMascotWidget | undefined;
		const agentId = role === 'assistant' ? (turn?.agentId ?? this.chatService.activeAgent.id) : undefined;
		if (role === 'user') {
			dom.append(header, dom.$('span', undefined, localize('aiChat.you', "You")));
		} else {
			const agent = this.chatService.resolveAgent(agentId);
			const identity = dom.append(header, dom.$('.ai-chat-message-identity'));
			mascot = this.messageDisposables.add(createAIChatMascot({
				agent,
				size: 18,
				state: running ? 'thinking' : 'idle',
				shadow: false,
			}));
			identity.appendChild(mascot.element);
			const titleText = model ? `${agent.name} · ${model}` : agent.name;
			dom.append(identity, dom.$('span.ai-chat-message-author', { dir: 'auto' }, titleText));
		}
		const rendered = this.messageDisposables.add(new MutableDisposable<IRenderedMarkdown>());
		const activity = dom.$('.ai-chat-activity');
		const activityToggle = dom.append(activity, dom.$('button.ai-chat-activity-toggle', { type: 'button', 'aria-expanded': 'false' })) as HTMLButtonElement;
		const activityStatusIcon = dom.append(activityToggle, dom.$('span.ai-chat-activity-status', { 'aria-hidden': 'true' }));
		const activityPrimary = dom.append(activityToggle, dom.$('span.ai-chat-activity-primary'));
		const activityMeta = dom.append(activityToggle, dom.$('span.ai-chat-activity-meta'));
		const activityChevron = dom.append(activityToggle, dom.$('span.ai-chat-activity-chevron', { 'aria-hidden': 'true' }));
		const activityCollapse = dom.append(activity, dom.$('.ai-chat-activity-collapse'));
		const activityCollapseInner = dom.append(activityCollapse, dom.$('.ai-chat-activity-collapse-inner'));
		const activityBody = dom.append(activityCollapseInner, dom.$('.ai-chat-activity-body'));
		const thinkingBlock = dom.append(activityBody, dom.$('.ai-chat-thinking'));
		dom.append(thinkingBlock, dom.$('.ai-chat-thinking-label', undefined, localize('aiChat.thinkingLabel', "Thinking")));
		const thinkingBody = dom.append(thinkingBlock, dom.$('pre.ai-chat-thinking-text', { dir: 'auto' }));
		const stepsList = dom.append(activityBody, dom.$('.ai-chat-steps'));
		const steps = (turn?.steps || []).map(step => ({ ...step }));
		const view: IResponseView = {
			content,
			thinking: turn?.thinking || '',
			thinkingMs: turn?.thinkingMs || 0,
			durationMs: turn?.durationMs || 0,
			steps,
			usage: turn?.usage,
			running,
			thinkingActive: running,
			startedAt: running ? Date.now() : undefined,
			expanded: running || Boolean(turn?.thinking || steps.length),
			mode: turn?.mode,
			effort: running ? this.chatService.reasoningEffort : undefined,
			agentId,
			mascot,
			activity,
			activityToggle,
			activityStatusIcon,
			activityChevron,
			activityPrimary,
			activityMeta,
			activityCollapse,
			activityBody,
			thinkingBlock,
			thinkingBody,
			stepsList,
			pendingApprovals: new Map(),
			model,
			codeActions: this.messageDisposables.add(new DisposableStore()),
			body: dom.$('.ai-chat-message-body', { dir: 'auto' }),
			rendered,
			copyButton: this.button(header, localize('aiChat.copy', "Copy Message"), Codicon.copy, () => {
				const text = this.stripToolBlocks(view.content).trim() || view.content;
				void this.clipboardService.writeText(text).then(() => {
					this.status.textContent = localize('aiChat.copied', "Message copied");
				}, error => this.showError(error));
			}, true, this.messageDisposables),
		};
		this.messageDisposables.add(dom.addDisposableListener(activityToggle, dom.EventType.CLICK, () => {
			if (!view.thinking && !view.steps.length && !(view.usage?.reasoning && view.usage.reasoning > 0 && !view.running)) { return; }
			view.hasManualToggle = true;
			view.expanded = !view.expanded;
			this.updateActivityHeader(view);
		}));
		view.copyButton.disabled = !content;
		if (attachment) {
			dom.append(article, dom.$('.ai-chat-message-context', undefined, attachment));
		}
		if (role === 'assistant') {
			article.appendChild(activity);
		} else {
			activity.hidden = true;
		}
		article.appendChild(view.body);
		if (role === 'user') {
			view.body.textContent = content;
		} else {
			this.renderActivityDetails(view);
			this.updateActivityHeader(view);
			if (content) {
				this.renderMessage(view);
			} else {
				view.body.hidden = true;
			}
		}
		if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
		return view;
	}

	private renderResponse(): void {
		const response = this.response;
		if (!response) {
			return;
		}
		this.updateActivityHeader(response);
		if (response.content) {
			this.renderMessage(response);
		}
		if (this.following) {
			this.transcript.scrollTop = this.transcript.scrollHeight;
		}
	}

	private async send(): Promise<void> {
		const prompt = this.input.value.trim();
		if (!prompt || this.request.value || this.savingConnection || this.applicationDiscovery.value) {
			return;
		}
		if (!this.chatService.connection.model) {
			this.toggleConnection(true);
			this.status.textContent = localize('aiChat.setupFirst', "Connect a model to send your message");
			return;
		}
		this.toggleConnection(false);
		this.draftScheduler.cancel();
		const session = this.chatService.activeSession;
		const attachments = [...session.attachments];
		const mode = session.mode;
		const approval = session.approval || 'ask';
		const effort = this.chatService.reasoningEffort;
		const model = this.chatService.connection.model;
		const agent = this.chatService.activeAgent;
		const userMessage: IAIChatTurn = { role: 'user', content: [prompt, ...attachments.map(attachment => attachment.content)].join('\n\n'), displayContent: prompt, attachments, mode, agentId: agent.id, timestamp: Date.now() };
		const conversation: IAIChatMessage[] = [...session.messages.filter(message => !message.incomplete).slice(-40), userMessage];
		this.appendMessage('user', prompt, attachments.map(attachment => attachment.label).join(', '));
		const response = this.response = this.appendMessage('assistant', '', undefined, model, { mode, agentId: agent.id }, true);
		const source = new CancellationTokenSource();
		this.request.value = source;
		const win = dom.getWindow(this.root);
		const timerId = win.setInterval(() => {
			if (this.request.value === source && response.running) {
				this.updateActivityHeader(response);
			}
		}, 100);
		this.activityTimer.value = toDisposable(() => win.clearInterval(timerId));
		this.input.value = '';
		session.attachments = [];
		session.draft = '';
		if (!session.messages.length) { session.title = prompt.slice(0, 70).replace(/\s+/g, ' '); }
		session.model = model;
		session.messages.push(userMessage);
		this.chatService.saveSession();
		this.renderAttachments();
		this.resizeInput();
		this.error.hidden = true;
		this.retryButton.hidden = true;
		this.status.textContent = localize('aiChat.thinking', "Thinking...");
		this.updateControls();
		let actionDenied = false;
		let autoApproveReadsInTurn = false;
		const turnStarted = Date.now();
		try {
			await this.chatService.send(conversation, text => {
				if (this.request.value === source && !source.token.isCancellationRequested) {
					response.thinkingActive = false;
					response.content += text;
					this.status.textContent = localize('aiChat.responding', "Responding...");
					if (!this.renderScheduler.isScheduled()) { this.renderScheduler.schedule(); }
				}
			}, source.token, mode, (text, proposal) => {
				if (this.request.value !== source) { return; }
				if (proposal) { this.renderProposal(proposal); }
				else if (text === localize('aiChat.toolNotApproved', "Agent action was not approved; no workspace action was taken.")) {
					actionDenied = true;
					response.content += `\n\n${text}`;
					this.renderResponse();
				}
				this.status.textContent = proposal
					? approval === 'full' ? localize('aiChat.autoApplied', "Change applied automatically") : localize('aiChat.reviewReady', "Change ready for review")
					: actionDenied ? text : localize('aiChat.toolComplete', "Tool complete · continuing");
			}, {
				approval,
				effort,
				agentId: agent.id,
				directory: this.workspaceDirectory,
				approveTool: (tool, path, stepId) => this.confirmAgentTool(response, tool, path, stepId, source.token, () => autoApproveReadsInTurn, () => {
					autoApproveReadsInTurn = true;
					this.setApproval('approve');
				}),
				onThinking: text => {
					if (this.request.value !== source || source.token.isCancellationRequested) { return; }
					response.thinkingActive = true;
					response.mascot?.setState('thinking');
					this.welcomeMascot.setState('thinking');
					if (response.needThinkingSeparator && response.thinking && !response.thinking.endsWith('\n')) {
						response.thinking += '\n\n';
					}
					response.needThinkingSeparator = false;
					response.thinking += text;
					this.status.textContent = localize('aiChat.thinking', "Thinking...");
					this.renderActivityDetails(response);
					this.updateActivityHeader(response);
					if (this.following) {
						response.thinkingBody.scrollTop = response.thinkingBody.scrollHeight;
						this.transcript.scrollTop = this.transcript.scrollHeight;
					}
				},
				onThinkingDone: ms => {
					if (this.request.value !== source) { return; }
					response.thinkingActive = false;
					response.needThinkingSeparator = true;
					response.thinkingMs += ms;
					this.updateActivityHeader(response);
				},
				onUsage: usage => {
					if (this.request.value !== source) { return; }
					response.usage = this.mergeUsage(response.usage, usage);
					this.updateActivityHeader(response);
					this.updateTokenSummary();
				},
				onStep: stepEvent => {
					if (this.request.value !== source) { return; }
					this.applyStepEvent(response, stepEvent);
					const nextMascotState: AIChatMascotState = stepEvent.state === 'running' || stepEvent.state === 'waiting' ? 'working' : 'thinking';
					response.mascot?.setState(nextMascotState);
					this.welcomeMascot.setState(nextMascotState);
				},
			});
			if (this.request.value === source) {
				response.durationMs = Math.max(1, Date.now() - turnStarted);
				response.running = false;
				response.thinkingActive = false;
				session.messages.push(this.buildAssistantTurn(response, model, mode));
				await this.chatService.flushSession().catch(error => { if (this.request.value === source) { this.showError(error); } });
				if (this.request.value === source) {
					this.status.textContent = actionDenied ? localize('aiChat.toolNotApproved', "Agent action was not approved; no workspace action was taken.") : localize('aiChat.done', "Response complete");
					this.celebrateTurnFinish(response);
				}
			}
		} catch (error) {
			response.durationMs = Math.max(1, Date.now() - turnStarted);
			response.running = false;
			response.thinkingActive = false;
			response.mascot?.setState('idle');
			this.welcomeMascot.setState('idle');
			if (this.request.value !== source) {
				session.messages.push(this.buildAssistantTurn(response, model, mode, localize('aiChat.stopped', "Response stopped"), true));
				this.chatService.saveSession();
				return;
			}
			if (source.token.isCancellationRequested || isCancellationError(error)) {
				session.messages.push(this.buildAssistantTurn(response, model, mode, localize('aiChat.stopped', "Response stopped"), true));
				this.status.textContent = localize('aiChat.stopped', "Response stopped");
				if (!this.stripToolBlocks(response.content).trim()) {
					response.body.hidden = false;
					response.body.textContent = localize('aiChat.stopped', "Response stopped");
				}
			} else {
				session.messages.push(this.buildAssistantTurn(response, model, mode, localize('aiChat.failed', "The response could not be completed."), true));
				if (!this.input.value.trim()) {
					this.input.value = prompt;
					session.attachments = attachments;
					session.draft = prompt;
				}
				this.renderAttachments();
				if (!this.stripToolBlocks(response.content).trim()) {
					response.body.hidden = false;
					response.body.textContent = localize('aiChat.failed', "The response could not be completed.");
				}
				this.showError(error);
				this.retryButton.hidden = false;
				this.status.textContent = localize('aiChat.retry', "Check the connection and try again");
			}
		} finally {
			if (this.request.value === source) {
				this.activityTimer.clear();
				response.running = false;
				response.thinkingActive = false;
				if (!response.durationMs) { response.durationMs = Math.max(1, Date.now() - turnStarted); }
				this.renderScheduler.cancel();
				this.renderActivityDetails(response);
				this.renderResponse();
				this.request.clear();
				session.updated = Date.now();
				this.chatService.saveSession();
				this.updateControls();
			}
		}
	}

	private newChat(): void {
		this.applicationDiscovery.value?.cancel();
		this.saveDraft();
		this.chatService.createSession();
		this.restoreSession();
		this.input.focus();
	}

	private restoreSession(): void {
		this.activityTimer.clear();
		this.request.value?.cancel();
		this.request.clear();
		this.agentFinishTimeout.clear();
		this.renderScheduler.cancel();
		this.response = undefined;
		this.messageDisposables.clear();
		dom.clearNode(this.messages);
		const session = this.chatService.activeSession;
		this.following = true;
		this.welcome.hidden = !!session.messages.length;
		this.welcomeMascot.setState('idle');
		for (const message of session.messages) {
			this.appendMessage(message.role, message.displayContent || message.content, message.attachments?.map(attachment => attachment.label).join(', '), message.model, message);
		}
		for (const proposal of session.proposals || []) {
			this.renderProposal({ ...proposal, resource: URI.parse(proposal.resource) }, false);
		}
		this.input.value = session.draft;
		this.renderAttachments();
		this.error.hidden = true;
		this.retryButton.hidden = true;
		this.recallIndex = -1;
		this.status.textContent = localize('aiChat.ready', "Ready when you are");
		this.updateControls();
		this.resizeInput();
	}

	private updateControls(): void {
		if (!this.input) {
			return;
		}
		const busy = !!this.request.value;
		const connecting = !!this.applicationDiscovery.value || this.savingConnection;
		const model = this.chatService.connection.model;
		this.updateAgentUI();
		this.buttonLabels.get(this.providerButton)!.textContent = model || localize('aiChat.connect', "Connect a model");
		this.providerButton.setAttribute('aria-label', model ? localize('aiChat.currentModel', "Model: {0}. Choose a model.", model) : localize('aiChat.connect', "Connect a model"));
		this.modelMenu.setAttribute('aria-label', localize('aiChat.selectModel', "Choose a model"));
		this.providerButton.disabled = busy;
		this.settingsButton.disabled = busy || connecting;
		this.disconnectButton.disabled = busy || connecting || !model;
		this.attachButton.disabled = busy;
		this.modeButton.disabled = busy;
		this.testButton.disabled = busy || connecting || !!this.connectionTest.value;
		this.buttonLabels.get(this.sessionTitle)!.textContent = this.chatService.activeSession.title;
		this.sessionTitle.setAttribute('aria-label', localize('aiChat.renameTitle', "Rename conversation: {0}", this.chatService.activeSession.title));
		this.buttonLabels.get(this.modeButton)!.textContent = this.modeLabel(this.chatService.activeSession.mode);
		this.modeButton.setAttribute('aria-label', this.modeLabel(this.chatService.activeSession.mode));
		const session = this.chatService.activeSession;
		const workspace = this.chatService.tools.workspaceDescription || localize('aiChat.openProject', "Open Project");
		this.buttonLabels.get(this.workspaceButton)!.textContent = workspace;
		this.workspaceButton.setAttribute('aria-label', localize('aiChat.projectSetting', "Project: {0}. Open a folder.", workspace));
		this.workspaceButton.disabled = busy;
		const hasWorkspace = this.workspaceService.getWorkspace().folders.length > 0;
		this.branchOption.disabled = busy || !hasWorkspace || !CommandsRegistry.getCommand('git.checkout');
		this.worktreeOption.disabled = busy || !hasWorkspace || !CommandsRegistry.getCommand('git.createWorktree');
		for (const option of [this.branchOption, this.worktreeOption]) {
			option.setAttribute('aria-disabled', String(option.disabled));
			const description = this.menuDescriptions.get(option)!;
			description.textContent = option.disabled
				? localize('aiChat.gitUnavailable', "Available when Git is active in an open workspace")
				: option === this.branchOption ? localize('aiChat.switchBranchHint', "Choose a branch in the current Git repository") : localize('aiChat.newWorktreeHint', "Create an isolated Git working folder");
		}
		const approval = session.approval || 'ask';
		const effort = this.chatService.reasoningEffort;
		this.approvalAnchor.hidden = session.mode !== 'agent';
		if (session.mode !== 'agent') { this.approvalMenu.hidden = true; }
		this.buttonLabels.get(this.approvalButton)!.textContent = this.approvalLabel(approval);
		this.approvalButton.dataset.approval = approval;
		this.approvalButton.setAttribute('aria-label', localize('aiChat.approvalSetting', "Agent approval: {0}", this.approvalLabel(approval)));
		this.buttonLabels.get(this.effortButton)!.textContent = this.effortLabel(effort);
		this.effortButton.dataset.effort = effort;
		this.effortButton.setAttribute('aria-label', localize('aiChat.reasoningEffort', "Reasoning effort: {0}", this.effortLabel(effort)));
		this.effortMenu.setAttribute('aria-label', localize('aiChat.reasoningEffortLabel', "Reasoning effort"));
		this.renderEffortOptions();
		this.updateMenuSelection(this.modeMenu, session.mode);
		this.updateMenuSelection(this.approvalMenu, approval);
		this.updateMenuSelection(this.effortMenu, effort);
		for (const trigger of this.menuTriggers.values()) { trigger.disabled = busy || connecting; }
		if (busy || connecting) { this.closeMenus(); }
		this.sendButton.disabled = !busy && (connecting || !this.input.value.trim());
		this.sendButton.setAttribute('aria-label', busy ? localize('aiChat.stop', "Stop Response") : localize('aiChat.send', "Send"));
		this.sendButton.firstElementChild!.className = ThemeIcon.asClassName(busy ? Codicon.primitiveSquare : Codicon.arrowUp);
		this.transcript.setAttribute('aria-busy', String(busy));
		this.root.classList.toggle('is-busy', busy);
		this.updateTokenSummary();
	}

	private saveDraft(): void {
		this.draftScheduler.cancel();
		this.chatService.updateDraft(this.input.value);
		this.chatService.saveSession();
	}

	private async persistDraft(): Promise<void> {
		const session = this.chatService.activeSession;
		const value = this.input.value;
		try {
			await this.chatService.flushSession();
			if (this.chatService.activeSession === session && this.input.value === value && !this.request.value) {
				this.status.textContent = value ? localize('aiChat.draftSaved', "Draft saved locally") : localize('aiChat.ready', "Ready when you are");
			}
		} catch (error) { this.showError(error); }
	}

	private resizeInput(): void {
		const compact = this.root.clientWidth > 0 && this.root.clientWidth <= 360;
		const minHeight = compact ? 40 : 46;
		const maxHeight = compact ? 150 : 180;
		this.input.style.height = 'auto';
		this.input.style.height = `${Math.min(maxHeight, Math.max(minHeight, this.input.scrollHeight))}px`;
	}

	private addAttachment(attachment: IAIChatAttachment): void {
		const session = this.chatService.activeSession;
		session.attachments = [...session.attachments.filter(item => item.uri !== attachment.uri), attachment].slice(-8);
		this.chatService.saveSession();
		this.renderAttachments();
	}

	private renderAttachments(): void {
		this.attachmentDisposables.clear();
		dom.clearNode(this.attachmentList);
		for (const attachment of this.chatService.activeSession.attachments) {
			const button = this.button(this.attachmentList, attachment.label, Codicon.close, () => {
				this.chatService.activeSession.attachments = this.chatService.activeSession.attachments.filter(item => item !== attachment);
				this.chatService.saveSession();
				this.renderAttachments();
			}, false, this.attachmentDisposables);
			button.classList.add('ai-chat-attachment');
			button.setAttribute('aria-label', localize('aiChat.removeContext', "Remove {0} from context", attachment.label));
			button.dir = 'ltr';
		}
	}

	private async pickAttachment(fromMention = false): Promise<void> {
		if (this.request.value) { return; }
		const cursor = this.input.selectionStart;
		const picks = await this.quickInputService.quickAccess.pick('', { enabledProviderPrefixes: [''], placeholder: localize('aiChat.pickFile', "Search for a file to attach"), preserveValue: true });
		const resource = (picks?.[0] as (IQuickPickItem & { resource?: URI }) | undefined)?.resource;
		if (resource) {
			try {
				this.addAttachment(await this.chatService.tools.attachment(resource));
				if (fromMention && this.input.value[cursor - 1] === '@') {
					this.input.setRangeText('', cursor - 1, cursor, 'end');
				}
				this.saveDraft();
			} catch (error) { this.showError(error); }
		}
		this.input.focus();
	}

	private async pickFilesAndFolders(): Promise<void> {
		const session = this.chatService.activeSession;
		try {
			const resources = await this.fileDialogService.showOpenDialog({
				title: localize('aiChat.pickAttachments', "Attach Files and Folders"),
				openLabel: localize('aiChat.attachSelected', "Attach"),
				canSelectFiles: true,
				canSelectFolders: true,
				canSelectMany: true,
				defaultUri: await this.fileDialogService.defaultFilePath(),
			});
			for (const resource of resources?.slice(0, 8) || []) {
				const attachment = await this.chatService.tools.attachment(resource);
				if (this.chatService.activeSession !== session || this.request.value) { return; }
				this.addAttachment(attachment);
			}
		} catch (error) { this.showError(error); }
		this.input.focus();
	}

	private modeLabel(mode: AIChatMode): string {
		return mode === 'agent' ? localize('aiChat.modeAgent', "Agent") : mode === 'plan' ? localize('aiChat.modePlan', "Plan") : localize('aiChat.modeChat', "Chat");
	}

	private approvalLabel(approval: AIChatApprovalMode): string {
		return approval === 'full' ? localize('aiChat.fullAccess', "Full access") : approval === 'approve' ? localize('aiChat.approveForMe', "Approve for me") : localize('aiChat.askApproval', "Ask for approval");
	}

	private effortLabel(effort: AIChatEffort): string {
		switch (effort) {
			case 'default': return localize('aiChat.effortDefault', "Default");
			case 'none': return localize('aiChat.effortNone', "None");
			case 'minimal': return localize('aiChat.effortMinimal', "Minimal");
			case 'low': return localize('aiChat.effortLow', "Low");
			case 'medium': return localize('aiChat.effortMedium', "Medium");
			case 'high': return localize('aiChat.effortHigh', "High");
			case 'xhigh': return localize('aiChat.effortExtraHigh', "Extra High");
			case 'max': return localize('aiChat.effortMax', "Max");
			default: return effort;
		}
	}

	private renderEffortOptions(): void {
		const levels = this.chatService.reasoningLevels;
		const key = JSON.stringify(levels);
		if (this.renderedEffortLevels === key) { return; }
		this.renderedEffortLevels = key;
		this.effortMenuDisposables.clear();
		dom.clearNode(this.effortMenu);
		this.menuOptions.set(this.effortMenu, []);
		for (const level of levels) {
			this.addMenuOption(this.effortMenu, this.effortLabel(level), level === 'default'
				? localize('aiChat.defaultReasoningHint', "Use the model provider's default reasoning")
				: '', Codicon.lightbulb, level, () => this.setEffort(level), this.effortMenuDisposables);
		}
		if (levels.length === 1) {
			dom.append(this.effortMenu, dom.$('p.ai-chat-menu-note', undefined, localize('aiChat.noReasoningLevels', "No adjustable reasoning levels are configured for this model. OpenCode supplies supported levels automatically.")));
		}
	}

	private createMenu(className: string, trigger: HTMLButtonElement): HTMLElement {
		const menu = dom.append(this.root, dom.$('.ai-chat-popover', { role: 'menu', 'aria-label': trigger.getAttribute('aria-label')!, hidden: 'true' }));
		menu.classList.add(...className.split(' '));
		this.menuTriggers.set(menu, trigger);
		this.menuOptions.set(menu, []);
		trigger.setAttribute('aria-expanded', 'false');
		trigger.setAttribute('aria-haspopup', 'menu');
		this._register(dom.addDisposableListener(trigger, dom.EventType.KEY_DOWN, event => {
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				if (menu.hidden) { trigger.click(); }
				const options = this.menuOptions.get(menu)!.filter(option => !option.disabled);
				if (options.length) { (event.key === 'ArrowUp' ? options.at(-1) : options[0])?.focus(); }
			}
		}));
		this._register(dom.addDisposableListener(menu, dom.EventType.KEY_DOWN, event => {
			const options = this.menuOptions.get(menu)!.filter(option => !option.disabled);
			if (!options.length) { return; }
			const current = options.indexOf(dom.getActiveElement() as HTMLButtonElement);
			let next = current;
			if (event.key === 'ArrowDown') { next = (current + 1) % options.length; }
			else if (event.key === 'ArrowUp') { next = (current + options.length - 1) % options.length; }
			else if (event.key === 'Home') { next = 0; }
			else if (event.key === 'End') { next = options.length - 1; }
			else { return; }
			event.preventDefault();
			options[next]?.focus();
		}));
		return menu;
	}

	private addMenuOption(menu: HTMLElement, label: string, description: string, icon: ThemeIcon, value: string | undefined, action: () => void, store: DisposableStore = this._store): HTMLButtonElement {
		const option = dom.append(menu, dom.$('button.ai-chat-menu-option', { type: 'button', role: value ? 'menuitemradio' : 'menuitem', 'aria-checked': value ? 'false' : undefined })) as HTMLButtonElement;
		if (value) { option.dataset.value = value; }
		const glyph = dom.append(option, dom.$('span.ai-chat-menu-icon', { 'aria-hidden': 'true' }));
		glyph.classList.add(...ThemeIcon.asClassNameArray(icon));
		const copy = dom.append(option, dom.$('span.ai-chat-menu-copy'));
		dom.append(copy, dom.$('span.ai-chat-menu-label', undefined, label));
		this.menuDescriptions.set(option, dom.append(copy, dom.$('span.ai-chat-menu-description', undefined, description)));
		const check = dom.append(option, dom.$('span.ai-chat-menu-check', { 'aria-hidden': 'true' }));
		check.classList.add(...ThemeIcon.asClassNameArray(Codicon.check));
		this.menuOptions.get(menu)!.push(option);
		store.add(dom.addDisposableListener(option, dom.EventType.CLICK, () => {
			if (option.disabled) { return; }
			this.menuTriggers.get(menu)!.focus();
			this.closeMenus();
			action();
		}));
		return option;
	}

	private toggleMenu(menu: HTMLElement): void {
		const open = menu.hidden;
		this.closeMenus();
		if (open) {
			const trigger = this.menuTriggers.get(menu)!;
			if (trigger.disabled || !trigger.checkVisibility()) { return; }
			menu.hidden = false;
			trigger.setAttribute('aria-expanded', 'true');
			const root = this.root.getBoundingClientRect();
			const anchor = trigger.getBoundingClientRect();
			const gap = 8;
			menu.style.maxWidth = `${Math.max(0, root.width - gap * 2)}px`;
			menu.style.maxHeight = `${Math.max(0, Math.max(anchor.top - root.top, root.bottom - anchor.bottom) - gap * 2)}px`;
			const size = menu.getBoundingClientRect();
			const left = Math.max(gap, Math.min(anchor.left - root.left, root.width - size.width - gap));
			const below = menu.classList.contains('ai-chat-popover-below') && root.bottom - anchor.bottom > size.height + gap || anchor.top - root.top < size.height + gap;
			menu.style.left = `${left}px`;
			menu.style.top = `${below ? anchor.bottom - root.top + gap : anchor.top - root.top - size.height - gap}px`;
			const options = this.menuOptions.get(menu)!.filter(option => !option.disabled);
			(options.find(option => option.classList.contains('checked')) || options[0])?.focus();
		}
	}

	private closeMenus(): void {
		for (const [menu, trigger] of this.menuTriggers) {
			menu.hidden = true;
			trigger.setAttribute('aria-expanded', 'false');
		}
	}

	private updateMenuSelection(menu: HTMLElement, value: string): void {
		for (const option of this.menuOptions.get(menu) || []) {
			const selected = option.dataset.value === value;
			option.setAttribute('aria-checked', String(selected));
			option.classList.toggle('checked', selected);
		}
	}

	private setMode(mode: AIChatMode): void {
		const session = this.chatService.activeSession;
		if (session.mode === mode) { return; }
		session.mode = mode;
		this.chatService.saveSession();
		this.status.textContent = mode === 'agent' ? localize('aiChat.agentHint', "Read workspace files and propose changes for review") : mode === 'plan' ? localize('aiChat.planHint', "Create a plan with steps, risks, and validation") : localize('aiChat.chatHint', "Ask questions and explore attached code");
		this.updateControls();
		this.input.focus();
	}

	private setApproval(approval: AIChatApprovalMode): void {
		this.chatService.activeSession.approval = approval;
		this.chatService.saveSession();
		this.updateControls();
	}

	private setEffort(effort: AIChatEffort): void {
		if (!this.chatService.reasoningLevels.includes(effort)) { return; }
		this.chatService.activeSession.effort = effort;
		void this.chatService.flushSession().catch(error => this.showError(error));
		this.updateControls();
	}

	private async confirmAgentTool(
		view: IResponseView,
		tool: string,
		_path: string,
		stepId: string,
		token: CancellationToken,
		isAutoApproveReads: () => boolean,
		onApproveReads: () => void,
	): Promise<boolean> {
		const isReadOnly = tool === 'list_files' || tool === 'search_text' || tool === 'read_file' || tool === 'diagnostics';
		if (isReadOnly && isAutoApproveReads()) {
			return true;
		}
		if (token.isCancellationRequested) { return false; }
		return await new Promise<boolean>(resolve => {
			let settled = false;
			const finish = (allow: boolean, allowReads = false) => {
				if (settled) { return; }
				settled = true;
				view.pendingApprovals.delete(stepId);
				listener.dispose();
				if (allowReads) { onApproveReads(); }
				resolve(allow);
			};
			const listener = token.onCancellationRequested(() => finish(false));
			view.pendingApprovals.set(stepId, finish);
			view.expanded = true;
			this.status.textContent = localize('aiChat.waitingApproval', "Waiting for approval…");
			this.renderActivityDetails(view);
			this.updateActivityHeader(view);
			if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
		});
	}

	private async pickModel(): Promise<void> {
		if (!this.modelMenu.hidden) { this.closeMenus(); return; }
		if (this.request.value || this.applicationDiscovery.value) { return; }
		const application = this.chatService.connection.application;
		if (application) {
			const source = new CancellationTokenSource();
			this.applicationDiscovery.value = source;
			this.updateControls();
			try { await this.chatService.discoverApplication(application, this.workspaceDirectory, source.token); }
			catch (error) { if (!source.token.isCancellationRequested) { this.showError(error); } }
			finally { this.applicationDiscovery.clear(); this.updateControls(); }
			if (source.token.isCancellationRequested) { return; }
		}
		this.modelMenuDisposables.clear();
		dom.clearNode(this.modelMenu);
		this.menuOptions.set(this.modelMenu, []);
		const current = this.chatService.connection;
		const connections = [...this.chatService.connections];
		if (current.model && !connections.some(connection => connection.model === current.model && connection.endpoint === current.endpoint && connection.providerID === current.providerID && connection.application === current.application)) { connections.unshift(current); }
		for (const [index, connection] of connections.entries()) {
			const option = this.addMenuOption(this.modelMenu, connection.label || connection.model, connection.application === 'opencode' ? `${connection.providerID} · OpenCode` : connection.endpoint, Codicon.hubot, String(index), () => {
				void this.selectModel(connection);
			}, this.modelMenuDisposables);
			const selected = connection.model === current.model && connection.endpoint === current.endpoint && connection.providerID === current.providerID && connection.application === current.application;
			option.classList.toggle('checked', selected);
			option.setAttribute('aria-checked', String(selected));
		}
		this.addMenuOption(this.modelMenu, localize('aiChat.connectApp', "Connect an App…"), localize('aiChat.connectAppHint', "Use models from OpenCode, Ollama, or LM Studio"), Codicon.plug, undefined, () => { void this.connectApplication(); }, this.modelMenuDisposables);
		this.addMenuOption(this.modelMenu, localize('aiChat.addModel', "Connect Another Model…"), localize('aiChat.addModelHint', "Add your provider, endpoint, and model"), Codicon.add, undefined, () => this.toggleConnection(true), this.modelMenuDisposables);
		this.addMenuOption(this.modelMenu, localize('aiChat.settings', "Model Settings"), localize('aiChat.settingsHint', "Configure the model connection"), Codicon.settingsGear, undefined, () => this.toggleConnection(true), this.modelMenuDisposables);
		this.toggleMenu(this.modelMenu);
	}

	private async selectModel(connection: IAIChatConnection): Promise<void> {
		this.savingConnection = true;
		this.updateControls();
		try {
			await this.chatService.selectConnection(connection);
			this.chatService.activeSession.model = connection.model;
			this.chatService.saveSession();
		} catch (error) { this.showError(error); }
		finally { this.savingConnection = false; this.updateControls(); }
	}

	private get workspaceDirectory(): string | undefined {
		const folder = this.workspaceService.getWorkspace().folders[0]?.uri;
		return folder?.scheme === 'file' ? folder.fsPath : undefined;
	}

	private async connectApplication(application?: 'opencode' | 'ollama' | 'lmstudio'): Promise<void> {
		if (this.request.value || this.applicationDiscovery.value) { return; }
		const apps: { id: 'opencode' | 'ollama' | 'lmstudio'; label: string; description: string }[] = [
			{ id: 'opencode', label: 'OpenCode', description: localize('aiChat.openCodeAppHint', "Use its connected providers, models, and reasoning levels") },
			{ id: 'ollama', label: 'Ollama', description: localize('aiChat.ollamaAppHint', "Discover models from the local Ollama server") },
			{ id: 'lmstudio', label: 'LM Studio', description: localize('aiChat.lmStudioAppHint', "Discover models from the local LM Studio server") },
		];
		const selected = application ? apps.find(app => app.id === application) : await this.quickInputService.pick(apps, { placeHolder: localize('aiChat.chooseApp', "Choose an app to connect") });
		if (!selected) { return; }
		const source = new CancellationTokenSource();
		this.applicationDiscovery.value = source;
		this.updateControls();
		this.error.hidden = true;
		this.status.textContent = localize('aiChat.detectingApp', "Looking for {0} and its models…", selected.label);
		try {
			const connections = await this.chatService.discoverApplication(selected.id, this.workspaceDirectory, source.token);
			if (source.token.isCancellationRequested) { return; }
			if (!connections.length) { throw new Error(localize('aiChat.noAppModels', "No connected models were found in {0}. Connect a provider or load a model there, then try again.", selected.label)); }
			const model = await this.quickInputService.pick(connections.map(connection => ({
				label: connection.label || connection.model, description: connection.providerID || selected.label, detail: connection.model, connection,
			})), { placeHolder: localize('aiChat.chooseAppModel', "Choose a model from {0}", selected.label), matchOnDescription: true, matchOnDetail: true }, source.token);
			if (!model || source.token.isCancellationRequested) { this.status.textContent = localize('aiChat.ready', "Ready when you are"); return; }
			await this.chatService.selectConnection(model.connection);
			this.chatService.activeSession.model = model.connection.model;
			this.chatService.saveSession();
			this.toggleConnection(false);
			this.updateControls();
			this.status.textContent = localize('aiChat.appConnected', "Connected to {0} · {1}", selected.label, model.label);
			this.input.focus();
		} catch (error) {
			if (!source.token.isCancellationRequested) { this.showError(error); this.status.textContent = localize('aiChat.appNotConnected', "App connection could not be completed"); }
		} finally { this.applicationDiscovery.clear(); this.updateControls(); }
	}

	private runCommand(id: string): void {
		void this.commandService.executeCommand(id).catch(error => this.showError(error));
	}

	private async testConnection(): Promise<void> {
		if (this.connectionTest.value) { this.connectionTest.value.cancel(); return; }
		const source = new CancellationTokenSource();
		this.connectionTest.value = source;
		this.buttonLabels.get(this.testButton)!.textContent = localize('aiChat.testing', "Cancel Test");
		this.saveButton.disabled = true;
		this.status.textContent = localize('aiChat.testingStatus', "Testing model connection…");
		this.error.hidden = true;
		try {
			await this.chatService.testConnection(this.readConnection(), this.keyInput.value, source.token, this.workspaceDirectory);
			this.status.textContent = localize('aiChat.testSuccess', "Model connection is working");
		} catch (error) {
			if (!source.token.isCancellationRequested) { this.showError(error); }
			this.status.textContent = localize('aiChat.testEnded', "Connection test ended");
		} finally {
			this.connectionTest.clear();
			this.saveButton.disabled = false;
			this.buttonLabels.get(this.testButton)!.textContent = localize('aiChat.test', "Test Connection");
		}
	}

	private async renameSession(): Promise<void> {
		const session = this.chatService.activeSession;
		const title = await this.quickInputService.input({ title: localize('aiChat.rename', "Rename Conversation"), value: session.title, placeHolder: localize('aiChat.conversationTitle', "Conversation title") });
		if (title?.trim()) {
			session.title = title.trim().slice(0, 120);
			this.chatService.saveSession();
			this.updateControls();
		}
	}

	private async showHistory(): Promise<void> {
		this.saveDraft();
		const picked = await this.quickInputService.pick([...this.chatService.sessions].sort((a, b) => b.updated - a.updated).map(session => ({
			label: session.title, description: session.model || this.modeLabel(session.mode), detail: session.messages.find(message => message.role === 'user')?.displayContent,
			session, buttons: [{ iconClass: ThemeIcon.asClassName(Codicon.trash), tooltip: localize('aiChat.deleteSession', "Delete Conversation") }],
		})), {
			placeHolder: localize('aiChat.historySearch', "Search conversations"), matchOnDescription: true, matchOnDetail: true,
			onDidTriggerItemButton: context => {
				const active = context.item.session.id === this.chatService.activeSession.id;
				this.chatService.deleteSession(context.item.session.id);
				context.removeItem();
				if (active) { this.restoreSession(); }
			},
		});
		if (picked) {
			this.saveDraft();
			this.chatService.selectSession(picked.session.id);
			this.restoreSession();
		}
	}

	private recallPrompt(direction: number): void {
		const prompts = this.chatService.activeSession.messages.filter(message => message.role === 'user');
		if (this.recallIndex < 0) { this.recalledDraft = this.input.value; }
		this.recallIndex = Math.min(prompts.length - 1, Math.max(-1, this.recallIndex + direction));
		const message = prompts[prompts.length - 1 - this.recallIndex];
		this.input.value = this.recallIndex < 0 ? this.recalledDraft || '' : message.displayContent || message.content;
		this.resizeInput();
		this.updateControls();
	}

	private async retry(): Promise<void> {
		if (this.request.value) { return; }
		this.saveDraft();
		const draft = this.input.value;
		const attachments = [...this.chatService.activeSession.attachments];
		const messages = this.chatService.activeSession.messages;
		if (messages.at(-1)?.incomplete) { messages.pop(); }
		const user = messages.at(-1);
		if (user?.role === 'user') {
			messages.pop();
			this.chatService.activeSession.draft = draft || user.displayContent || user.content;
			this.chatService.activeSession.attachments = attachments.length ? attachments : [...user.attachments || []];
		}
		this.restoreSession();
		await this.send();
	}

	private stripToolBlocks(content: string): string {
		return content.replace(/^[ \t]*```ide-tool[^\S\r\n]*\r?\n[\s\S]*?(?:^[ \t]*```[^\S\r\n]*$|$(?![\s\S]))/gm, '').replace(/\n{3,}/g, '\n\n');
	}

	private renderMessage(view: IResponseView): void {
		view.codeActions.clear();
		const content = this.stripToolBlocks(view.content).trim();
		if (!content) {
			view.rendered.clear();
			dom.clearNode(view.body);
			view.body.hidden = true;
			view.copyButton.disabled = !view.content;
			return;
		}
		view.body.hidden = false;
		const complete = getAIChatCodeBlocks(content);
		view.rendered.value = this.markdownRenderer.render(new MarkdownString(content), {
			sanitizerConfig: { remoteImageIsAllowed: () => false },
			codeBlockRenderer: (language, code) => this.renderCodeBlock(view, { language, code }, complete.some(block => block.code === code.replace(/\r?\n$/, ''))),
			asyncRenderCallback: () => { if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; } },
		});
		dom.reset(view.body, view.rendered.value.element);
		// Markdown creates these elements; their handles are not exposed by the renderer.
		// eslint-disable-next-line eslint-js/no-restricted-syntax
		for (const paragraph of view.body.getElementsByTagName('p')) { paragraph.dir = 'auto'; }
		// eslint-disable-next-line eslint-js/no-restricted-syntax
		for (const item of view.body.getElementsByTagName('li')) { item.dir = 'auto'; }
		view.copyButton.disabled = !content;
	}

	private buildAssistantTurn(view: IResponseView, model: string, mode: AIChatMode, fallback?: string, incomplete = false): IAIChatTurn {
		return {
			role: 'assistant',
			content: view.content || fallback || '',
			model,
			mode,
			...(view.agentId ? { agentId: view.agentId } : {}),
			timestamp: Date.now(),
			...(incomplete ? { incomplete: true } : {}),
			...(view.thinking ? { thinking: view.thinking } : {}),
			...(view.thinkingMs ? { thinkingMs: view.thinkingMs } : {}),
			...(view.durationMs ? { durationMs: view.durationMs } : {}),
			...(view.steps.length ? { steps: view.steps.map(step => ({ ...step })) } : {}),
			...(view.usage ? { usage: view.usage } : {}),
		};
	}

	private mergeUsage(current: IAIChatUsage | undefined, next: IAIChatUsage): IAIChatUsage {
		const input = (current?.input || 0) + (next.input || 0);
		const output = (current?.output || 0) + (next.output || 0);
		const reasoning = (current?.reasoning || 0) + (next.reasoning || 0);
		const cacheRead = (current?.cacheRead || 0) + (next.cacheRead || 0);
		const cacheWrite = (current?.cacheWrite || 0) + (next.cacheWrite || 0);
		const nextTotal = next.total ?? ((next.input || 0) + (next.output || 0) + (next.reasoning || 0) + (next.cacheRead || 0) + (next.cacheWrite || 0));
		const total = (current?.total || 0) + nextTotal;
		const cost = (current?.cost || 0) + (next.cost || 0);
		return {
			...(input > 0 ? { input } : {}),
			...(output > 0 ? { output } : {}),
			...(reasoning > 0 ? { reasoning } : {}),
			...(cacheRead > 0 ? { cacheRead } : {}),
			...(cacheWrite > 0 ? { cacheWrite } : {}),
			...(total > 0 ? { total } : {}),
			...(cost > 0 ? { cost } : {}),
		};
	}

	private createTokenPill(parent: HTMLElement): HTMLButtonElement {
		const button = dom.append(parent, dom.$('button.ai-chat-button.ai-chat-token-pill', {
			type: 'button',
			'aria-label': localize('aiChat.toggleContext', "Toggle session context"),
			'aria-expanded': 'false',
		})) as HTMLButtonElement;
		const ns = 'http://www.w3.org/2000/svg';
		const svg = document.createElementNS(ns, 'svg');
		svg.setAttribute('viewBox', '0 0 16 16');
		svg.setAttribute('aria-hidden', 'true');
		svg.classList.add('ai-chat-token-ring');
		const track = document.createElementNS(ns, 'circle');
		track.setAttribute('cx', '8');
		track.setAttribute('cy', '8');
		track.setAttribute('r', '5.5');
		track.classList.add('ai-chat-token-ring-track');
		const progress = document.createElementNS(ns, 'circle');
		progress.setAttribute('cx', '8');
		progress.setAttribute('cy', '8');
		progress.setAttribute('r', '5.5');
		progress.classList.add('ai-chat-token-ring-progress');
		svg.appendChild(track);
		svg.appendChild(progress);
		button.appendChild(svg);
		this.tokenRingProgress = progress;
		this.tokenPillLabel = dom.append(button, dom.$('span.ai-chat-token-pill-label', undefined, '0'));
		this._register(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), button, () => localize('aiChat.toggleContext', "Toggle session context")));
		this._register(dom.addDisposableListener(button, dom.EventType.CLICK, () => this.toggleContextPanel()));
		return button;
	}

	private renderContextPanelContainer(parent: HTMLElement): void {
		this.contextPanel = dom.append(parent, dom.$('.ai-chat-context-panel', { 'aria-label': localize('aiChat.sessionContextTitle', "Session context and token usage") }));
		this.contextPanel.hidden = true;
		const top = dom.append(this.contextPanel, dom.$('.ai-chat-context-panel-header'));
		dom.append(top, dom.$('h3', undefined, localize('aiChat.sessionContextHeading', "Session Context")));
		this.button(top, localize('aiChat.closeContext', "Close"), Codicon.close, () => this.toggleContextPanel(false), true);
		this.contextBody = dom.append(this.contextPanel, dom.$('.ai-chat-context-panel-body'));
	}

	private static readonly internalTurns = new WeakSet<IAIChatTurn>();

	private isInternalTurn(turn: IAIChatTurn): boolean {
		return AIChatView.internalTurns.has(turn) || (turn.role === 'user' && turn.content.startsWith('IDE review result:'));
	}

	private toggleContextPanel(show = Boolean(this.contextPanel.hidden)): void {
		this.contextPanel.hidden = !show;
		this.tokenPill.setAttribute('aria-expanded', String(show));
		this.tokenPill.classList.toggle('active', show);
		if (show) {
			if (!this.request.value) { this.connectionPanel.hidden = true; }
			this.toggleAgentPanel(false);
			this.closeMenus();
			this.renderContextPanel();
		}
	}

	private computeSessionStats(): {
		total: number;
		input: number;
		output: number;
		reasoning: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		userMessages: number;
		assistantMessages: number;
		contextLimit: number | undefined;
		usagePercent: number | undefined;
	} {
		const session = this.chatService.activeSession;
		let input = 0;
		let output = 0;
		let reasoning = 0;
		let cacheRead = 0;
		let cacheWrite = 0;
		let total = 0;
		let cost = 0;
		let userMessages = 0;
		let assistantMessages = 0;
		const addUsage = (usage: IAIChatUsage | undefined) => {
			if (!usage) { return; }
			input += usage.input || 0;
			output += usage.output || 0;
			reasoning += usage.reasoning || 0;
			cacheRead += usage.cacheRead || 0;
			cacheWrite += usage.cacheWrite || 0;
			cost += usage.cost || 0;
			total += usage.total ?? ((usage.input || 0) + (usage.output || 0) + (usage.reasoning || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0));
		};
		for (const message of session.messages) {
			if (this.isInternalTurn(message)) { continue; }
			if (message.role === 'user') { userMessages++; }
			else {
				assistantMessages++;
				addUsage(message.usage);
			}
		}
		if (this.response?.running && this.response.usage) {
			addUsage(this.response.usage);
		}
		const contextLimit = this.chatService.contextLimit;
		const usagePercent = contextLimit && contextLimit > 0 ? Math.min(100, Math.round((total / contextLimit) * 100)) : undefined;
		return { total, input, output, reasoning, cacheRead, cacheWrite, cost, userMessages, assistantMessages, contextLimit, usagePercent };
	}

	private updateTokenSummary(): void {
		if (!this.tokenPill) { return; }
		const stats = this.computeSessionStats();
		this.tokenPillLabel.textContent = this.formatCount(stats.total);
		const circumference = 2 * Math.PI * 5.5;
		const fraction = stats.contextLimit && stats.contextLimit > 0
			? Math.min(1, stats.total / stats.contextLimit)
			: stats.total > 0 ? 0.25 : 0;
		this.tokenRingProgress.style.strokeDasharray = `${circumference.toFixed(2)}`;
		this.tokenRingProgress.style.strokeDashoffset = `${(circumference * (1 - fraction)).toFixed(2)}`;
		this.tokenPill.classList.toggle('high-usage', stats.usagePercent !== undefined && stats.usagePercent >= 80 && stats.usagePercent < 95);
		this.tokenPill.classList.toggle('critical-usage', stats.usagePercent !== undefined && stats.usagePercent >= 95);
		this.tokenPill.setAttribute('aria-label', stats.contextLimit
			? localize('aiChat.tokenSummaryLimit', "Toggle session context ({0} / {1} tokens, {2}%)", stats.total.toLocaleString(), stats.contextLimit.toLocaleString(), stats.usagePercent ?? 0)
			: localize('aiChat.tokenSummary', "Toggle session context ({0} tokens)", stats.total.toLocaleString()));
		if (!this.contextPanel.hidden) {
			this.renderContextPanel(stats);
		}
	}

	private renderContextPanel(stats = this.computeSessionStats()): void {
		dom.clearNode(this.contextBody);
		const session = this.chatService.activeSession;
		const connection = this.chatService.connection;
		let providerName = connection.providerID || connection.application || '';
		if (!providerName && connection.endpoint) {
			try { providerName = new URL(connection.endpoint).hostname; } catch { providerName = connection.endpoint; }
		}
		const grid = dom.append(this.contextBody, dom.$('.ai-chat-context-grid'));
		const addStat = (label: string, value: string, dir: 'auto' | 'ltr' = 'ltr') => {
			const cell = dom.append(grid, dom.$('.ai-chat-context-stat'));
			dom.append(cell, dom.$('span.ai-chat-context-stat-label', undefined, label));
			dom.append(cell, dom.$('strong.ai-chat-context-stat-value', { dir, title: value }, value));
		};
		addStat(localize('aiChat.ctxSession', "Session"), session.title, 'auto');
		addStat(localize('aiChat.ctxMessages', "Messages"), String(stats.userMessages + stats.assistantMessages));
		addStat(localize('aiChat.ctxProvider', "Provider"), providerName || '—');
		addStat(localize('aiChat.ctxModel', "Model"), session.model || connection.model || '—');
		addStat(localize('aiChat.ctxLimit', "Context Limit"), stats.contextLimit ? stats.contextLimit.toLocaleString() : '—');
		addStat(localize('aiChat.ctxTotalTokens', "Total Tokens"), stats.total.toLocaleString());
		addStat(localize('aiChat.ctxUsage', "Usage"), stats.usagePercent !== undefined ? `${stats.usagePercent}%` : '—');
		addStat(localize('aiChat.ctxInputTokens', "Input Tokens"), stats.input.toLocaleString());
		addStat(localize('aiChat.ctxOutputTokens', "Output Tokens"), stats.output.toLocaleString());
		addStat(localize('aiChat.ctxReasoningTokens', "Reasoning Tokens"), stats.reasoning.toLocaleString());
		addStat(localize('aiChat.ctxCacheTokens', "Cache Tokens (read / write)"), `${stats.cacheRead.toLocaleString()} / ${stats.cacheWrite.toLocaleString()}`);
		addStat(localize('aiChat.ctxUserAssistant', "User / Assistant"), `${stats.userMessages} / ${stats.assistantMessages}`);
		addStat(localize('aiChat.ctxCost', "Total Cost"), `$${stats.cost.toFixed(stats.cost >= 0.01 || stats.cost === 0 ? 2 : 4)}`);
		addStat(localize('aiChat.ctxCreated', "Session Created"), this.formatTimestamp(session.created || session.updated));
		addStat(localize('aiChat.ctxLastActivity', "Last Activity"), this.formatTimestamp(session.updated));

		if (stats.usagePercent !== undefined) {
			const meter = dom.append(this.contextBody, dom.$('.ai-chat-context-meter'));
			const bar = dom.append(meter, dom.$('.ai-chat-context-meter-fill'));
			bar.style.width = `${stats.usagePercent}%`;
		}

		const turns = session.messages.filter(turn => !this.isInternalTurn(turn));
		if (this.response?.running) {
			turns.push(this.buildAssistantTurn(this.response, connection.model, session.mode));
		}
		if (turns.length) {
			dom.append(this.contextBody, dom.$('h4.ai-chat-context-turns-title', undefined, localize('aiChat.ctxTurnBreakdown', "Message breakdown")));
			const list = dom.append(this.contextBody, dom.$('.ai-chat-context-turns'));
			for (const turn of turns) {
				const row = dom.append(list, dom.$('.ai-chat-context-turn'));
				const left = dom.append(row, dom.$('.ai-chat-context-turn-meta'));
				dom.append(left, dom.$('span.ai-chat-context-turn-role', undefined, turn.role === 'user' ? localize('aiChat.userRole', "user") : localize('aiChat.assistantRole', "assistant")));
				if (turn.model) { dom.append(left, dom.$('span', { dir: 'ltr' }, turn.model)); }
				if (turn.timestamp) { dom.append(left, dom.$('span', { dir: 'ltr' }, this.formatTimestamp(turn.timestamp))); }
				if (turn.role === 'assistant') {
					const u = turn.usage;
					const total = u?.total ?? ((u?.input || 0) + (u?.output || 0) + (u?.reasoning || 0) + (u?.cacheRead || 0) + (u?.cacheWrite || 0));
					const detailParts: string[] = [];
					if (total > 0) { detailParts.push(`${total.toLocaleString()} tok`); }
					if (u?.input) { detailParts.push(`in ${u.input.toLocaleString()}`); }
					if (u?.output) { detailParts.push(`out ${u.output.toLocaleString()}`); }
					if (u?.reasoning) { detailParts.push(`reason ${u.reasoning.toLocaleString()}`); }
					if (u?.cacheRead) { detailParts.push(`cache ${u.cacheRead.toLocaleString()}`); }
					if (turn.steps?.length) { detailParts.push(`${turn.steps.length} steps`); }
					if (turn.durationMs) { detailParts.push(this.formatDuration(turn.durationMs)); }
					if (detailParts.length) {
						dom.append(row, dom.$('.ai-chat-context-turn-usage', { dir: 'ltr' }, detailParts.join(' · ')));
					}
				}
			}
		}
	}

	private formatTimestamp(ms: number): string {
		try {
			return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
		} catch {
			return String(ms);
		}
	}

	private applyStepEvent(view: IResponseView, event: IAIChatStepEvent): void {
		const existing = view.steps.find(step => step.id === event.id);
		if (existing) {
			existing.state = event.state;
			if (event.durationMs !== undefined) { existing.durationMs = event.durationMs; }
			if (event.detail !== undefined) { existing.detail = event.detail; }
			if (event.proposal) { existing.proposalState = event.proposal.state; }
		} else {
			view.steps.push({
				id: event.id,
				tool: event.tool,
				path: event.path,
				...(event.query ? { query: event.query } : {}),
				state: event.state,
				...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
				...(event.detail !== undefined ? { detail: event.detail } : {}),
				...(event.proposal ? { proposalState: event.proposal.state } : {}),
			});
		}
		if (!view.hasManualToggle) { view.expanded = true; }
		this.renderActivityDetails(view);
		this.updateActivityHeader(view);
		if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
	}

	private updateActivityHeader(view: IResponseView): void {
		const hasThinkingText = Boolean(view.thinking.trim()) || Boolean(!view.running && view.usage?.reasoning && view.usage.reasoning > 0);
		const hasDetails = hasThinkingText || view.steps.length > 0;
		const visible = Boolean(view.running || hasDetails || view.thinkingMs > 0 || view.durationMs > 0 || view.usage);
		view.activity.hidden = !visible;
		if (!visible) { return; }

		const elapsed = view.running && view.startedAt ? Math.max(0, Date.now() - view.startedAt) : view.durationMs;
		const hasWaiting = view.steps.some(step => step.state === 'waiting');
		const hasRunningStep = view.steps.some(step => step.state === 'running');
		const hasFailure = view.steps.some(step => step.state === 'error' || step.state === 'denied');
		const icon = view.running
			? Codicon.loading
			: hasFailure ? Codicon.warning : view.steps.length ? Codicon.check : Codicon.lightbulb;
		view.activityStatusIcon.className = `ai-chat-activity-status ${ThemeIcon.asClassName(icon)}${view.running ? ' codicon-modifier-spin' : ''}`;

		if (view.running) {
			view.activityPrimary.textContent = hasWaiting
				? localize('aiChat.activityWaiting', "Waiting for approval · {0}", this.formatDuration(elapsed))
				: hasRunningStep
					? localize('aiChat.activityWorking', "Working · {0}", this.formatDuration(elapsed))
					: view.thinkingActive || !this.stripToolBlocks(view.content).trim()
						? localize('aiChat.activityThinking', "Thinking · {0}", this.formatDuration(elapsed))
						: localize('aiChat.activityResponding', "Responding · {0}", this.formatDuration(elapsed));
		} else {
			const thoughtMs = view.thinkingMs || elapsed;
			view.activityPrimary.textContent = localize('aiChat.thoughtFor', "Thought for {0}", this.formatDuration(thoughtMs));
		}

		const meta: string[] = [];
		const thoughtDuration = view.thinkingMs || elapsed;
		if (!view.running && elapsed > thoughtDuration + 400) {
			meta.push(localize('aiChat.totalDuration', "Total {0}", this.formatDuration(elapsed)));
		}
		if (view.steps.length) {
			meta.push(view.steps.length === 1 ? localize('aiChat.oneStep', "1 step") : localize('aiChat.manySteps', "{0} steps", view.steps.length));
		}
		if (view.usage?.reasoning) {
			meta.push(localize('aiChat.reasoningTokens', "{0} reasoning", this.formatCount(view.usage.reasoning)));
		}
		if (view.usage?.output) {
			meta.push(localize('aiChat.outputTokens', "{0} out", this.formatCount(view.usage.output)));
		} else if (view.usage?.total) {
			meta.push(localize('aiChat.totalTokens', "{0} tokens", this.formatCount(view.usage.total)));
		}
		if (view.effort && view.effort !== 'default') {
			meta.push(this.effortLabel(view.effort));
		}
		if (view.mode && view.mode !== 'chat') {
			meta.push(this.modeLabel(view.mode));
		}
		view.activityMeta.textContent = meta.join(' · ');

		view.activityChevron.hidden = !hasDetails;
		view.activityCollapse.hidden = !hasDetails;
		const isExpanded = Boolean(hasDetails && view.expanded);
		view.activity.classList.toggle('running', Boolean(view.running));
		view.activity.classList.toggle('expanded', isExpanded);
		view.activityBody.setAttribute('aria-hidden', String(!isExpanded));
		view.activityToggle.setAttribute('aria-expanded', String(isExpanded));
		view.activityChevron.className = `ai-chat-activity-chevron ${ThemeIcon.asClassName(view.expanded ? Codicon.chevronDown : Codicon.chevronRight)}`;
	}

	private renderActivityDetails(view: IResponseView): void {
		const showThinkingNote = !view.thinking.trim() && !view.running && Boolean(view.usage?.reasoning && view.usage.reasoning > 0);
		view.thinkingBlock.hidden = !view.thinking.trim() && !showThinkingNote;
		view.thinkingBody.textContent = view.thinking.trim()
			? view.thinking
			: showThinkingNote
				? localize('aiChat.hiddenReasoningNote', "{0} reasoning tokens (provider returned summary count only).", this.formatCount(view.usage!.reasoning!))
				: '';

		dom.clearNode(view.stepsList);
		view.stepsList.hidden = !view.steps.length;
		for (const step of view.steps) {
			const item = dom.append(view.stepsList, dom.$('.ai-chat-step', { 'data-state': step.state }));
			const row = dom.append(item, dom.$('.ai-chat-step-row'));
			const glyph = dom.append(row, dom.$('span.ai-chat-step-icon', { 'aria-hidden': 'true' }));
			glyph.classList.add(...ThemeIcon.asClassNameArray(this.stepIcon(step.tool, step.state)));
			if (step.state === 'running') { glyph.classList.add('codicon-modifier-spin'); }
			dom.append(row, dom.$('span.ai-chat-step-label', undefined, this.stepLabel(step.tool)));
			const targetText = step.query ? `"${step.query}" · ${step.path || '.'}` : (step.path || '.');
			dom.append(row, dom.$('span.ai-chat-step-path', { dir: 'ltr', title: targetText }, targetText));
			const statusText = step.state === 'waiting'
				? localize('aiChat.stepWaiting', "Approval needed")
				: step.state === 'running'
					? localize('aiChat.stepRunning', "Running…")
					: step.state === 'error'
						? localize('aiChat.stepError', "Failed")
						: step.state === 'denied'
							? localize('aiChat.stepDenied', "Denied")
							: step.durationMs !== undefined
								? this.formatDuration(step.durationMs)
								: localize('aiChat.stepDone', "Done");
			dom.append(row, dom.$('span.ai-chat-step-status', undefined, statusText));
			if (step.detail) {
				dom.append(item, dom.$('.ai-chat-step-detail', { dir: 'auto', title: step.detail }, step.detail));
			}
			const pending = view.pendingApprovals.get(step.id);
			if (step.state === 'waiting' && pending) {
				const approvalRow = dom.append(item, dom.$('.ai-chat-step-approval'));
				const allow = this.button(approvalRow, localize('aiChat.allowToolOnce', "Allow"), Codicon.check, () => pending(true, false), false, this.messageDisposables);
				allow.classList.add('ai-chat-primary');
				if (step.tool === 'list_files' || step.tool === 'search_text' || step.tool === 'read_file' || step.tool === 'diagnostics') {
					this.button(approvalRow, localize('aiChat.approveReadsChat', "Approve Reads"), Codicon.pass, () => pending(true, true), false, this.messageDisposables);
				}
				this.button(approvalRow, localize('aiChat.denyTool', "Don't Allow"), Codicon.close, () => pending(false, false), false, this.messageDisposables);
			}
		}
	}

	private stepIcon(tool: string, state: IAIChatTurnStep['state']): ThemeIcon {
		if (state === 'running') { return Codicon.loading; }
		if (state === 'error') { return Codicon.error; }
		if (state === 'denied') { return Codicon.circleSlash; }
		switch (tool) {
			case 'list_files': return Codicon.folderOpened;
			case 'search_text': return Codicon.search;
			case 'read_file': return Codicon.file;
			case 'diagnostics': return Codicon.warning;
			case 'write_file':
			case 'create_file': return Codicon.newFile;
			case 'propose_edit': return Codicon.diff;
			default: return Codicon.tools;
		}
	}

	private stepLabel(tool: string): string {
		switch (tool) {
			case 'list_files': return localize('aiChat.stepListFiles', "List files");
			case 'search_text': return localize('aiChat.stepSearchText', "Search text");
			case 'read_file': return localize('aiChat.stepReadFile', "Read file");
			case 'diagnostics': return localize('aiChat.stepDiagnostics', "Diagnostics");
			case 'write_file':
			case 'create_file': return localize('aiChat.stepWriteFile', "Write file");
			case 'propose_edit': return localize('aiChat.stepEditFile', "Edit file");
			default: return tool;
		}
	}

	private formatDuration(ms: number): string {
		if (ms < 1000) {
			return ms < 100 ? `${Math.max(1, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
		}
		const seconds = ms / 1000;
		if (seconds < 60) {
			return `${seconds.toFixed(1)}s`;
		}
		const mins = Math.floor(seconds / 60);
		const rem = Math.round(seconds % 60);
		return `${mins}m ${rem}s`;
	}

	private formatCount(value: number): string {
		if (value >= 1000) { return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`; }
		return String(Math.round(value));
	}

	private async renderCodeBlock(view: IResponseView, block: { language: string; code: string }, complete: boolean): Promise<HTMLElement> {
		const lifetime = view.codeActions.add(new DisposableStore());
		const root = dom.$('.ai-chat-code-block', { dir: 'ltr' });
		const toolbar = dom.append(root, dom.$('.ai-chat-code-toolbar'));
		dom.append(toolbar, dom.$('span.ai-chat-code-language', undefined, block.language || localize('aiChat.code', "Code")));
		const copy = this.button(toolbar, localize('aiChat.copyCode', "Copy Code"), Codicon.copy, () => {
			void this.clipboardService.writeText(block.code).then(() => { this.status.textContent = localize('aiChat.codeCopied', "Code copied"); }, error => this.showError(error));
		}, true, lifetime);
		const open = this.button(toolbar, localize('aiChat.openCode', "Open in Editor"), Codicon.goToFile, () => {
			void this.editorService.openEditor({ resource: undefined, contents: block.code, languageId: block.language || undefined, options: { pinned: true } });
		}, true, lifetime);
		const compare = this.button(toolbar, localize('aiChat.compareCode', "Compare with Active File or Selection"), Codicon.diff, () => {
			const editor = getCodeEditor(this.editorService.activeTextEditorControl);
			const model = editor?.getModel();
			if (!model || !editor) { this.showError(new Error(localize('aiChat.openFile', "Open a text file in the editor to attach it."))); return; }
			const selection = editor.getSelection();
			const original = model.getValue();
			const modified = selection && !selection.isEmpty() ? original.slice(0, model.getOffsetAt(selection.getStartPosition())) + block.code + original.slice(model.getOffsetAt(selection.getEndPosition())) : block.code;
			const proposal: IAIChatProposal = { resource: model.uri, original, modified, state: 'pending' };
			this.renderProposal(proposal);
			void this.chatService.tools.preview(proposal).catch(error => this.showError(error));
		}, true, lifetime);
		copy.disabled = open.disabled = compare.disabled = !complete;
		const pre = dom.append(root, dom.$('pre'));
		pre.appendChild(await this.codeRenderer.renderCodeBlock(block.language, block.code, {}));
		return root;
	}

	private renderProposal(proposal: IAIChatProposal, persist = true): void {
		const session = this.chatService.activeSession;
		const stored = persist
			? proposal.original.length <= 100_000 && proposal.modified.length <= 100_000 ? { ...proposal, resource: proposal.resource.toString() } : undefined
			: session.proposals?.find(item => item.resource === proposal.resource.toString() && item.original === proposal.original && item.modified === proposal.modified);
		if (persist && stored) {
			session.proposals = [...session.proposals || [], stored].slice(-3);
			this.chatService.saveSession();
		}
		const card = dom.append(this.messages, dom.$('.ai-chat-proposal'));
		const header = dom.append(card, dom.$('.ai-chat-proposal-header'));
		dom.append(header, dom.$('strong', { dir: 'ltr' }, basename(proposal.resource)));
		if (proposal.isNewFile) {
			dom.append(header, dom.$('span.ai-chat-proposal-badge', undefined, localize('aiChat.newFileBadge', "New file")));
		}
		const state = dom.append(card, dom.$('p', undefined, proposal.isNewFile
			? localize('aiChat.newFilePending', "Proposed new file · review before creating")
			: localize('aiChat.proposalPending', "Proposed change · review before applying")));
		const actions = dom.append(card, dom.$('.ai-chat-connection-actions'));
		const preview = this.button(actions, localize('aiChat.reviewDiff', "Review Diff"), Codicon.diff, () => { void this.chatService.tools.preview(proposal).catch(error => this.showError(error)); }, false, this.messageDisposables);
		const acceptProposal = async (acceptButton: HTMLButtonElement, rejectButton: HTMLButtonElement): Promise<void> => {
			acceptButton.disabled = true;
			rejectButton.disabled = true;
			try {
				await this.chatService.tools.accept(proposal);
				if (proposal.state !== 'accepted') { acceptButton.disabled = false; rejectButton.disabled = false; return; }
				state.textContent = localize('aiChat.applied', "Applied · use Undo in the editor to revert");
				preview.disabled = true;
				rejectButton.disabled = true;
				if (stored) { stored.state = 'accepted'; }
				const acceptedTurn: IAIChatTurn = { role: 'user', content: localize('aiChat.acceptedEditRecord', "IDE review result: The user authorized the proposed edit to {0}.", proposal.resource.toString()) };
				AIChatView.internalTurns.add(acceptedTurn);
				session.messages.push(acceptedTurn);
				this.chatService.saveSession();
			} catch (error) {
				acceptButton.disabled = false;
				rejectButton.disabled = false;
				this.showError(error);
			}
		};
		const accept = this.button(actions, localize('aiChat.accept', "Accept"), Codicon.check, () => { void acceptProposal(accept, reject); }, false, this.messageDisposables);
		accept.classList.add('ai-chat-primary');
		const reject = this.button(actions, localize('aiChat.reject', "Reject"), Codicon.close, () => {
			proposal.state = 'rejected';
			if (stored) { stored.state = 'rejected'; }
			this.chatService.saveSession();
			state.textContent = localize('aiChat.rejected', "Rejected · file unchanged");
			accept.disabled = true;
			reject.disabled = true;
		}, false, this.messageDisposables);
		if (proposal.state !== 'pending') {
			accept.disabled = true;
			reject.disabled = true;
			state.textContent = proposal.state === 'accepted' ? localize('aiChat.acceptedBefore', "Accepted in this conversation") : localize('aiChat.rejected', "Rejected · file unchanged");
		}
	}

	private showError(error: unknown): void {
		this.error.textContent = error instanceof Error ? error.message : localize('aiChat.unexpectedError', "Something went wrong. Check the model connection and try again.");
		this.error.hidden = false;
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.root.style.height = `${height}px`;
		this.root.style.width = `${width}px`;
		this.closeMenus();
		this.resizeInput();
	}

	override getOptimalWidth(): number {
		return 390;
	}

	override focus(): void {
		super.focus();
		this.input?.focus();
	}

	override dispose(): void {
		if (this.input) { this.saveDraft(); }
		this.activityTimer.clear();
		this.agentFinishTimeout.clear();
		this.request.value?.cancel();
		this.connectionTest.value?.cancel();
		this.applicationDiscovery.value?.cancel();
		super.dispose();
	}

	private celebrateTurnFinish(view: IResponseView): void {
		view.mascot?.setState('celebrate');
		this.welcomeMascot.setState('celebrate');
		const win = dom.getWindow(this.root);
		const timer = win.setTimeout(() => {
			view.mascot?.setState('idle');
			this.welcomeMascot.setState('idle');
		}, 1400);
		this.agentFinishTimeout.value = toDisposable(() => win.clearTimeout(timer));
	}

	private updateAgentUI(): void {
		if (!this.agentButton) { return; }
		const agent = this.chatService.activeAgent;
		this.buttonLabels.get(this.agentButton)!.textContent = agent.name;
		this.agentButton.setAttribute('aria-label', localize('aiChat.activeAgentButton', "Active agent: {0}. Switch or create agents.", agent.name));
		this.agentButtonMascot.update(agent);
		this.welcomeMascot.update(agent);
		this.welcomeAgentName.textContent = agent.name;
	}

	private renderAgentMenuOptions(): void {
		this.agentMenuDisposables.clear();
		dom.clearNode(this.agentMenu);
		const options: HTMLButtonElement[] = [];
		this.menuOptions.set(this.agentMenu, options);
		const active = this.chatService.activeAgent;

		for (const agent of this.chatService.agents) {
			const option = dom.append(this.agentMenu, dom.$('button.ai-chat-menu-option', {
				type: 'button',
				role: 'menuitemradio',
				'aria-checked': String(agent.id === active.id),
			})) as HTMLButtonElement;
			option.dataset.value = agent.id;
			option.classList.toggle('checked', agent.id === active.id);
			const iconHost = dom.append(option, dom.$('span.ai-chat-menu-icon.ai-chat-menu-mascot', { 'aria-hidden': 'true' }));
			const mini = this.agentMenuDisposables.add(createAIChatMascot({ agent, size: 18, state: 'idle', shadow: false }));
			iconHost.appendChild(mini.element);
			const copy = dom.append(option, dom.$('span.ai-chat-menu-copy'));
			dom.append(copy, dom.$('span.ai-chat-menu-label', { dir: 'auto' }, agent.name));
			const hint = agent.instructions.trim()
				? agent.instructions.trim().replace(/\s+/g, ' ').slice(0, 72)
				: agent.builtIn
					? localize('aiChat.defaultAgentHint', "Built-in base agent · {0}", getAIChatMascotShape(agent.shape).label)
					: localize('aiChat.customAgentHint', "Custom agent · {0}", getAIChatMascotShape(agent.shape).label);
			dom.append(copy, dom.$('span.ai-chat-menu-description', { dir: 'auto' }, hint));
			const check = dom.append(option, dom.$('span.ai-chat-menu-check', { 'aria-hidden': 'true' }));
			check.classList.add(...ThemeIcon.asClassNameArray(Codicon.check));
			options.push(option);
			this.agentMenuDisposables.add(dom.addDisposableListener(option, dom.EventType.CLICK, () => {
				this.agentButton.focus();
				this.closeMenus();
				this.chatService.selectAgent(agent.id);
			}));
		}

		dom.append(this.agentMenu, dom.$('.ai-chat-menu-separator'));
		this.addMenuOption(
			this.agentMenu,
			localize('aiChat.editCurrentAgent', "Edit \"{0}\"…", active.name),
			localize('aiChat.editCurrentAgentHint', "Customize mascot shape, color, glasses, or instructions"),
			Codicon.edit,
			undefined,
			() => this.openAgentStudio(active.id),
			this.agentMenuDisposables,
		);
		this.addMenuOption(
			this.agentMenu,
			localize('aiChat.createNewAgent', "New Agent…"),
			localize('aiChat.createNewAgentHint', "Create an agent with a custom mascot and prompt"),
			Codicon.add,
			undefined,
			() => this.openAgentStudio(undefined),
			this.agentMenuDisposables,
		);
	}

	private renderAgentPanel(parent: HTMLElement): void {
		this.agentPanel = dom.append(parent, dom.$('.ai-chat-context-panel.ai-chat-agent-panel', { 'aria-label': localize('aiChat.agentStudioLabel', "Agent Studio") }));
		this.agentPanel.hidden = true;
		const header = dom.append(this.agentPanel, dom.$('.ai-chat-context-panel-header'));
		this.agentPanelTitle = dom.append(header, dom.$('h3', undefined, localize('aiChat.agentStudioHeading', "Agent Studio")));
		this.button(header, localize('aiChat.closeAgentStudio', "Close"), Codicon.close, () => this.toggleAgentPanel(false), true);

		const body = dom.append(this.agentPanel, dom.$('.ai-chat-context-panel-body.ai-chat-agent-panel-body'));
		const hero = dom.append(body, dom.$('.ai-chat-agent-studio-hero'));
		const stage = dom.append(hero, dom.$('.ai-chat-agent-studio-stage'));
		this.agentPanelPreview = this._register(createAIChatMascot({
			agent: this.agentDraft,
			size: 64,
			state: 'idle',
			interactive: true,
			trackPointerRoot: this.agentPanel,
		}));
		stage.appendChild(this.agentPanelPreview.element);
		this.agentStateRow = dom.append(hero, dom.$('.ai-chat-agent-state-pills'));
		for (const [state, label] of [
			['idle', localize('aiChat.stateIdle', "Idle")],
			['thinking', localize('aiChat.stateThinking', "Thinking")],
			['working', localize('aiChat.stateWorking', "Working")],
			['celebrate', localize('aiChat.stateDone', "Done")],
		] as const) {
			const pill = dom.append(this.agentStateRow, dom.$('button.ai-chat-studio-pill', { type: 'button', 'data-state': state }, label)) as HTMLButtonElement;
			this.agentStateButtons.push(pill);
			this._register(dom.addDisposableListener(pill, dom.EventType.CLICK, () => {
				this.agentPanelState = state;
				this.agentPanelPreview.setState(state);
				this.syncAgentStudioControls();
			}));
		}

		this.agentNameInput = this.field(localize('aiChat.agentName', "Agent name"), 'text', localize('aiChat.agentNamePlaceholder', "e.g. Meri, Coder, Reviewer"), body);
		this.agentNameInput.dir = 'auto';
		this.agentNameInput.maxLength = 32;
		this._register(dom.addDisposableListener(this.agentNameInput, dom.EventType.INPUT, () => {
			this.agentDraft.name = this.agentNameInput.value;
		}));

		const shapeSection = dom.append(body, dom.$('.ai-chat-agent-section'));
		const shapeHead = dom.append(shapeSection, dom.$('.ai-chat-agent-section-head'));
		dom.append(shapeHead, dom.$('span.ai-chat-agent-section-label', undefined, localize('aiChat.agentShape', "Mascot shape")));
		this.agentShapeNameLabel = dom.append(shapeHead, dom.$('span.ai-chat-agent-section-meta'));
		this.agentShapeGrid = dom.append(shapeSection, dom.$('.ai-chat-agent-shape-grid'));

		const colorSection = dom.append(body, dom.$('.ai-chat-agent-section'));
		dom.append(colorSection, dom.$('span.ai-chat-agent-section-label', undefined, localize('aiChat.agentColor', "Color")));
		this.agentSwatchRow = dom.append(colorSection, dom.$('.ai-chat-agent-swatch-row'));
		for (const entry of AI_CHAT_MASCOT_PALETTE) {
			const swatch = dom.append(this.agentSwatchRow, dom.$('button.ai-chat-agent-swatch', {
				type: 'button',
				'aria-label': entry.label,
				'data-color': entry.id,
			})) as HTMLButtonElement;
			swatch.style.background = `linear-gradient(225deg, ${entry.rim} 0%, ${entry.hex} 62%)`;
			this.agentSwatchButtons.push(swatch);
			this._register(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), swatch, entry.label));
			this._register(dom.addDisposableListener(swatch, dom.EventType.CLICK, () => {
				this.agentDraft.color = entry.id;
				this.syncAgentStudioControls();
			}));
		}

		const styleRow = dom.append(body, dom.$('.ai-chat-agent-style-row'));
		const glassesGroup = dom.append(styleRow, dom.$('.ai-chat-agent-pill-group'));
		dom.append(glassesGroup, dom.$('span.ai-chat-agent-section-label', undefined, localize('aiChat.agentGlasses', "Glasses")));
		this.agentGlassesRow = dom.append(glassesGroup, dom.$('.ai-chat-agent-pills'));
		for (const [value, label] of [
			['none', localize('aiChat.glassesNone', "None")],
			['round', localize('aiChat.glassesRound', "Round")],
			['pantos', localize('aiChat.glassesPantos', "Soft Square")],
		] as const) {
			const pill = dom.append(this.agentGlassesRow, dom.$('button.ai-chat-studio-pill', { type: 'button', 'data-glasses': value }, label)) as HTMLButtonElement;
			this.agentGlassesButtons.push(pill);
			this._register(dom.addDisposableListener(pill, dom.EventType.CLICK, () => {
				this.agentDraft.glasses = value;
				this.syncAgentStudioControls();
			}));
		}

		const finishGroup = dom.append(styleRow, dom.$('.ai-chat-agent-pill-group'));
		dom.append(finishGroup, dom.$('span.ai-chat-agent-section-label', undefined, localize('aiChat.agentFinish', "Finish")));
		this.agentFinishRow = dom.append(finishGroup, dom.$('.ai-chat-agent-pills'));
		for (const [value, label] of [
			['matte', localize('aiChat.finishMatte', "Matte")],
			['glossy', localize('aiChat.finishGlossy', "Glossy")],
		] as const) {
			const pill = dom.append(this.agentFinishRow, dom.$('button.ai-chat-studio-pill', { type: 'button', 'data-finish': value }, label)) as HTMLButtonElement;
			this.agentFinishButtons.push(pill);
			this._register(dom.addDisposableListener(pill, dom.EventType.CLICK, () => {
				this.agentDraft.finish = value;
				this.syncAgentStudioControls();
			}));
		}

		const promptField = dom.append(body, dom.$('label.ai-chat-field.ai-chat-agent-prompt-field'));
		dom.append(promptField, dom.$('span', undefined, localize('aiChat.agentInstructions', "Custom instructions / system prompt (optional)")));
		this.agentInstructionsInput = dom.append(promptField, dom.$('textarea', {
			rows: '2',
			dir: 'auto',
			placeholder: localize('aiChat.agentInstructionsPlaceholder', "e.g. Focus on clean TypeScript architecture, edge cases, and tests."),
		})) as HTMLTextAreaElement;
		this._register(dom.addDisposableListener(this.agentInstructionsInput, dom.EventType.INPUT, () => {
			this.agentDraft.instructions = this.agentInstructionsInput.value;
		}));

		const actions = dom.append(body, dom.$('.ai-chat-connection-actions'));
		this.agentSaveButton = this.button(actions, localize('aiChat.saveAgent', "Save Agent"), undefined, () => this.saveAgentStudio());
		this.agentSaveButton.classList.add('ai-chat-primary');
		this.button(actions, localize('aiChat.cancel', "Cancel"), undefined, () => this.toggleAgentPanel(false));
		this.agentResetButton = this.button(actions, localize('aiChat.resetMeri', "Reset Defaults"), undefined, () => {
			this.agentDraft = { ...DEFAULT_AI_CHAT_AGENT, instructions: this.agentDraft.instructions };
			this.agentNameInput.value = this.agentDraft.name;
			this.syncAgentStudioControls();
		});
		this.agentDeleteButton = this.button(actions, localize('aiChat.deleteAgent', "Delete"), undefined, () => {
			if (this.editingAgentId && !this.chatService.resolveAgent(this.editingAgentId).builtIn) {
				this.chatService.deleteAgent(this.editingAgentId);
				this.toggleAgentPanel(false);
			}
		});
	}

	private openAgentStudio(agentId: string | undefined): void {
		if (this.request.value) { return; }
		this.editingAgentId = agentId;
		this.agentPanelState = 'idle';
		if (agentId) {
			const existing = this.chatService.resolveAgent(agentId);
			this.agentDraft = { ...existing };
			this.agentPanelTitle.textContent = localize('aiChat.editAgentHeading', "Edit Agent · {0}", existing.name);
			const saveLabel = localize('aiChat.saveAgent', "Save Agent");
			this.buttonLabels.get(this.agentSaveButton)!.textContent = saveLabel;
			this.agentSaveButton.setAttribute('aria-label', saveLabel);
		} else {
			this.agentDraft = {
				id: '',
				name: localize('aiChat.newAgentDefaultName', "Agent {0}", this.chatService.agents.length),
				shape: 'circle',
				color: 'cyan',
				glasses: 'none',
				finish: 'glossy',
				instructions: '',
			};
			this.agentPanelTitle.textContent = localize('aiChat.newAgentHeading', "Create New Agent");
			const createLabel = localize('aiChat.createAgentBtn', "Create Agent");
			this.buttonLabels.get(this.agentSaveButton)!.textContent = createLabel;
			this.agentSaveButton.setAttribute('aria-label', createLabel);
		}
		this.agentNameInput.value = this.agentDraft.name;
		this.agentInstructionsInput.value = this.agentDraft.instructions;
		this.toggleAgentPanel(true);
		this.syncAgentStudioControls();
		this.agentNameInput.focus();
		this.agentNameInput.select();
	}

	private toggleAgentPanel(show: boolean): void {
		this.agentPanel.hidden = !show;
		if (show) {
			this.toggleContextPanel(false);
			if (!this.request.value) { this.connectionPanel.hidden = true; }
			this.closeMenus();
		}
	}

	private syncAgentStudioControls(): void {
		this.agentPanelPreview.update(this.agentDraft, this.agentPanelState);
		this.agentShapeNameLabel.textContent = getAIChatMascotShape(this.agentDraft.shape).label;

		this.agentPanelDisposables.clear();
		dom.clearNode(this.agentShapeGrid);
		for (const shape of AI_CHAT_MASCOT_SHAPES) {
			const tile = dom.append(this.agentShapeGrid, dom.$('button.ai-chat-agent-shape-tile', {
				type: 'button',
				'aria-label': shape.label,
				'aria-pressed': String(this.agentDraft.shape === shape.id),
			})) as HTMLButtonElement;
			tile.classList.toggle('active', this.agentDraft.shape === shape.id);
			const thumb = this.agentPanelDisposables.add(createAIChatMascot({
				agent: { ...this.agentDraft, shape: shape.id },
				size: 28,
				state: 'idle',
				shadow: false,
			}));
			tile.appendChild(thumb.element);
			this.agentPanelDisposables.add(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), tile, shape.label));
			this.agentPanelDisposables.add(dom.addDisposableListener(tile, dom.EventType.CLICK, () => {
				this.agentDraft.shape = shape.id;
				this.syncAgentStudioControls();
			}));
		}

		for (const el of this.agentSwatchButtons) {
			const selected = el.dataset.color === this.agentDraft.color;
			el.classList.toggle('active', selected);
			el.setAttribute('aria-pressed', String(selected));
		}
		for (const el of this.agentGlassesButtons) {
			const selected = el.dataset.glasses === this.agentDraft.glasses;
			el.classList.toggle('active', selected);
			el.setAttribute('aria-pressed', String(selected));
		}
		for (const el of this.agentFinishButtons) {
			const selected = el.dataset.finish === this.agentDraft.finish;
			el.classList.toggle('active', selected);
			el.setAttribute('aria-pressed', String(selected));
		}
		for (const el of this.agentStateButtons) {
			const selected = el.dataset.state === this.agentPanelState;
			el.classList.toggle('active', selected);
			el.setAttribute('aria-pressed', String(selected));
		}

		const editing = this.editingAgentId ? this.chatService.resolveAgent(this.editingAgentId) : undefined;
		this.agentResetButton.hidden = !editing?.builtIn;
		this.agentDeleteButton.hidden = !editing || !!editing.builtIn;
	}

	private saveAgentStudio(): void {
		const payload = {
			name: this.agentNameInput.value.trim() || (this.editingAgentId ? this.chatService.resolveAgent(this.editingAgentId).name : localize('aiChat.defaultCustomName', "Custom Agent")),
			shape: this.agentDraft.shape,
			color: this.agentDraft.color,
			glasses: this.agentDraft.glasses,
			finish: this.agentDraft.finish,
			instructions: this.agentInstructionsInput.value,
		};
		try {
			if (this.editingAgentId) {
				this.chatService.updateAgent(this.editingAgentId, payload);
				this.chatService.selectAgent(this.editingAgentId);
				this.status.textContent = localize('aiChat.agentUpdated', "Updated agent \"{0}\"", payload.name);
			} else {
				const created = this.chatService.createAgent(payload);
				this.status.textContent = localize('aiChat.agentCreated', "Created agent \"{0}\"", created.name);
			}
			void this.chatService.flushSession();
			this.toggleAgentPanel(false);
		} catch (error) {
			this.showError(error);
		}
	}
}
