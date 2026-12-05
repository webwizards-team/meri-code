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
import { AIChatApiFormat, AIChatAuthentication, IAIChatImagePart, IAIChatMessage, IAIChatUsage } from '../common/aiChatProtocol.js';
import { AI_CHAT_MASCOT_PALETTE, AI_CHAT_MASCOT_SHAPES, AIChatMascotState, DEFAULT_AI_CHAT_AGENT, getAIChatMascotColor, getAIChatMascotShape, getBuiltInAIChatAgent, IAIChatAgentModelRef, IAIChatAgentProfile, isBuiltInAIChatAgent } from '../common/aiChatAgents.js';
import { AIChatApprovalMode, AIChatEffort, AIChatMode, getAIChatCodeBlocks, IAIChatAttachment, IAIChatQuestionAnswer, IAIChatQuestionPrompt, IAIChatTaskItem, IAIChatTeamTaskRecord, IAIChatTurn, IAIChatTurnStep, stripAIChatToolBlocks } from '../common/aiChatSession.js';
import { AIChatEditorPresence, IAIChatProposalReviewActions } from './aiChatEditorPresence.js';
import { createAIChatMascot, IAIChatMascotWidget } from './aiChatMascot.js';
import { connectionsMatch, IAIChatConnection, IAIChatService, IAIChatStepEvent, IAIChatTeamTaskEvent } from './aiChatService.js';
import { IAIChatProposal } from './aiChatTools.js';

interface IResponseView {
	content: string;
	thinking: string;
	plan: string;
	thinkingMs: number;
	durationMs: number;
	steps: IAIChatTurnStep[];
	checklist: IAIChatTaskItem[];
	teamTasks: IAIChatTeamTaskRecord[];
	questions: IAIChatQuestionPrompt[];
	usage?: IAIChatUsage;
	running?: boolean;
	teamEnabled?: boolean;
	thinkingActive?: boolean;
	planDone?: boolean;
	phase?: 'planning' | 'executing';
	needThinkingSeparator?: boolean;
	startedAt?: number;
	expanded: boolean;
	hasManualToggle?: boolean;
	readonly mode?: AIChatMode;
	readonly effort?: AIChatEffort;
	readonly agentId?: string;
	readonly plannerModel?: string;
	readonly workerModel?: string;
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
	readonly planBlock: HTMLElement;
	readonly planLabel: HTMLElement;
	readonly planBody: HTMLElement;
	readonly stepsList: HTMLElement;
	readonly teamCard: HTMLElement;
	readonly teamList: HTMLElement;
	readonly teamDisposables: DisposableStore;
	readonly checklistCard: HTMLElement;
	readonly checklistList: HTMLElement;
	readonly questionsHost: HTMLElement;
	readonly questionDisposables: DisposableStore;
	readonly workingLine: HTMLElement;
	readonly pendingApprovals: Map<string, (allow: boolean, allowReads?: boolean) => void>;
	readonly pendingQuestions: Map<string, (status: IAIChatQuestionPrompt['status'], answers?: readonly IAIChatQuestionAnswer[]) => void>;
	readonly body: HTMLElement;
	readonly rendered: MutableDisposable<IRenderedMarkdown>;
	readonly copyButton: HTMLButtonElement;
	readonly codeActions: DisposableStore;
	readonly model?: string;
	savedTurn?: IAIChatTurn;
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
	private readonly editorPresence: AIChatEditorPresence;
	private response: IResponseView | undefined;
	private root!: HTMLElement;
	private welcomeBackdrop!: HTMLElement;
	private welcome!: HTMLElement;
	private welcomeAura!: HTMLElement;
	private welcomeMascotButton!: HTMLButtonElement;
	private welcomeMascot!: IAIChatMascotWidget;
	private welcomeModeGlyph!: HTMLElement;
	private renderedWelcomeGlyphMode: AIChatMode | undefined;
	private welcomeTitleMain!: HTMLElement;
	private welcomeTitleAccent!: HTMLElement;
	private welcomeDescription!: HTMLElement;
	private welcomeSuggestionsHost!: HTMLElement;
	private welcomeSuggestionsMode?: AIChatMode;
	private readonly welcomeSuggestionsDisposables = this._register(new DisposableStore());
	private headingModeDot!: HTMLElement;
	private transcript!: HTMLElement;
	private messages!: HTMLElement;
	private modalBackdrop!: HTMLElement;
	private connectionPanel!: HTMLElement;
	private connectionBody!: HTMLElement;
	private connectionFeedback!: HTMLElement;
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
	private agentTeamSection!: HTMLElement;
	private agentTeamToggle!: HTMLButtonElement;
	private agentTeamTogglePill!: HTMLElement;
	private agentModelSelect!: HTMLSelectElement;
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
	private agentAnchor!: HTMLElement;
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
	private modelRoleTab: 'planner' | 'worker' = 'planner';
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
	private savedConnectionsGroup!: HTMLElement;
	private savedConnectionsList!: HTMLElement;
	private readonly savedConnectionsDisposables = this._register(new DisposableStore());
	private imageFileInput!: HTMLInputElement;
	private editingConnection: IAIChatConnection | undefined;
	private savingConnection = false;
	private activeSaveConnection: Promise<void> | undefined;
	private input!: HTMLTextAreaElement;
	private batchReviewBar!: HTMLElement;
	private batchReviewLabel!: HTMLElement;
	private batchAccepting = false;
	private readonly pendingProposals = new Map<IAIChatProposal, { onAccept: () => Promise<void>; onReject: () => void }>();
	private slashMenu!: HTMLElement;
	private readonly slashMenuDisposables = this._register(new DisposableStore());
	private slashMatches: Array<{ command: string; label: string; description: string; icon: ThemeIcon; run: () => void }> = [];
	private slashButtons: HTMLButtonElement[] = [];
	private slashIndex = 0;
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
		this.editorPresence = this._register(instantiationService.createInstance(AIChatEditorPresence));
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
		this._register(chatService.onDidRequestAttachment(() => {
			if (!this.root) { return; }
			const pending = this.chatService.consumePendingExternalAttachments();
			if (!pending.length) { return; }
			for (const item of pending) {
				this.addAttachment(item);
			}
			this.updateControls();
			this.input?.focus();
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
		this.headingModeDot = dom.append(heading, dom.$('span.ai-chat-heading-dot', { 'aria-hidden': 'true' }));
		this.sessionTitle = this.button(heading, this.chatService.activeSession.title, Codicon.edit, () => { void this.renameSession(); });
		this.sessionTitle.classList.add('ai-chat-session-title');
		this.sessionTitle.dir = 'auto';
		this.tokenPill = this.createTokenPill(heading);
		dom.append(heading, dom.$('span.ai-chat-heading-divider', { 'aria-hidden': 'true' }));
		this.button(heading, localize('aiChat.history', "Search Conversations"), Codicon.history, () => { void this.showHistory(); }, true);
		this.button(heading, localize('aiChat.new', "New Chat"), Codicon.add, () => this.newChat(), true);
		this.settingsButton = this.button(heading, localize('aiChat.settings', "Model Settings"), Codicon.settingsGear, () => this.toggleConnection(), true);
		this.modalBackdrop = dom.append(container, dom.$('.ai-chat-modal-backdrop', { role: 'presentation' }));
		this.modalBackdrop.hidden = true;
		this._register(dom.addDisposableListener(this.modalBackdrop, dom.EventType.CLICK, event => {
			if (event.target === this.modalBackdrop) {
				this.closeModals();
			}
		}));
		this.renderConnection(this.modalBackdrop);
		this.renderContextPanelContainer(this.modalBackdrop);
		this.renderAgentPanel(this.modalBackdrop);

		const transcriptWrap = dom.append(container, dom.$('.ai-chat-transcript-wrap'));
		this.welcomeBackdrop = dom.append(transcriptWrap, dom.$('.ai-chat-welcome-backdrop', { 'aria-hidden': 'true' }));
		this.transcript = dom.append(transcriptWrap, dom.$('.ai-chat-transcript', { role: 'log', 'aria-label': localize('aiChat.conversation', "AI conversation"), 'aria-live': 'off', tabindex: '0' }));
		this._register(dom.addDisposableListener(this.transcript, dom.EventType.SCROLL, () => {
			this.following = this.transcript.scrollHeight - this.transcript.scrollTop - this.transcript.clientHeight < 48;
			this.jumpButton.hidden = this.following;
		}));
		this.welcome = dom.append(this.transcript, dom.$('.ai-chat-welcome'));
		const hero = dom.append(this.welcome, dom.$('.ai-chat-welcome-hero'));
		this.welcomeAura = dom.append(hero, dom.$('.ai-chat-welcome-aura', { 'aria-hidden': 'true' }));
		this.welcomeMascotButton = dom.append(hero, dom.$('button.ai-chat-button.ai-chat-mark.ai-chat-welcome-mascot-btn', {
			type: 'button',
			'aria-label': localize('aiChat.customizeActiveAgent', "Customize agent mascot and instructions"),
		})) as HTMLButtonElement;
		this.welcomeMascot = this._register(createAIChatMascot({
			agent: this.chatService.activeAgent,
			size: 92,
			state: 'idle',
			interactive: true,
			trackPointerRoot: this.welcome,
		}));
		this.welcomeMascotButton.appendChild(this.welcomeMascot.element);
		this._register(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), this.welcomeMascotButton, () => localize('aiChat.customizeNamedAgent', "Customize {0}", this.chatService.activeAgent.name)));
		this._register(dom.addDisposableListener(this.welcomeMascotButton, dom.EventType.CLICK, () => {
			this.openAgentStudio(this.chatService.activeAgent.id);
		}));
		this.welcomeModeGlyph = dom.append(hero, dom.$('.ai-chat-welcome-mode-glyph', { 'aria-hidden': 'true' }));
		const welcomeHeading = dom.append(this.welcome, dom.$('h2.ai-chat-welcome-title'));
		this.welcomeTitleMain = dom.append(welcomeHeading, dom.$('span.ai-chat-welcome-title-main'));
		this.welcomeTitleAccent = dom.append(welcomeHeading, dom.$('span.ai-chat-welcome-title-accent'));
		this.welcomeDescription = dom.append(this.welcome, dom.$('p.ai-chat-welcome-description'));
		this.welcomeSuggestionsHost = dom.append(this.welcome, dom.$('.ai-chat-suggestions'));
		this.renderWelcomeSuggestions(this.chatService.activeSession.mode);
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
		this.batchReviewBar = dom.append(composerArea, dom.$('.ai-chat-batch-bar'));
		this.batchReviewBar.hidden = true;
		this.batchReviewLabel = dom.append(this.batchReviewBar, dom.$('span.ai-chat-batch-label'));
		const batchActions = dom.append(this.batchReviewBar, dom.$('.ai-chat-batch-actions'));
		const acceptAllButton = this.button(batchActions, localize('aiChat.acceptAll', "Accept All"), Codicon.check, () => { void this.acceptAllProposals(); });
		acceptAllButton.classList.add('ai-chat-primary');
		const rejectAllButton = this.button(batchActions, localize('aiChat.rejectAll', "Reject All"), Codicon.close, () => { this.rejectAllProposals(); });
		rejectAllButton.classList.add('ai-chat-secondary');
		const composerStack = dom.append(composerArea, dom.$('.ai-chat-composer-stack'));
		this.slashMenu = dom.append(composerStack, dom.$('.ai-chat-popover.ai-chat-slash-menu', {
			role: 'listbox',
			'aria-label': localize('aiChat.slashCommandsMenu', "Slash commands"),
		}));
		this.slashMenu.hidden = true;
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
		this.imageFileInput = dom.append(composer, dom.$('input.ai-chat-image-file-input', {
			type: 'file',
			accept: 'image/png,image/jpeg,image/webp,image/gif',
			multiple: 'true',
			hidden: 'true',
			'aria-label': localize('aiChat.imageFileInput', "Choose image or screenshot files"),
		})) as HTMLInputElement;
		this._register(dom.addDisposableListener(this.imageFileInput, dom.EventType.CHANGE, () => {
			const files = this.imageFileInput.files ? Array.from(this.imageFileInput.files) : [];
			this.imageFileInput.value = '';
			if (files.length) {
				void this.attachImageFiles(files);
			}
		}));
		this.attachmentList = dom.append(composer, dom.$('.ai-chat-attachments', { 'aria-label': localize('aiChat.context', "Attached context") }));
		this.input = dom.append(composer, dom.$('textarea.ai-chat-input')) as HTMLTextAreaElement;
		this.input.rows = 1;
		this.input.dir = 'auto';
		this.input.placeholder = localize('aiChat.placeholder', "Ask about your code… @ to attach, / for commands");
		this.input.setAttribute('aria-label', localize('aiChat.inputLabel', "Message AI Chat"));
		this._register(dom.addDisposableListener(this.input, dom.EventType.PASTE, (event: ClipboardEvent) => {
			const imageFiles = extractImageFilesFromDataTransfer(event.clipboardData);
			if (!imageFiles.length) { return; }
			const hasText = Boolean(event.clipboardData?.getData('text/plain'));
			if (!hasText) {
				event.preventDefault();
			}
			void this.attachImageFiles(imageFiles);
		}));
		this._register(dom.addDisposableListener(composer, dom.EventType.DRAG_OVER, (event: DragEvent) => {
			if (!hasDraggedImageFiles(event.dataTransfer)) { return; }
			event.preventDefault();
			composer.classList.add('is-drag-over');
		}));
		this._register(dom.addDisposableListener(composer, dom.EventType.DRAG_LEAVE, (event: DragEvent) => {
			if (event.relatedTarget instanceof Node && composer.contains(event.relatedTarget)) { return; }
			composer.classList.remove('is-drag-over');
		}));
		this._register(dom.addDisposableListener(composer, dom.EventType.DROP, (event: DragEvent) => {
			composer.classList.remove('is-drag-over');
			const imageFiles = extractImageFilesFromDataTransfer(event.dataTransfer);
			if (!imageFiles.length) { return; }
			event.preventDefault();
			void this.attachImageFiles(imageFiles);
		}));
		this._register(dom.addDisposableListener(this.input, dom.EventType.INPUT, (event: InputEvent) => {
			if (this.input.value.length > 100_000) { this.input.value = this.input.value.slice(0, 100_000); }
			this.recallIndex = -1;
			this.chatService.updateDraft(this.input.value);
			if (!this.request.value) { this.status.textContent = localize('aiChat.savingDraft', "Saving draft…"); }
			this.updateControls();
			this.resizeInput();
			this.draftScheduler.schedule();
			this.updateSlashMenu();
			if (event.data === '@' && !event.isComposing) { void this.pickAttachment(true); }
		}));
		this._register(dom.addDisposableListener(this.input, dom.EventType.KEY_DOWN, (event: KeyboardEvent) => {
			if (!this.slashMenu.hidden) {
				if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
					event.preventDefault();
					if (this.slashButtons.length) {
						const delta = event.key === 'ArrowDown' ? 1 : -1;
						this.setActiveSlashIndex((this.slashIndex + delta + this.slashButtons.length) % this.slashButtons.length);
					}
					return;
				}
				if (((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') && !event.isComposing && this.slashMatches[this.slashIndex]) {
					event.preventDefault();
					this.executeSlashCommand(this.slashIndex);
					return;
				}
				if (event.key === 'Escape') {
					event.preventDefault();
					this.closeSlashMenu();
					return;
				}
			}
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
		this.addMenuOption(this.addMenu, localize('aiChat.attachImage', "Image / Screenshot…"), localize('aiChat.attachImageHint', "Attach PNG, JPEG, WebP, or GIF image (or paste into composer)"), Codicon.fileMedia, undefined, () => { this.pickImageFiles(); });
		this.addMenuOption(this.addMenu, localize('aiChat.attachCurrent', "Current File or Selection"), localize('aiChat.attachCurrentHint', "Add the open editor to this message"), Codicon.file, undefined, () => this.attachCurrentFile());
		this.addMenuOption(this.addMenu, localize('aiChat.searchFiles', "Search Workspace Files…"), localize('aiChat.searchFilesHint', "Find a file to add as context"), Codicon.search, undefined, () => { void this.pickAttachment(false); });
		this.addMenuOption(this.addMenu, localize('aiChat.openBrowserMenu', "Open Live Browser…"), localize('aiChat.openBrowserMenuHint', "Preview a page or localhost app and comment on elements"), Codicon.globe, undefined, () => {
			void this.commandService.executeCommand('workbench.action.aiChat.openBrowser', { sideBySide: true });
		});
		this.addMenuOption(this.addMenu, localize('aiChat.startPlanning', "Plan mode"), localize('aiChat.planHint', "Create a plan with steps, risks, and validation"), Codicon.lightbulb, undefined, () => this.setMode('plan'));
		this.addMenuOption(this.addMenu, localize('aiChat.switchToAgent', "Agent mode"), localize('aiChat.agentHint', "Read workspace files and propose changes for review"), Codicon.robot, undefined, () => this.setMode('agent'));
		this.addMenuOption(this.addMenu, localize('aiChat.workInProject', "Work in a Project…"), localize('aiChat.workInProjectHint', "Open a folder for your conversation"), Codicon.folder, undefined, () => {
			void this.fileDialogService.pickFolderAndOpen({ forceNewWindow: false }).catch(error => this.showError(error));
		});
		this.addMenuOption(this.addMenu, localize('aiChat.extensions', "Extensions…"), localize('aiChat.extensionsHint', "Browse tools and integrations for your workspace"), Codicon.extensions, undefined, () => this.runCommand('workbench.view.extensions'));
		this.agentAnchor = dom.append(tools, dom.$('.ai-chat-menu-anchor.ai-chat-agent-anchor'));
		this.agentButton = this.button(this.agentAnchor, this.chatService.activeAgent.name, Codicon.chevronDown, () => {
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
		for (const pending of this.chatService.consumePendingExternalAttachments()) {
			this.addAttachment(pending);
		}
	}

	private renderConnection(parent: HTMLElement): void {
		this.connectionPanel = dom.append(parent, dom.$('.ai-chat-context-panel.ai-chat-connection.ai-chat-modal', {
			role: 'dialog',
			'aria-modal': 'true',
			tabindex: '-1',
			'aria-label': localize('aiChat.connectionSettings', "Model connection settings"),
		}));
		this.connectionPanel.hidden = true;
		this._register(dom.addDisposableListener(this.connectionPanel, dom.EventType.KEY_DOWN, event => {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.toggleConnection(false);
				this.providerButton.focus();
			}
		}));
		const header = dom.append(this.connectionPanel, dom.$('.ai-chat-context-panel-header'));
		dom.append(header, dom.$('h3', undefined, localize('aiChat.modelConnections', "Model connections")));
		this.button(header, localize('aiChat.closeConnection', "Close"), Codicon.close, () => this.toggleConnection(false), true);

		this.connectionBody = dom.append(this.connectionPanel, dom.$('.ai-chat-context-panel-body.ai-chat-connection-body'));

		const quickGroup = dom.append(this.connectionBody, dom.$('.ai-chat-studio-group'));
		dom.append(quickGroup, dom.$('span.ai-chat-studio-group-title', undefined, localize('aiChat.quickConnect', "Quick Connect")));
		dom.append(quickGroup, dom.$('p.ai-chat-connection-help', undefined, localize('aiChat.connectedAppsHelp', "Connect an app to use the models already set up on this computer.")));
		const apps = dom.append(quickGroup, dom.$('.ai-chat-connection-actions'));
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
			this.setConnectionFeedback('');
			this.modelInput.focus();
		});
		this.applicationSummary = dom.append(quickGroup, dom.$('p.ai-chat-app-summary'));
		this.applicationSummary.hidden = true;

		this.savedConnectionsGroup = dom.append(this.connectionBody, dom.$('.ai-chat-studio-group.ai-chat-saved-models-group'));
		dom.append(this.savedConnectionsGroup, dom.$('span.ai-chat-studio-group-title', undefined, localize('aiChat.savedModelsSection', "Saved Models")));
		dom.append(this.savedConnectionsGroup, dom.$('p.ai-chat-connection-help', undefined, localize('aiChat.savedModelsHelp', "Switch between saved endpoints, load one into the form to edit, or remove individual entries.")));
		this.savedConnectionsList = dom.append(this.savedConnectionsGroup, dom.$('.ai-chat-saved-models'));
		this.savedConnectionsGroup.hidden = true;

		this.providerFields = dom.append(this.connectionBody, dom.$('.ai-chat-studio-group.ai-chat-provider-fields'));
		dom.append(this.providerFields, dom.$('span.ai-chat-studio-group-title', undefined, localize('aiChat.providerSection', "Provider & Model")));
		dom.append(this.providerFields, dom.$('p.ai-chat-connection-help', undefined, localize('aiChat.providerHelp', "Connect a hosted provider, a compatible gateway, or a local model server.")));
		const presetRow = dom.append(this.providerFields, dom.$('.ai-chat-connection-actions'));
		this.button(presetRow, localize('aiChat.providerPreset', "Choose Provider…"), Codicon.server, () => { void this.pickProviderPreset(); });
		const primaryGrid = dom.append(this.providerFields, dom.$('.ai-chat-connection-grid'));
		this.apiFormatInput = this.selectField(primaryGrid, localize('aiChat.apiFormat', "API format"), [
			['auto', localize('aiChat.automaticFormat', "Automatic (detect from URL)")], ['openai', 'OpenAI Chat Completions'], ['responses', 'OpenAI Responses'],
			['anthropic', 'Anthropic Messages'], ['gemini', 'Google Gemini'], ['ollama', 'Ollama'], ['azure', 'Azure OpenAI'],
		]);
		this.endpointInput = this.field(localize('aiChat.baseUrl', "API base URL"), 'url', 'https://api.openai.com/v1', primaryGrid);
		this.modelInput = this.field(localize('aiChat.modelName', "Model name"), 'text', localize('aiChat.modelExample', "Your provider's model ID"), primaryGrid);
		this.keyInput = this.field(localize('aiChat.apiKey', "API key (optional for local models)"), 'password', localize('aiChat.keyPlaceholder', "Leave blank to keep a saved key"), primaryGrid);
		this.keyInput.autocomplete = 'off';
		const advanced = dom.append(this.providerFields, dom.$('details.ai-chat-connection-advanced'));
		dom.append(advanced, dom.$('summary', undefined, localize('aiChat.advancedConnection', "Advanced connection settings")));
		const advancedGrid = dom.append(advanced, dom.$('.ai-chat-connection-grid'));
		this.authenticationInput = this.selectField(advancedGrid, localize('aiChat.authenticationMethod', "Authentication"), [
			['auto', localize('aiChat.defaultAuthentication', "Provider default")], ['bearer', 'Bearer token'], ['api-key', 'api-key'], ['x-api-key', 'x-api-key'], ['x-goog-api-key', 'x-goog-api-key'], ['none', localize('aiChat.noAuthentication', "None")],
		]);
		this.streamInput = this.selectField(advancedGrid, localize('aiChat.responseMode', "Response mode"), [['true', localize('aiChat.streaming', "Streaming")], ['false', localize('aiChat.nonStreaming', "Non-streaming (JSON)")]]);
		this.transportInput = this.selectField(advancedGrid, localize('aiChat.transport', "Connection method"), [
			['auto', localize('aiChat.automaticTransport', "Automatic")], ['direct', localize('aiChat.directTransport', "Direct")], ['proxy', localize('aiChat.proxyTransport', "Trusted proxy")],
		]);
		this.proxyInput = this.field(localize('aiChat.proxyUrl', "Trusted proxy URL"), 'url', localize('aiChat.proxyExample', "Your model proxy endpoint"), advancedGrid);
		this.apiVersionInput = this.field(localize('aiChat.apiVersion', "API version (Azure or Anthropic)"), 'text', localize('aiChat.versionExample', "Required for Azure; optional for Anthropic"), advancedGrid);
		this.maxTokensInput = this.field(localize('aiChat.maxTokens', "Maximum output tokens (optional)"), 'number', localize('aiChat.maxTokensDefault', "Provider default; 4096 for Anthropic"), advancedGrid);
		this.maxTokensInput.min = '1';
		this.maxTokensInput.step = '1';
		this.reasoningLevelsInput = this.field(localize('aiChat.reasoningLevels', "Supported reasoning levels (optional)"), 'text', 'low, medium, high', advancedGrid);
		dom.append(advanced, dom.$('p.ai-chat-secret-note', undefined, localize('aiChat.proxyTrust', "A proxy receives your messages and API key. Only use a server you trust. Automatic uses the configured proxy, native networking on desktop, or browser requests on the web.")));
		dom.append(advanced, dom.$('p.ai-chat-secret-note', undefined, localize('aiChat.reasoningLevelsHelp', "Enter only levels supported by this model's API. OpenCode connections get their levels automatically.")));

		const securityGroup = dom.append(this.connectionBody, dom.$('.ai-chat-studio-group.ai-chat-connection-security-group'));
		dom.append(securityGroup, dom.$('span.ai-chat-studio-group-title', undefined, localize('aiChat.connectionSecuritySection', "Apply & Security")));
		const keyRow = dom.append(securityGroup, dom.$('.ai-chat-connection-security-row'));
		dom.append(keyRow, dom.$('p.ai-chat-secret-note', undefined, isWeb
			? localize('aiChat.webSecrets', "Keys stay in this browser session. Use a trusted proxy if the provider does not allow browser requests.")
			: localize('aiChat.desktopSecrets', "API keys are kept in secret storage, separate from your settings.")));
		const forgetButton = this.button(keyRow, localize('aiChat.forgetKey', "Forget Saved API Key"), undefined, () => {
			void this.chatService.forgetApiKey().then(() => {
				this.keyInput.value = '';
				const msg = localize('aiChat.keyRemoved', "Saved API key removed");
				this.status.textContent = msg;
				this.setConnectionFeedback(msg);
			}, error => this.showError(error));
		});
		forgetButton.classList.add('ai-chat-secondary');

		const modalFooter = dom.append(this.connectionPanel, dom.$('.ai-chat-modal-footer'));
		this.connectionFeedback = dom.append(modalFooter, dom.$('span.ai-chat-modal-feedback', { 'aria-hidden': 'true' }));
		this.connectionFeedback.hidden = true;
		const actions = dom.append(modalFooter, dom.$('.ai-chat-connection-actions.ai-chat-studio-actions'));
		this.disconnectButton = this.button(actions, localize('aiChat.disconnect', "Disconnect"), undefined, () => {
			void this.chatService.disconnect().then(() => {
				this.keyInput.value = '';
				this.toggleConnection(false);
				this.newChat();
			}, error => this.showError(error));
		});
		this.disconnectButton.classList.add('ai-chat-secondary', 'ai-chat-danger');
		const cancelButton = this.button(actions, localize('aiChat.cancel', "Cancel"), undefined, () => this.toggleConnection(false));
		cancelButton.classList.add('ai-chat-secondary');
		this.testButton = this.button(actions, localize('aiChat.test', "Test Connection"), undefined, () => { void this.testConnection(); });
		this.testButton.classList.add('ai-chat-secondary');
		this.saveButton = this.button(actions, localize('aiChat.save', "Save Connection"), undefined, () => { void this.saveConnection(); });
		this.saveButton.classList.add('ai-chat-primary');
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
		if (this.request.value && show) {
			return;
		}
		this.connectionPanel.hidden = !show;
		if (show) {
			this.toggleContextPanel(false);
			this.toggleAgentPanel(false);
			this.closeMenus();
			this.setConnectionFeedback('');
		} else {
			this.connectionTest.value?.cancel();
		}
		if (show) {
			this.renderSavedConnections();
			this.populateConnectionForm(this.chatService.connection);
			this.connectionBody.scrollTop = 0;
			this.syncModalBackdrop();
			if (this.chatService.connection.application === 'opencode') {
				this.connectionPanel.focus();
			} else {
				this.endpointInput.focus();
			}
			return;
		}
		this.syncModalBackdrop();
	}

	private populateConnectionForm(connection: IAIChatConnection): void {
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
	}

	private renderSavedConnections(): void {
		this.savedConnectionsDisposables.clear();
		dom.clearNode(this.savedConnectionsList);
		const saved = this.chatService.savedConnections;
		this.savedConnectionsGroup.hidden = !saved.length;
		if (!saved.length) {
			return;
		}
		const active = this.chatService.connection;
		const isDual = this.chatService.dualModelEnabled;
		const planner = this.chatService.plannerConnection;
		const worker = this.chatService.workerConnection;
		for (const conn of saved) {
			const isActivePrimary = connectionsMatch(conn, active);
			const isPlanner = isDual && connectionsMatch(conn, planner);
			const isWorker = isDual && connectionsMatch(conn, worker);
			const row = dom.append(this.savedConnectionsList, dom.$('.ai-chat-saved-model-row'));
			row.classList.toggle('is-active', isActivePrimary || isPlanner || isWorker);
			const info = dom.append(row, dom.$('.ai-chat-saved-model-info'));
			const titleRow = dom.append(info, dom.$('.ai-chat-saved-model-title-row'));
			const title = this.connectionDisplayName(conn);
			dom.append(titleRow, dom.$('span.ai-chat-saved-model-name', { dir: 'auto', title }, title));
			if (isActivePrimary) {
				dom.append(titleRow, dom.$('span.ai-chat-saved-model-badge.is-primary', undefined, localize('aiChat.savedBadgeActive', "Active")));
			}
			if (isPlanner) {
				dom.append(titleRow, dom.$('span.ai-chat-saved-model-badge', undefined, localize('aiChat.plannerBadge', "Planner")));
			}
			if (isWorker) {
				dom.append(titleRow, dom.$('span.ai-chat-saved-model-badge', undefined, localize('aiChat.workerBadge', "Worker")));
			}
			const metaText = conn.application === 'opencode'
				? `${conn.providerID || 'OpenCode'} · OpenCode`
				: `${conn.endpoint} · ${conn.apiFormat || 'auto'}`;
			dom.append(info, dom.$('span.ai-chat-saved-model-meta', { dir: 'ltr', title: metaText }, metaText));
			const actions = dom.append(row, dom.$('.ai-chat-saved-model-actions'));
			if (!isActivePrimary) {
				const useBtn = this.button(actions, localize('aiChat.useSavedModel', "Use"), Codicon.check, () => {
					void this.chatService.selectConnection(conn).then(() => {
						this.populateConnectionForm(conn);
						this.renderSavedConnections();
						this.updateControls();
						const msg = localize('aiChat.switchedModel', "Active model: {0}", title);
						this.status.textContent = msg;
						this.setConnectionFeedback(msg);
					}, error => this.showError(error));
				}, false, this.savedConnectionsDisposables);
				useBtn.classList.add('ai-chat-secondary', 'ai-chat-saved-use-btn');
			}
			const editBtn = this.button(actions, localize('aiChat.loadSavedModel', "Load into form to edit"), Codicon.edit, () => {
				this.populateConnectionForm(conn);
				this.setConnectionFeedback(localize('aiChat.loadedIntoForm', "Editing {0}", title));
				if (conn.application !== 'opencode') {
					this.modelInput.focus();
				}
			}, true, this.savedConnectionsDisposables);
			editBtn.classList.add('ai-chat-secondary');
			const deleteBtn = this.button(actions, localize('aiChat.deleteSavedModel', "Delete {0}", title), Codicon.trash, () => {
				void this.chatService.removeSavedConnection(conn).then(() => {
					this.renderSavedConnections();
					this.populateConnectionForm(this.chatService.connection);
					this.updateControls();
					const msg = localize('aiChat.removedSavedModel', "Removed {0}", title);
					this.status.textContent = msg;
					this.setConnectionFeedback(msg);
				}, error => this.showError(error));
			}, true, this.savedConnectionsDisposables);
			deleteBtn.classList.add('ai-chat-secondary', 'ai-chat-danger');
		}
	}

	private setConnectionFeedback(text: string, isError = false): void {
		if (!this.connectionFeedback) { return; }
		this.connectionFeedback.textContent = text;
		this.connectionFeedback.classList.toggle('is-error', isError);
		this.connectionFeedback.hidden = !text;
	}

	private syncModalBackdrop(): void {
		if (!this.modalBackdrop) { return; }
		const anyOpen = !this.connectionPanel.hidden || !this.contextPanel.hidden || !this.agentPanel.hidden;
		this.modalBackdrop.hidden = !anyOpen;
		this.root.classList.toggle('has-open-modal', anyOpen);
	}

	private closeModals(): void {
		if (!this.contextPanel.hidden) {
			this.toggleContextPanel(false);
		}
		if (!this.agentPanel.hidden) {
			this.toggleAgentPanel(false);
		}
		if (!this.connectionPanel.hidden && !this.request.value) {
			this.toggleConnection(false);
		}
		this.syncModalBackdrop();
	}

	private saveConnection(): Promise<void> {
		if (!this.activeSaveConnection) {
			this.activeSaveConnection = this.runSaveConnection().finally(() => {
				this.activeSaveConnection = undefined;
			});
		}
		return this.activeSaveConnection;
	}

	private async runSaveConnection(): Promise<void> {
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
			this.renderSavedConnections();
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
		this.welcomeBackdrop.hidden = true;
		const article = dom.append(this.messages, dom.$(`article.ai-chat-message.ai-chat-message-${role}`));
		const turnMode: AIChatMode = turn?.mode ?? this.chatService.activeSession.mode;
		article.dataset.mode = turnMode;
		const header = dom.append(article, dom.$('.ai-chat-message-header'));
		let mascot: IAIChatMascotWidget | undefined;
		const isAgentTurn = role === 'assistant' && turnMode === 'agent';
		const isTeamTurn = isAgentTurn && Boolean(turn?.teamEnabled ?? (running && this.chatService.teamEnabled));
		const agentId = isAgentTurn ? (isTeamTurn ? DEFAULT_AI_CHAT_AGENT.id : (turn?.agentId ?? this.chatService.activeAgent.id)) : undefined;
		if (role === 'user') {
			dom.append(header, dom.$('span.ai-chat-message-author', undefined, localize('aiChat.you', "You")));
		} else if (isAgentTurn) {
			const agent = this.chatService.resolveAgent(agentId);
			const identity = dom.append(header, dom.$('.ai-chat-message-identity'));
			mascot = this.messageDisposables.add(createAIChatMascot({
				agent,
				size: 22,
				state: running ? 'thinking' : 'idle',
				shadow: false,
			}));
			identity.appendChild(mascot.element);
			const modelLabel = turn?.plannerModel && turn?.workerModel ? `${turn.plannerModel} → ${turn.workerModel}` : model;
			const titleText = modelLabel ? `${agent.name} · ${modelLabel}` : agent.name;
			dom.append(identity, dom.$('span.ai-chat-message-author', { dir: 'auto' }, titleText));
		} else {
			const identity = dom.append(header, dom.$('.ai-chat-message-identity'));
			const glyphHost = dom.append(identity, dom.$('span.ai-chat-message-mode-glyph', { 'aria-hidden': 'true' }));
			glyphHost.appendChild(this.createModeGlyphSvg(glyphHost.ownerDocument, turnMode === 'plan' ? 'plan' : 'chat', 15));
			const modeText = this.modeLabel(turnMode);
			const titleText = model ? `${modeText} · ${model}` : modeText;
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
		const planBlock = dom.append(activityBody, dom.$('.ai-chat-plan-block'));
		const planLabel = dom.append(planBlock, dom.$('.ai-chat-plan-label', undefined, turn?.plannerModel
			? localize('aiChat.planWithModelLabel', "Plan · {0}", turn.plannerModel)
			: localize('aiChat.planLabel', "Execution Plan")));
		const planBody = dom.append(planBlock, dom.$('pre.ai-chat-plan-text', { dir: 'auto' }));
		const stepsList = dom.append(activityBody, dom.$('.ai-chat-steps'));
		const steps = (turn?.steps || []).map(step => ({ ...step }));
		const teamCard = dom.$('.ai-chat-team-card');
		teamCard.hidden = true;
		const teamHead = dom.append(teamCard, dom.$('.ai-chat-team-head'));
		const teamGlyph = dom.append(teamHead, dom.$('span.ai-chat-team-glyph', { 'aria-hidden': 'true' }));
		teamGlyph.classList.add(...ThemeIcon.asClassNameArray(Codicon.organization));
		dom.append(teamHead, dom.$('span.ai-chat-team-title', undefined, localize('aiChat.teamCardTitle', "Agent Team")));
		const teamList = dom.append(teamCard, dom.$('.ai-chat-team-tasks', { role: 'list', 'aria-label': localize('aiChat.teamTasks', "Delegated team tasks") }));
		const teamTasks = (turn?.teamTasks || []).map(item => ({
			...item,
			...(item.scopePaths ? { scopePaths: [...item.scopePaths] } : {}),
		}));
		const checklistCard = dom.$('.ai-chat-checklist');
		checklistCard.hidden = true;
		const checklistList = dom.append(checklistCard, dom.$('.ai-chat-checklist-items', { role: 'list', 'aria-label': localize('aiChat.taskChecklist', "Agent tasks") }));
		const questionsHost = dom.$('.ai-chat-questions');
		questionsHost.hidden = true;
		const workingLine = dom.$('.ai-chat-working-line');
		workingLine.hidden = true;
		const checklist = (turn?.checklist || []).map(item => ({ ...item }));
		const questions = (turn?.questions || []).map(prompt => ({
			...prompt,
			questions: prompt.questions.map(q => ({ ...q, options: q.options.map(opt => ({ ...opt })) })),
			...(prompt.answers ? { answers: prompt.answers.map(ans => ({ ...ans, selectedOptions: [...ans.selectedOptions] })) } : {}),
		}));
		const view: IResponseView = {
			content,
			thinking: turn?.thinking || '',
			plan: turn?.plan || '',
			thinkingMs: turn?.thinkingMs || 0,
			durationMs: turn?.durationMs || 0,
			steps,
			checklist,
			teamTasks,
			questions,
			usage: turn?.usage,
			running,
			teamEnabled: isTeamTurn,
			thinkingActive: running,
			planDone: Boolean(turn?.plan && !running),
			phase: running && turn?.plannerModel ? 'planning' : undefined,
			startedAt: running ? Date.now() : undefined,
			expanded: running || Boolean(turn?.thinking || turn?.plan || steps.length),
			mode: turn?.mode,
			effort: running ? this.chatService.reasoningEffort : undefined,
			agentId,
			plannerModel: turn?.plannerModel,
			workerModel: turn?.workerModel,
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
			planBlock,
			planLabel,
			planBody,
			stepsList,
			teamCard,
			teamList,
			teamDisposables: this.messageDisposables.add(new DisposableStore()),
			checklistCard,
			checklistList,
			questionsHost,
			questionDisposables: this.messageDisposables.add(new DisposableStore()),
			workingLine,
			pendingApprovals: new Map(),
			pendingQuestions: new Map(),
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
			if (!view.thinking && !view.plan && !view.steps.length && !(view.usage?.reasoning && view.usage.reasoning > 0 && !view.running)) { return; }
			view.hasManualToggle = true;
			view.expanded = !view.expanded;
			this.updateActivityHeader(view);
		}));
		view.copyButton.disabled = !content;
		if (attachment) {
			dom.append(article, dom.$('.ai-chat-message-context', undefined, attachment));
		}
		const imageSources = role === 'user'
			? [
				...(turn?.attachments || []).filter(item => item.kind === 'image' && item.dataUrl).map(item => ({ src: item.dataUrl!, label: item.label })),
				...(!(turn?.attachments?.some(item => item.kind === 'image' && item.dataUrl))
					? (turn?.images || []).map(img => ({ src: `data:${img.mimeType};base64,${img.base64}`, label: img.name || localize('aiChat.attachedImageLabel', "Attached image") }))
					: []),
			]
			: [];
		if (imageSources.length) {
			const strip = dom.append(article, dom.$('.ai-chat-message-images'));
			for (const img of imageSources) {
				const frame = dom.append(strip, dom.$('.ai-chat-message-image-frame'));
				dom.append(frame, dom.$('img.ai-chat-message-image', { src: img.src, alt: img.label, title: img.label }));
			}
		}
		if (role === 'assistant') {
			article.appendChild(activity);
			article.appendChild(view.teamCard);
			article.appendChild(view.checklistCard);
		} else {
			activity.hidden = true;
		}
		article.appendChild(view.body);
		if (role === 'assistant') {
			article.appendChild(view.questionsHost);
			article.appendChild(view.workingLine);
		}
		if (role === 'user') {
			view.body.textContent = content;
			view.body.hidden = !content;
		} else {
			this.renderActivityDetails(view);
			this.renderTeamCard(view);
			this.renderChecklist(view);
			this.renderQuestionPrompts(view);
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

	private connectionDisplayName(connection: IAIChatConnection): string {
		return connection.label?.trim() || connection.model;
	}

	private async send(): Promise<void> {
		if (this.activeSaveConnection) {
			await this.activeSaveConnection;
		}
		const prompt = this.input.value.trim();
		const session = this.chatService.activeSession;
		const attachments = [...session.attachments];
		const imageAttachments = attachments.filter(item => item.kind === 'image' && item.dataUrl && item.mimeType);
		if ((!prompt && !imageAttachments.length) || this.request.value || this.savingConnection || this.applicationDiscovery.value) {
			return;
		}
		const mode = session.mode;
		const isDualModel = mode === 'agent' && this.chatService.dualModelEnabled;
		const primaryConn = this.chatService.connection;
		const plannerConn = isDualModel ? this.chatService.plannerConnection : primaryConn;
		const workerConn = isDualModel ? this.chatService.workerConnection : primaryConn;
		if (!plannerConn.model || !workerConn.model) {
			this.toggleConnection(true);
			this.status.textContent = localize('aiChat.setupFirst', "Connect a model to send your message");
			return;
		}
		this.toggleConnection(false);
		this.draftScheduler.cancel();
		this.following = true;
		this.jumpButton.hidden = true;
		const approval = session.approval || 'ask';
		const effort = this.chatService.reasoningEffort;
		const model = isDualModel ? `${plannerConn.model} → ${workerConn.model}` : primaryConn.model;
		const agent = this.chatService.activeAgent;
		const textAttachments = attachments.filter(item => item.kind !== 'image');
		const images: IAIChatImagePart[] = [];
		for (const item of imageAttachments.slice(0, 4)) {
			const base64 = item.dataUrl!.split(',')[1];
			if (base64) {
				images.push({ mimeType: item.mimeType!, base64, name: item.label });
			}
		}
		const effectivePrompt = prompt || localize('aiChat.defaultImagePrompt', "Inspect the attached image and help with it.");
		const messageContent = textAttachments.length
			? [effectivePrompt, ...textAttachments.map(attachment => attachment.content)].join('\n\n')
			: effectivePrompt;
		const userMessage: IAIChatTurn = {
			role: 'user',
			content: messageContent,
			displayContent: prompt,
			attachments,
			...(images.length ? { images } : {}),
			mode,
			agentId: agent.id,
			timestamp: Date.now(),
		};
		const conversation: IAIChatMessage[] = [...session.messages.filter(message => !message.incomplete).slice(-40), userMessage];
		const contextSummary = attachments.map(attachment => attachment.label).join(', ');
		this.appendMessage('user', prompt, contextSummary, undefined, userMessage);
		const response = this.response = this.appendMessage('assistant', '', undefined, model, {
			mode,
			agentId: agent.id,
			...(isDualModel ? { plannerModel: plannerConn.model, workerModel: workerConn.model } : {}),
		}, true);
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
		if (!session.messages.length) {
			const titleSource = prompt || imageAttachments[0]?.label || effectivePrompt;
			session.title = titleSource.slice(0, 70).replace(/\s+/g, ' ');
		}
		session.model = model;
		session.messages.push(userMessage);
		this.chatService.saveSession();
		this.chatService.notifyAttachmentsSent(attachments);
		this.renderAttachments();
		this.resizeInput();
		if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
		this.error.hidden = true;
		this.retryButton.hidden = true;
		this.status.textContent = isDualModel
			? localize('aiChat.planningWithModel', "Planning with {0}…", this.connectionDisplayName(plannerConn))
			: localize('aiChat.thinking', "Thinking...");
		this.updateControls();
		await this.executeAgentRequest(response, conversation, mode, approval, effort, model, plannerConn, workerConn, isDualModel, agent, {
			restoreOnError: { prompt, attachments },
		});
	}

	private async resumeAfterProposalAccept(response: IResponseView, proposal: IAIChatProposal): Promise<void> {
		const session = this.chatService.activeSession;
		const approval = session.approval || 'ask';
		if (session.mode !== 'agent' || approval === 'full' || this.request.value) {
			return;
		}
		const isDualModel = this.chatService.dualModelEnabled;
		const primaryConn = this.chatService.connection;
		const plannerConn = isDualModel ? this.chatService.plannerConnection : primaryConn;
		const workerConn = isDualModel ? this.chatService.workerConnection : primaryConn;
		if (!plannerConn.model || !workerConn.model) {
			return;
		}
		const effort = this.chatService.reasoningEffort;
		const model = isDualModel ? `${plannerConn.model} → ${workerConn.model}` : primaryConn.model;
		const agent = this.chatService.activeAgent;
		const continuationDirective: IAIChatMessage = {
			role: 'user',
			content: `Continue executing the remaining Agent tasks after user approval of ${proposal.resource.toString()}: inspect or preview any created/modified HTML or UI file via open_preview when appropriate, verify diagnostics if needed, update plan_tasks marking finished items "done", and concisely summarize what is complete.`,
		};
		const conversation: IAIChatMessage[] = [...session.messages.filter(message => !message.incomplete).slice(-40), continuationDirective];
		const baseDurationMs = response.durationMs || 0;
		response.running = true;
		response.thinkingActive = false;
		response.startedAt = Date.now() - baseDurationMs;
		this.response = response;
		this.following = true;
		this.jumpButton.hidden = true;
		this.error.hidden = true;
		this.retryButton.hidden = true;
		this.status.textContent = isDualModel
			? localize('aiChat.executingWithModel', "Executing with {0}…", this.connectionDisplayName(workerConn))
			: localize('aiChat.workingStatus', "Working");
		this.renderChecklist(response);
		this.updateActivityHeader(response);
		this.updateControls();
		await this.executeAgentRequest(response, conversation, 'agent', approval, effort, model, plannerConn, workerConn, isDualModel, agent, {
			resumeAgent: true,
			initialChecklist: response.checklist,
			targetTurn: response.savedTurn,
			baseDurationMs,
		});
	}

	private async executeAgentRequest(
		response: IResponseView,
		conversation: IAIChatMessage[],
		mode: AIChatMode,
		approval: AIChatApprovalMode,
		effort: AIChatEffort,
		model: string,
		plannerConn: IAIChatConnection,
		workerConn: IAIChatConnection,
		isDualModel: boolean,
		agent: IAIChatAgentProfile,
		options?: {
			resumeAgent?: boolean;
			initialChecklist?: readonly IAIChatTaskItem[];
			targetTurn?: IAIChatTurn;
			baseDurationMs?: number;
			restoreOnError?: { prompt: string; attachments: readonly IAIChatAttachment[] };
		},
	): Promise<void> {
		const session = this.chatService.activeSession;
		const source = new CancellationTokenSource();
		this.request.value = source;
		const win = dom.getWindow(this.root);
		const timerId = win.setInterval(() => {
			if (this.request.value === source && response.running) {
				this.updateActivityHeader(response);
			}
		}, 100);
		this.activityTimer.value = toDisposable(() => win.clearInterval(timerId));
		this.updateControls();
		let actionDenied = false;
		let hasPendingProposal = false;
		let autoApproveReadsInTurn = false;
		const isTeamEnabled = mode === 'agent' && this.chatService.teamEnabled;
		if (isTeamEnabled) {
			response.teamEnabled = true;
		}
		let presenceQueue = Promise.resolve();
		const enqueuePresence = (fn: () => Promise<void>): Promise<void> => {
			const next = presenceQueue.then(fn, fn);
			presenceQueue = next.then(() => undefined, () => undefined);
			return next;
		};
		const turnStarted = Date.now();
		const baseDurationMs = options?.baseDurationMs || 0;
		let targetTurn = options?.targetTurn;
		const commitAssistantTurn = (fallback?: string, incomplete = false) => {
			const built = this.buildAssistantTurn(response, model, mode, fallback, incomplete);
			if (targetTurn) {
				const idx = session.messages.indexOf(targetTurn);
				if (idx >= 0) {
					session.messages[idx] = built;
				} else {
					session.messages.push(built);
				}
			} else {
				session.messages.push(built);
			}
			targetTurn = built;
			response.savedTurn = built;
		};
		try {
			await this.chatService.send(conversation, text => {
				if (this.request.value === source && !source.token.isCancellationRequested) {
					response.thinkingActive = false;
					response.content += text;
					this.status.textContent = isDualModel
						? localize('aiChat.executingWithModel', "Executing with {0}…", this.connectionDisplayName(workerConn))
						: localize('aiChat.responding', "Responding...");
					if (!this.renderScheduler.isScheduled()) { this.renderScheduler.schedule(); }
				}
			}, source.token, mode, async (text, proposal, callerAgent) => {
				if (this.request.value !== source) { return; }
				const actorAgent = callerAgent || agent;
				if (proposal) {
					if (proposal.state === 'pending') { hasPendingProposal = true; }
					const reviewActions = this.renderProposal(proposal, true, response);
					if (approval !== 'full') {
						await enqueuePresence(async () => {
							if (this.request.value !== source || source.token.isCancellationRequested) { return; }
							await this.editorPresence.presentProposal(proposal, actorAgent, false, reviewActions, source.token, this.getActiveMascotElement(response));
						});
					}
				} else if (text === localize('aiChat.toolNotApproved', "Agent action was not approved; no workspace action was taken.")) {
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
				dualModel: isDualModel,
				teamEnabled: isTeamEnabled,
				resumeAgent: options?.resumeAgent,
				initialChecklist: options?.initialChecklist,
				plannerConnection: isDualModel ? plannerConn : undefined,
				workerConnection: isDualModel ? workerConn : undefined,
				approveTool: (tool, path, stepId) => this.confirmAgentTool(response, tool, path, stepId, source.token, () => autoApproveReadsInTurn, () => {
					autoApproveReadsInTurn = true;
					this.setApproval('approve');
				}),
				askQuestions: (prompt, runToken) => this.promptAgentQuestions(response, prompt, runToken),
				onInspectFile: async (filePath, runToken, callerAgent) => {
					await enqueuePresence(async () => {
						if (this.request.value !== source || runToken.isCancellationRequested) { return; }
						const resource = this.chatService.tools.resolveWorkspaceUri(filePath);
						await this.editorPresence.inspectFile(resource, callerAgent || agent, runToken, this.getActiveMascotElement(response));
					});
				},
				beforeAcceptProposal: async (proposal, runToken, callerAgent) => {
					await enqueuePresence(async () => {
						if (this.request.value !== source || runToken.isCancellationRequested) { return; }
						await this.editorPresence.presentProposal(proposal, callerAgent || agent, true, undefined, runToken, this.getActiveMascotElement(response));
					});
				},
				afterAcceptProposal: async (proposal, runToken, callerAgent) => {
					await enqueuePresence(async () => {
						if (this.request.value !== source || runToken.isCancellationRequested) { return; }
						await this.editorPresence.celebrateApplied(proposal, callerAgent || agent, runToken);
					});
				},
				onPhaseChange: (phase, phaseModel) => {
					if (this.request.value !== source || source.token.isCancellationRequested) { return; }
					response.phase = phase;
					if (phase === 'planning') {
						response.mascot?.setState('thinking');
						this.welcomeMascot.setState('thinking');
						this.status.textContent = localize('aiChat.planningWithModel', "Planning with {0}…", phaseModel);
					} else {
						response.thinkingActive = false;
						response.mascot?.setState('working');
						this.welcomeMascot.setState('working');
						this.status.textContent = localize('aiChat.executingWithModel', "Executing with {0}…", phaseModel);
					}
					this.renderChecklist(response);
					this.updateActivityHeader(response);
				},
				onChecklist: items => {
					if (this.request.value !== source || source.token.isCancellationRequested) { return; }
					response.checklist = items.map(item => ({ ...item }));
					this.renderChecklist(response);
					this.updateActivityHeader(response);
					if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
				},
				onPlan: text => {
					if (this.request.value !== source || source.token.isCancellationRequested) { return; }
					response.thinkingActive = false;
					response.plan += text;
					this.renderActivityTextDetails(response);
					this.updateActivityHeader(response);
					if (this.following) {
						response.planBody.scrollTop = response.planBody.scrollHeight;
						this.transcript.scrollTop = this.transcript.scrollHeight;
					}
				},
				onPlanDone: () => {
					if (this.request.value !== source) { return; }
					response.planDone = true;
					this.renderActivityTextDetails(response);
					this.updateActivityHeader(response);
				},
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
					this.status.textContent = response.phase === 'planning'
						? localize('aiChat.planningWithModel', "Planning with {0}…", this.connectionDisplayName(plannerConn))
						: localize('aiChat.thinking', "Thinking...");
					this.renderActivityTextDetails(response);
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
					this.renderChecklist(response);
					const nextMascotState: AIChatMascotState = stepEvent.state === 'running' || stepEvent.state === 'waiting' ? 'working' : 'thinking';
					response.mascot?.setState(nextMascotState);
					this.welcomeMascot.setState(nextMascotState);
				},
				onTeamTask: (task: IAIChatTeamTaskEvent) => {
					if (this.request.value !== source) { return; }
					const existingIdx = response.teamTasks.findIndex(item => item.id === task.id);
					const copy: IAIChatTeamTaskRecord = {
						...task,
						...(task.scopePaths ? { scopePaths: [...task.scopePaths] } : {}),
					};
					if (existingIdx >= 0) {
						response.teamTasks[existingIdx] = copy;
					} else {
						response.teamTasks.push(copy);
					}
					this.renderTeamCard(response);
					this.renderChecklist(response);
					const runningCount = response.teamTasks.filter(item => item.state === 'running' || item.state === 'waiting').length;
					if (runningCount > 0) {
						response.mascot?.setState('working');
						this.welcomeMascot.setState('working');
						this.status.textContent = runningCount === 1
							? localize('aiChat.teamWorkingOne', "Team working · 1 active")
							: localize('aiChat.teamWorkingMany', "Team working · {0} active", runningCount);
					}
					this.updateActivityHeader(response);
					if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
				},
			});
			if (this.request.value === source) {
				response.durationMs = baseDurationMs + Math.max(1, Date.now() - turnStarted);
				response.running = false;
				response.thinkingActive = false;
				if (!hasPendingProposal && response.checklist.length) {
					response.checklist = response.checklist.map(item => item.status === 'in_progress' ? { ...item, status: 'done' } : item);
					this.renderChecklist(response);
				}
				commitAssistantTurn();
				await this.chatService.flushSession().catch(error => { if (this.request.value === source) { this.showError(error); } });
				if (this.request.value === source) {
					this.status.textContent = hasPendingProposal
						? localize('aiChat.reviewReady', "Change ready for review")
						: actionDenied
							? localize('aiChat.toolNotApproved', "Agent action was not approved; no workspace action was taken.")
							: localize('aiChat.done', "Response complete");
					if (!hasPendingProposal) {
						this.celebrateTurnFinish(response);
					} else {
						response.mascot?.setState('idle');
						this.welcomeMascot.setState('idle');
					}
				}
			}
		} catch (error) {
			response.durationMs = baseDurationMs + Math.max(1, Date.now() - turnStarted);
			response.running = false;
			response.thinkingActive = false;
			if (response.checklist.length) {
				response.checklist = response.checklist.map(item => item.status === 'in_progress' ? { ...item, status: 'failed' } : item);
				this.renderChecklist(response);
			}
			if (response.teamTasks.length) {
				const cancelled = source.token.isCancellationRequested || isCancellationError(error);
				response.teamTasks = response.teamTasks.map(task =>
					task.state === 'queued' || task.state === 'running' || task.state === 'waiting'
						? { ...task, state: cancelled ? 'cancelled' : 'error' }
						: task,
				);
				this.renderTeamCard(response);
			}
			response.mascot?.setState('idle');
			this.welcomeMascot.setState('idle');
			this.editorPresence.clearTransient();
			this.editorPresence.resetFlightAnchor();
			if (this.request.value !== source) {
				commitAssistantTurn(localize('aiChat.stopped', "Response stopped"), true);
				this.chatService.saveSession();
				return;
			}
			if (source.token.isCancellationRequested || isCancellationError(error)) {
				commitAssistantTurn(localize('aiChat.stopped', "Response stopped"), true);
				this.status.textContent = localize('aiChat.stopped', "Response stopped");
				if (!this.stripToolBlocks(response.content).trim()) {
					response.body.hidden = false;
					response.body.textContent = localize('aiChat.stopped', "Response stopped");
				}
			} else {
				commitAssistantTurn(localize('aiChat.failed', "The response could not be completed."), true);
				if (options?.restoreOnError && !this.input.value.trim()) {
					this.input.value = options.restoreOnError.prompt;
					session.attachments = [...options.restoreOnError.attachments];
					session.draft = options.restoreOnError.prompt;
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
				if (!response.durationMs) { response.durationMs = baseDurationMs + Math.max(1, Date.now() - turnStarted); }
				this.renderScheduler.cancel();
				this.renderActivityDetails(response);
				this.renderTeamCard(response);
				this.renderChecklist(response);
				this.renderQuestionPrompts(response);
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
		this.editorPresence.disposeAllProposals();
		this.pendingProposals.clear();
		this.updateBatchReviewBar();
		this.closeSlashMenu();
		this.renderScheduler.cancel();
		this.response = undefined;
		this.messageDisposables.clear();
		dom.clearNode(this.messages);
		const session = this.chatService.activeSession;
		this.following = true;
		this.welcome.hidden = !!session.messages.length;
		this.welcomeBackdrop.hidden = this.welcome.hidden;
		this.welcomeMascot.setState('idle');
		for (const message of session.messages) {
			const hasDisplay = Boolean(message.displayContent || message.content);
			this.appendMessage(message.role, message.displayContent ?? (hasDisplay ? message.content : ''), message.attachments?.map(attachment => attachment.label).join(', '), message.model, message);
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
		const session = this.chatService.activeSession;
		const isAgentMode = session.mode === 'agent';
		const isDualModel = isAgentMode && this.chatService.dualModelEnabled;
		const isTeamEnabled = isAgentMode && this.chatService.teamEnabled;
		const primaryModel = this.chatService.connection.model;
		const plannerConn = this.chatService.plannerConnection;
		const workerConn = this.chatService.workerConnection;
		const hasAnyModel = Boolean(isDualModel ? (plannerConn.model || workerConn.model) : primaryModel);
		this.updateAgentUI();
		if (isDualModel && plannerConn.model && workerConn.model) {
			const plannerLabel = this.connectionDisplayName(plannerConn);
			const workerLabel = this.connectionDisplayName(workerConn);
			this.buttonLabels.get(this.providerButton)!.textContent = `${plannerLabel} → ${workerLabel}`;
			this.providerButton.dataset.dual = 'true';
			this.providerButton.setAttribute('aria-label', localize('aiChat.currentDualModels', "Planner: {0}, Worker: {1}. Choose models.", plannerLabel, workerLabel));
		} else {
			delete this.providerButton.dataset.dual;
			this.buttonLabels.get(this.providerButton)!.textContent = primaryModel || localize('aiChat.connect', "Connect a model");
			this.providerButton.setAttribute('aria-label', primaryModel ? localize('aiChat.currentModel', "Model: {0}. Choose a model.", primaryModel) : localize('aiChat.connect', "Connect a model"));
		}
		this.modelMenu.setAttribute('aria-label', localize('aiChat.selectModel', "Choose a model"));
		this.providerButton.disabled = busy;
		this.settingsButton.disabled = busy || connecting;
		this.disconnectButton.disabled = busy || connecting || !hasAnyModel;
		this.attachButton.disabled = busy;
		this.modeButton.disabled = busy;
		this.testButton.disabled = busy || connecting || !!this.connectionTest.value;
		this.buttonLabels.get(this.sessionTitle)!.textContent = session.title;
		this.sessionTitle.setAttribute('aria-label', localize('aiChat.renameTitle', "Rename conversation: {0}", session.title));
		this.buttonLabels.get(this.modeButton)!.textContent = this.modeLabel(session.mode);
		this.modeButton.setAttribute('aria-label', this.modeLabel(session.mode));
		this.root.dataset.mode = session.mode;
		this.root.dataset.dualModel = String(isDualModel);
		this.root.dataset.team = String(isTeamEnabled);
		this.headingModeDot.dataset.mode = session.mode;
		this.updateWelcomeModeUI(session.mode);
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
		this.agentAnchor.hidden = !isAgentMode;
		if (!isAgentMode) { this.agentMenu.hidden = true; }
		this.approvalAnchor.hidden = !isAgentMode;
		if (!isAgentMode) { this.approvalMenu.hidden = true; }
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
		const hasAttachedImages = session.attachments.some(item => item.kind === 'image');
		this.sendButton.disabled = !busy && (connecting || (!this.input.value.trim() && !hasAttachedImages));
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
		session.attachments = [...session.attachments.filter(item => !(item.uri === attachment.uri && item.elementId === attachment.elementId)), attachment].slice(-8);
		this.chatService.saveSession();
		this.renderAttachments();
		this.updateControls();
	}

	private renderAttachments(): void {
		this.attachmentDisposables.clear();
		dom.clearNode(this.attachmentList);
		for (const attachment of this.chatService.activeSession.attachments) {
			const button = this.button(this.attachmentList, attachment.label, Codicon.close, () => {
				this.chatService.activeSession.attachments = this.chatService.activeSession.attachments.filter(item => item !== attachment);
				this.chatService.notifyAttachmentRemoved(attachment);
				this.chatService.saveSession();
				this.renderAttachments();
				this.updateControls();
			}, false, this.attachmentDisposables);
			button.classList.add('ai-chat-attachment');
			if (attachment.kind === 'image' && attachment.dataUrl) {
				button.setAttribute('data-kind', 'image');
				const thumb = dom.$('img.ai-chat-attachment-thumb', { src: attachment.dataUrl, alt: attachment.label });
				button.prepend(thumb);
				if (attachment.detail) {
					dom.append(button, dom.$('span.ai-chat-attachment-detail', { dir: 'ltr' }, attachment.detail));
				}
				this.attachmentDisposables.add(this.hoverService.setupManagedHover(
					getDefaultHoverDelegate('mouse'),
					button,
					`${attachment.label}${attachment.detail ? ` (${attachment.detail})` : ''}`,
				));
			} else if (attachment.kind === 'element') {
				button.setAttribute('data-kind', 'element');
				const badge = dom.$('span.ai-chat-attachment-badge', { 'aria-hidden': 'true' });
				badge.classList.add(...ThemeIcon.asClassNameArray(Codicon.comment));
				button.prepend(badge);
				if (attachment.detail) {
					dom.append(button, dom.$('span.ai-chat-attachment-detail', { dir: 'auto' }, attachment.detail));
				}
				this.attachmentDisposables.add(this.hoverService.setupManagedHover(
					getDefaultHoverDelegate('mouse'),
					button,
					`${attachment.label}${attachment.detail ? `\n${attachment.detail}` : ''}`,
				));
			}
			button.setAttribute('aria-label', localize('aiChat.removeContext', "Remove {0} from context", attachment.label));
			button.dir = 'ltr';
		}
	}

	private pickImageFiles(): void {
		if (this.request.value) { return; }
		this.imageFileInput.click();
	}

	private async attachImageFiles(files: readonly File[]): Promise<void> {
		if (this.request.value) { return; }
		const session = this.chatService.activeSession;
		const existingImages = session.attachments.filter(item => item.kind === 'image').length;
		const remainingSlots = Math.max(0, 4 - existingImages);
		if (!remainingSlots) {
			this.showError(new Error(localize('aiChat.maxImages', "You can attach up to 4 images per message.")));
			return;
		}
		for (const file of files.slice(0, remainingSlots)) {
			try {
				const attachment = await readImageFileAsAttachment(dom.getWindow(this.root).document, file);
				if (this.chatService.activeSession !== session || this.request.value) { return; }
				this.addAttachment(attachment);
			} catch (error) {
				this.showError(error);
			}
		}
		this.input.focus();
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

	private addMenuOption(menu: HTMLElement, label: string, description: string, icon: ThemeIcon, value: string | undefined, action: () => void, store: DisposableStore = this._store, keepOpen = false): HTMLButtonElement {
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
			if (!keepOpen) {
				this.menuTriggers.get(menu)!.focus();
				this.closeMenus();
			}
			action();
		}));
		return option;
	}

	private positionMenu(menu: HTMLElement): void {
		const trigger = this.menuTriggers.get(menu);
		if (!trigger || menu.hidden) { return; }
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
	}

	private toggleMenu(menu: HTMLElement): void {
		const open = menu.hidden;
		this.closeMenus();
		if (open) {
			const trigger = this.menuTriggers.get(menu)!;
			if (trigger.disabled || !trigger.checkVisibility()) { return; }
			menu.hidden = false;
			trigger.setAttribute('aria-expanded', 'true');
			this.positionMenu(menu);
			const options = this.menuOptions.get(menu)!.filter(option => !option.disabled);
			(options.find(option => option.classList.contains('checked')) || options[0])?.focus();
		}
	}

	private closeMenus(): void {
		this.closeSlashMenu();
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

	private async promptAgentQuestions(
		view: IResponseView,
		prompt: IAIChatQuestionPrompt,
		token: CancellationToken,
	): Promise<IAIChatQuestionPrompt> {
		const storedPrompt: IAIChatQuestionPrompt = {
			id: prompt.id,
			...(prompt.title ? { title: prompt.title } : {}),
			questions: prompt.questions.map(q => ({ ...q, options: q.options.map(opt => ({ ...opt })) })),
			status: 'pending',
		};
		view.questions.push(storedPrompt);
		if (token.isCancellationRequested) {
			storedPrompt.status = 'cancelled';
			this.renderQuestionPrompts(view);
			return storedPrompt;
		}
		return await new Promise<IAIChatQuestionPrompt>(resolve => {
			let settled = false;
			const finish = (status: IAIChatQuestionPrompt['status'], answers?: readonly IAIChatQuestionAnswer[]) => {
				if (settled) { return; }
				settled = true;
				view.pendingQuestions.delete(storedPrompt.id);
				listener.dispose();
				storedPrompt.status = status;
				if (answers?.length) {
					storedPrompt.answers = answers.map(ans => ({ ...ans, selectedOptions: [...ans.selectedOptions] }));
				}
				this.renderQuestionPrompts(view);
				this.updateActivityHeader(view);
				resolve(storedPrompt);
			};
			const listener = token.onCancellationRequested(() => finish('cancelled'));
			view.pendingQuestions.set(storedPrompt.id, finish);
			view.mascot?.setState('idle');
			this.welcomeMascot.setState('idle');
			this.status.textContent = localize('aiChat.waitingAnswer', "Waiting for your answer…");
			this.renderQuestionPrompts(view);
			this.updateActivityHeader(view);
			if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
		});
	}

	private async pickModel(): Promise<void> {
		if (!this.modelMenu.hidden) { this.closeMenus(); return; }
		if (this.request.value || this.applicationDiscovery.value) { return; }
		const session = this.chatService.activeSession;
		const hasSavedModels = Boolean(this.chatService.connection.model || this.chatService.connections.length || (session.mode === 'agent' && this.chatService.dualModelEnabled));
		if (!hasSavedModels && session.mode !== 'agent') {
			this.toggleConnection(true);
			return;
		}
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
		this.renderModelMenuContents();
		this.toggleMenu(this.modelMenu);
	}

	private renderModelMenuContents(focusTarget?: 'toggle' | 'plannerTab' | 'workerTab' | string): void {
		this.modelMenuDisposables.clear();
		dom.clearNode(this.modelMenu);
		this.menuOptions.set(this.modelMenu, []);

		const session = this.chatService.activeSession;
		const isAgentMode = session.mode === 'agent';
		const isDualModel = isAgentMode && this.chatService.dualModelEnabled;
		const isTeamEnabled = isAgentMode && this.chatService.teamEnabled;
		const current = this.chatService.connection;
		const plannerConn = this.chatService.plannerConnection;
		const workerConn = this.chatService.workerConnection;
		const connections = [...this.chatService.connections];
		for (const conn of [current, ...(isDualModel ? [plannerConn, workerConn] : [])]) {
			if (conn.model && !connections.some(item => connectionsMatch(item, conn))) {
				connections.unshift(conn);
			}
		}

		let toggleButton: HTMLButtonElement | undefined;
		let teamToggleButton: HTMLButtonElement | undefined;
		let plannerTabButton: HTMLButtonElement | undefined;
		let workerTabButton: HTMLButtonElement | undefined;

		if (isAgentMode) {
			const dualSection = dom.append(this.modelMenu, dom.$('.ai-chat-dual-section'));
			toggleButton = dom.append(dualSection, dom.$('button.ai-chat-dual-toggle', {
				type: 'button',
				role: 'switch',
				'aria-checked': String(isDualModel),
			})) as HTMLButtonElement;
			toggleButton.classList.toggle('active', isDualModel);
			const toggleIcon = dom.append(toggleButton, dom.$('span.ai-chat-menu-icon', { 'aria-hidden': 'true' }));
			toggleIcon.classList.add(...ThemeIcon.asClassNameArray(Codicon.layers));
			const toggleCopy = dom.append(toggleButton, dom.$('span.ai-chat-menu-copy'));
			dom.append(toggleCopy, dom.$('span.ai-chat-menu-label', undefined, localize('aiChat.dualModelToggle', "Dual-Model (Planner + Worker)")));
			dom.append(toggleCopy, dom.$('span.ai-chat-menu-description', undefined, localize('aiChat.dualModelToggleHint', "Strong model plans · Lighter model executes")));
			const pill = dom.append(toggleButton, dom.$('span.ai-chat-dual-pill', undefined, isDualModel ? localize('aiChat.on', "On") : localize('aiChat.off', "Off")));
			pill.setAttribute('aria-hidden', 'true');
			this.menuOptions.get(this.modelMenu)!.push(toggleButton);
			this.modelMenuDisposables.add(dom.addDisposableListener(toggleButton, dom.EventType.CLICK, () => {
				void this.toggleDualModel(!isDualModel);
			}));

			teamToggleButton = dom.append(dualSection, dom.$('button.ai-chat-dual-toggle.ai-chat-team-toggle', {
				type: 'button',
				role: 'switch',
				'aria-checked': String(isTeamEnabled),
			})) as HTMLButtonElement;
			teamToggleButton.classList.toggle('active', isTeamEnabled);
			const teamIcon = dom.append(teamToggleButton, dom.$('span.ai-chat-menu-icon', { 'aria-hidden': 'true' }));
			teamIcon.classList.add(...ThemeIcon.asClassNameArray(Codicon.organization));
			const teamCopy = dom.append(teamToggleButton, dom.$('span.ai-chat-menu-copy'));
			dom.append(teamCopy, dom.$('span.ai-chat-menu-label', undefined, localize('aiChat.teamModeToggle', "Agent Team (Meri + Squad)")));
			dom.append(teamCopy, dom.$('span.ai-chat-menu-description', undefined, localize('aiChat.teamModeToggleHint', "Opt-in · Meri delegates to Scout, Builder & Verifier")));
			const teamPill = dom.append(teamToggleButton, dom.$('span.ai-chat-dual-pill', undefined, isTeamEnabled ? localize('aiChat.on', "On") : localize('aiChat.off', "Off")));
			teamPill.setAttribute('aria-hidden', 'true');
			this.menuOptions.get(this.modelMenu)!.push(teamToggleButton);
			this.modelMenuDisposables.add(dom.addDisposableListener(teamToggleButton, dom.EventType.CLICK, () => {
				void this.toggleTeamMode(!isTeamEnabled);
			}));

			if (isDualModel) {
				const roleTabs = dom.append(dualSection, dom.$('.ai-chat-role-tabs', { role: 'tablist', 'aria-label': localize('aiChat.dualModelRoles', "Select model role") }));
				const makeRoleTab = (role: 'planner' | 'worker', title: string, icon: ThemeIcon, activeConn: IAIChatConnection) => {
					const selected = this.modelRoleTab === role;
					const tab = dom.append(roleTabs, dom.$('button.ai-chat-role-tab', {
						type: 'button',
						role: 'tab',
						'aria-selected': String(selected),
						'data-role': role,
					})) as HTMLButtonElement;
					tab.classList.toggle('active', selected);
					const head = dom.append(tab, dom.$('span.ai-chat-role-tab-head'));
					const glyph = dom.append(head, dom.$('span.ai-chat-role-tab-icon', { 'aria-hidden': 'true' }));
					glyph.classList.add(...ThemeIcon.asClassNameArray(icon));
					dom.append(head, dom.$('span.ai-chat-role-tab-title', undefined, title));
					const modelName = activeConn.model ? this.connectionDisplayName(activeConn) : localize('aiChat.unsetModel', "Select…");
					dom.append(tab, dom.$('span.ai-chat-role-tab-model', { title: modelName }, modelName));
					this.menuOptions.get(this.modelMenu)!.push(tab);
					this.modelMenuDisposables.add(dom.addDisposableListener(tab, dom.EventType.CLICK, () => {
						if (this.modelRoleTab === role) { return; }
						this.modelRoleTab = role;
						this.renderModelMenuContents(role === 'planner' ? 'plannerTab' : 'workerTab');
					}));
					return tab;
				};
				plannerTabButton = makeRoleTab('planner', localize('aiChat.plannerRole', "Planner"), Codicon.lightbulb, plannerConn);
				workerTabButton = makeRoleTab('worker', localize('aiChat.workerRole', "Worker"), Codicon.tools, workerConn);
			}
			dom.append(this.modelMenu, dom.$('.ai-chat-menu-separator'));
		}

		const activeTargetConn = isDualModel
			? (this.modelRoleTab === 'planner' ? plannerConn : workerConn)
			: current;

		let selectedOptionToFocus: HTMLButtonElement | undefined;
		for (const [index, connection] of connections.entries()) {
			const baseDesc = connection.application === 'opencode' ? `${connection.providerID} · OpenCode` : connection.endpoint;
			const roleTags: string[] = [];
			if (isDualModel) {
				if (connectionsMatch(connection, plannerConn)) { roleTags.push(localize('aiChat.plannerBadge', "Planner")); }
				if (connectionsMatch(connection, workerConn)) { roleTags.push(localize('aiChat.workerBadge', "Worker")); }
			}
			const description = roleTags.length ? `${roleTags.join(' + ')} · ${baseDesc}` : baseDesc;
			const option = this.addMenuOption(this.modelMenu, connection.label || connection.model, description, Codicon.hubot, String(index), () => {
				if (isDualModel) {
					void this.selectRoleModel(this.modelRoleTab, connection, String(index));
				} else {
					void this.selectModel(connection);
				}
			}, this.modelMenuDisposables, isDualModel);
			const selected = connectionsMatch(connection, activeTargetConn);
			option.classList.toggle('checked', selected);
			option.setAttribute('aria-checked', String(selected));
			if (focusTarget === String(index)) { selectedOptionToFocus = option; }
		}

		this.addMenuOption(this.modelMenu, localize('aiChat.connectApp', "Connect an App…"), localize('aiChat.connectAppHint', "Use models from OpenCode, Ollama, or LM Studio"), Codicon.plug, undefined, () => { void this.connectApplication(); }, this.modelMenuDisposables);
		this.addMenuOption(this.modelMenu, localize('aiChat.addModel', "Connect Another Model…"), localize('aiChat.addModelHint', "Add your provider, endpoint, and model"), Codicon.add, undefined, () => this.toggleConnection(true), this.modelMenuDisposables);
		this.addMenuOption(this.modelMenu, localize('aiChat.settings', "Model Settings"), localize('aiChat.settingsHint', "Configure the model connection"), Codicon.settingsGear, undefined, () => this.toggleConnection(true), this.modelMenuDisposables);

		if (!this.modelMenu.hidden) {
			this.positionMenu(this.modelMenu);
			if (focusTarget === 'toggle') { toggleButton?.focus(); }
			else if (focusTarget === 'teamToggle') { teamToggleButton?.focus(); }
			else if (focusTarget === 'plannerTab') { plannerTabButton?.focus(); }
			else if (focusTarget === 'workerTab') { workerTabButton?.focus(); }
			else if (selectedOptionToFocus) { selectedOptionToFocus.focus(); }
		}
	}

	private async toggleDualModel(enabled: boolean): Promise<void> {
		if (this.request.value) { return; }
		try {
			await this.chatService.setDualModelEnabled(enabled);
		} catch (error) { this.showError(error); }
		finally {
			this.updateControls();
			if (!this.modelMenu.hidden) {
				this.renderModelMenuContents('toggle');
			}
		}
	}

	private async toggleTeamMode(enabled: boolean): Promise<void> {
		if (this.request.value) { return; }
		if (enabled && this.chatService.activeSession.mode !== 'agent') {
			this.setMode('agent');
		}
		try {
			await this.chatService.setTeamEnabled(enabled);
		} catch (error) { this.showError(error); }
		finally {
			this.updateControls();
			this.renderContextPanel();
			if (!this.agentMenu.hidden) {
				this.renderAgentMenuOptions();
			}
			if (!this.modelMenu.hidden) {
				this.renderModelMenuContents('teamToggle');
			}
		}
	}

	private async selectRoleModel(role: 'planner' | 'worker', connection: IAIChatConnection, optionKey: string): Promise<void> {
		if (this.request.value) { return; }
		try {
			await this.chatService.selectRoleConnection(role, connection);
			this.chatService.saveSession();
		} catch (error) { this.showError(error); }
		finally {
			this.updateControls();
			if (!this.modelMenu.hidden) {
				this.renderModelMenuContents(optionKey);
			}
		}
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
			if (this.chatService.activeSession.mode === 'agent' && this.chatService.dualModelEnabled) {
				if (!this.chatService.connection.model) {
					await this.chatService.selectConnection(model.connection);
				}
				await this.chatService.selectRoleConnection(this.modelRoleTab, model.connection);
				this.chatService.saveSession();
			} else {
				await this.chatService.selectConnection(model.connection);
				this.chatService.activeSession.model = model.connection.model;
				this.chatService.saveSession();
			}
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
		this.setConnectionFeedback(localize('aiChat.testingStatus', "Testing model connection…"));
		this.error.hidden = true;
		try {
			await this.chatService.testConnection(this.readConnection(), this.keyInput.value, source.token, this.workspaceDirectory);
			const okText = localize('aiChat.testSuccess', "Model connection is working");
			this.status.textContent = okText;
			this.setConnectionFeedback(okText);
		} catch (error) {
			if (!source.token.isCancellationRequested) { this.showError(error); }
			this.status.textContent = localize('aiChat.testEnded', "Connection test ended");
			if (source.token.isCancellationRequested) {
				this.setConnectionFeedback(localize('aiChat.testEnded', "Connection test ended"));
			}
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
		return stripAIChatToolBlocks(content);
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
			...(view.plannerModel ? { plannerModel: view.plannerModel } : {}),
			...(view.workerModel ? { workerModel: view.workerModel } : {}),
			...(view.plan ? { plan: view.plan } : {}),
			...(view.checklist.length ? { checklist: view.checklist.map(item => ({ ...item })) } : {}),
			...(view.teamEnabled ? { teamEnabled: true } : {}),
			...(view.teamTasks.length ? {
				teamTasks: view.teamTasks.map(task => ({
					...task,
					...(task.scopePaths ? { scopePaths: [...task.scopePaths] } : {}),
				})),
			} : {}),
			...(view.questions.length ? {
				questions: view.questions.map(item => ({
					...item,
					questions: item.questions.map(q => ({ ...q, options: q.options.map(opt => ({ ...opt })) })),
					...(item.answers ? { answers: item.answers.map(ans => ({ ...ans, selectedOptions: [...ans.selectedOptions] })) } : {}),
				})),
			} : {}),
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
		this.contextPanel = dom.append(parent, dom.$('.ai-chat-context-panel.ai-chat-context-modal.ai-chat-modal', {
			role: 'dialog',
			'aria-modal': 'true',
			tabindex: '-1',
			'aria-label': localize('aiChat.sessionContextTitle', "Session context and token usage"),
		}));
		this.contextPanel.hidden = true;
		this._register(dom.addDisposableListener(this.contextPanel, dom.EventType.KEY_DOWN, event => {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.toggleContextPanel(false);
				this.tokenPill.focus();
			}
		}));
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
			this.syncModalBackdrop();
			this.contextPanel.focus();
			return;
		}
		this.syncModalBackdrop();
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
		let providerName = connection.model ? (connection.providerID || connection.application || '') : '';
		if (connection.model && !providerName && connection.endpoint) {
			try { providerName = new URL(connection.endpoint).hostname; } catch { providerName = connection.endpoint; }
		}
		const grid = dom.append(this.contextBody, dom.$('.ai-chat-context-grid'));
		const addStat = (label: string, value: string, dir: 'auto' | 'ltr' = 'ltr', wide = false) => {
			const cell = dom.append(grid, dom.$(wide ? '.ai-chat-context-stat.ai-chat-context-stat-wide' : '.ai-chat-context-stat'));
			dom.append(cell, dom.$('span.ai-chat-context-stat-label', undefined, label));
			dom.append(cell, dom.$('strong.ai-chat-context-stat-value', { dir, title: value }, value));
		};
		addStat(localize('aiChat.ctxSession', "Session"), session.title, 'auto', true);
		addStat(localize('aiChat.ctxMessages', "Messages"), String(stats.userMessages + stats.assistantMessages));
		if (session.mode === 'agent') {
			addStat(localize('aiChat.ctxTeamMode', "Agent Team"), this.chatService.teamEnabled ? localize('aiChat.ctxTeamOn', "On ({0} lead + squad)", DEFAULT_AI_CHAT_AGENT.name) : localize('aiChat.off', "Off"));
		}
		if (session.mode === 'agent' && this.chatService.dualModelEnabled) {
			addStat(localize('aiChat.ctxPlannerModel', "Planner Model"), this.connectionDisplayName(this.chatService.plannerConnection) || '—');
			addStat(localize('aiChat.ctxWorkerModel', "Worker Model"), this.connectionDisplayName(this.chatService.workerConnection) || '—');
		} else {
			addStat(localize('aiChat.ctxProvider', "Provider"), providerName || '—');
			addStat(localize('aiChat.ctxModel', "Model"), session.model || connection.model || '—');
		}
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

		const teamTasks = turns.flatMap(turn => turn.teamTasks || []);
		if (teamTasks.length) {
			dom.append(this.contextBody, dom.$('h4.ai-chat-context-turns-title', undefined, localize('aiChat.ctxTeamTasksTitle', "Agent Team subtasks")));
			const teamList = dom.append(this.contextBody, dom.$('.ai-chat-context-turns'));
			for (const task of teamTasks) {
				const row = dom.append(teamList, dom.$('.ai-chat-context-turn'));
				const left = dom.append(row, dom.$('.ai-chat-context-turn-meta'));
				dom.append(left, dom.$('span.ai-chat-context-turn-role', undefined, task.agentName));
				dom.append(left, dom.$('span', { dir: 'auto', title: task.title }, task.title));
				if (task.model) { dom.append(left, dom.$('span', { dir: 'ltr' }, task.model)); }
				const rightParts: string[] = [task.state];
				if (task.toolCount) { rightParts.push(`${task.toolCount} tools`); }
				if (task.editCount) { rightParts.push(`${task.editCount} edits`); }
				if (task.durationMs) { rightParts.push(this.formatDuration(task.durationMs)); }
				dom.append(row, dom.$('.ai-chat-context-turn-usage', { dir: 'ltr' }, rightParts.join(' · ')));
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
			if (event.agentId) { existing.agentId = event.agentId; }
			if (event.agentName) { existing.agentName = event.agentName; }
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
				...(event.agentId ? { agentId: event.agentId } : {}),
				...(event.agentName ? { agentName: event.agentName } : {}),
			});
		}
		if (!view.hasManualToggle) { view.expanded = true; }
		this.renderActivityDetails(view);
		this.updateActivityHeader(view);
		if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
	}

	private updateActivityHeader(view: IResponseView): void {
		const hasThinkingText = Boolean(view.thinking.trim()) || Boolean(!view.running && view.usage?.reasoning && view.usage.reasoning > 0);
		const hasPlanText = Boolean(view.plan.trim());
		const hasDetails = hasThinkingText || hasPlanText || view.steps.length > 0;
		const visible = Boolean(view.running || hasDetails || view.thinkingMs > 0 || view.durationMs > 0 || view.usage);
		view.activity.hidden = !visible;
		if (!visible) { return; }

		const elapsed = view.running && view.startedAt ? Math.max(0, Date.now() - view.startedAt) : view.durationMs;
		const hasQuestionWaiting = view.steps.some(step => step.state === 'waiting' && step.tool === 'ask_question');
		const hasWaiting = view.steps.some(step => step.state === 'waiting' && step.tool !== 'ask_question');
		const hasRunningStep = view.steps.some(step => step.state === 'running' && step.tool !== 'plan');
		const isPlanningPhase = Boolean(view.running && view.phase === 'planning' && !hasRunningStep);
		const hasFailure = view.steps.some(step => step.state === 'error' || step.state === 'denied');
		const toolSteps = view.steps.filter(step => step.tool !== 'plan');
		const icon = view.running
			? Codicon.loading
			: hasFailure ? Codicon.warning : view.steps.length || hasPlanText || view.checklist.length ? Codicon.check : Codicon.lightbulb;
		view.activityStatusIcon.className = `ai-chat-activity-status ${ThemeIcon.asClassName(icon)}${view.running ? ' codicon-modifier-spin' : ''}`;

		if (view.running) {
			view.activityPrimary.textContent = hasQuestionWaiting
				? localize('aiChat.activityWaitingAnswer', "Waiting for your answer · {0}", this.formatDuration(elapsed))
				: hasWaiting
					? localize('aiChat.activityWaiting', "Waiting for approval · {0}", this.formatDuration(elapsed))
					: isPlanningPhase
						? localize('aiChat.activityPlanning', "Planning · {0}", this.formatDuration(elapsed))
						: hasRunningStep
							? localize('aiChat.activityWorking', "Working · {0}", this.formatDuration(elapsed))
							: view.thinkingActive || !this.stripToolBlocks(view.content).trim()
								? localize('aiChat.activityThinking', "Thinking · {0}", this.formatDuration(elapsed))
								: localize('aiChat.activityResponding', "Responding · {0}", this.formatDuration(elapsed));
		} else if (toolSteps.length > 0 && !(view.plannerModel && view.workerModel)) {
			view.activityPrimary.textContent = localize('aiChat.workedFor', "Worked for {0}", this.formatDuration(elapsed));
		} else {
			const thoughtMs = view.thinkingMs || elapsed;
			view.activityPrimary.textContent = view.plannerModel && view.workerModel
				? localize('aiChat.plannedAndExecuted', "Planned & executed · {0}", this.formatDuration(elapsed))
				: localize('aiChat.thoughtFor', "Thought for {0}", this.formatDuration(thoughtMs));
		}

		const meta: string[] = [];
		const thoughtDuration = view.thinkingMs || elapsed;
		if (!view.running && elapsed > thoughtDuration + 400 && !(view.plannerModel && view.workerModel) && toolSteps.length === 0) {
			meta.push(localize('aiChat.totalDuration', "Total {0}", this.formatDuration(elapsed)));
		}
		if (view.plannerModel && view.workerModel) {
			meta.push(`${view.plannerModel} → ${view.workerModel}`);
		}
		if (toolSteps.length) {
			const seenNames: string[] = [];
			for (const step of toolSteps) {
				const shortName = this.shortToolName(step.tool);
				if (!seenNames.includes(shortName)) { seenNames.push(shortName); }
			}
			const toolSummaryNames = seenNames.slice(0, 4).join(', ');
			meta.push(!view.running
				? (toolSteps.length === 1
					? localize('aiChat.usedOneTool', "Used 1 tool ({0})", toolSummaryNames)
					: localize('aiChat.usedManyTools', "Used {0} tools ({1})", toolSteps.length, toolSummaryNames))
				: (toolSteps.length === 1
					? localize('aiChat.oneStep', "1 step")
					: localize('aiChat.manySteps', "{0} steps", toolSteps.length)));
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

	private renderTeamCard(view: IResponseView): void {
		view.teamDisposables.clear();
		dom.clearNode(view.teamList);
		if (!view.teamTasks.length) {
			view.teamCard.hidden = true;
			return;
		}
		view.teamCard.hidden = false;
		for (const task of view.teamTasks) {
			const effectiveState = !view.running && (task.state === 'running' || task.state === 'queued' || task.state === 'waiting')
				? 'cancelled'
				: task.state;
			const row = dom.append(view.teamList, dom.$('.ai-chat-team-task', { role: 'listitem', 'data-state': effectiveState }));
			const member = this.chatService.resolveAgent(task.agentId);
			const mascotHost = dom.append(row, dom.$('span.ai-chat-team-mascot', { 'aria-hidden': 'true' }));
			const mascotState: AIChatMascotState = effectiveState === 'running' || effectiveState === 'waiting'
				? 'working'
				: 'idle';
			const mini = view.teamDisposables.add(createAIChatMascot({ agent: member, size: 18, state: mascotState, shadow: false }));
			mascotHost.appendChild(mini.element);

			const copy = dom.append(row, dom.$('.ai-chat-team-copy'));
			const top = dom.append(copy, dom.$('.ai-chat-team-top'));
			const nameBadge = dom.append(top, dom.$('span.ai-chat-team-agent', { dir: 'auto' }, task.agentName || member.name));
			nameBadge.style.background = `color-mix(in srgb, ${getAIChatMascotColor(member.color).hex} 18%, transparent)`;
			dom.append(top, dom.$('span.ai-chat-team-mode', undefined, task.mode === 'read' ? localize('aiChat.teamModeRead', "read") : localize('aiChat.teamModeEdit', "edit")));
			dom.append(top, dom.$('span.ai-chat-team-task-title', { dir: 'auto', title: task.title }, task.title));
			if (task.model) {
				dom.append(top, dom.$('code.ai-chat-team-model', { dir: 'ltr', title: task.model }, task.model));
			}
			const subParts: string[] = [];
			if (task.scopePaths?.length) {
				subParts.push(task.scopePaths.join(', '));
			}
			if (task.detail) {
				subParts.push(task.detail);
			}
			if (subParts.length) {
				const subText = subParts.join(' · ');
				dom.append(copy, dom.$('.ai-chat-team-sub', { dir: 'auto', title: subText }, subText));
			}

			const statusEl = dom.append(row, dom.$('span.ai-chat-team-status'));
			const statusIcon = dom.append(statusEl, dom.$('span.ai-chat-team-status-icon', { 'aria-hidden': 'true' }));
			const icon = effectiveState === 'running'
				? Codicon.loading
				: effectiveState === 'waiting'
					? Codicon.shield
					: effectiveState === 'done'
						? Codicon.pass
						: effectiveState === 'error'
							? Codicon.error
							: effectiveState === 'cancelled'
								? Codicon.circleSlash
								: Codicon.clock;
			statusIcon.classList.add(...ThemeIcon.asClassNameArray(icon));
			if (effectiveState === 'running') {
				statusIcon.classList.add('codicon-modifier-spin');
			}
			const statusLabel = effectiveState === 'queued'
				? localize('aiChat.teamQueued', "Queued")
				: effectiveState === 'running'
					? localize('aiChat.teamRunning', "Running")
					: effectiveState === 'waiting'
						? localize('aiChat.teamWaiting', "Waiting")
						: effectiveState === 'error'
							? localize('aiChat.teamError', "Failed")
							: effectiveState === 'cancelled'
								? localize('aiChat.teamStopped', "Stopped")
								: task.durationMs !== undefined
									? this.formatDuration(task.durationMs)
									: localize('aiChat.teamDone', "Done");
			dom.append(statusEl, dom.$('span', undefined, statusLabel));
		}
	}

	private renderChecklist(view: IResponseView): void {
		dom.clearNode(view.checklistList);
		if (!view.checklist.length) {
			view.checklistCard.hidden = true;
		} else {
			view.checklistCard.hidden = false;
			for (const item of view.checklist) {
				const status = !view.running && item.status === 'in_progress' ? 'pending' : item.status;
				const row = dom.append(view.checklistList, dom.$('.ai-chat-checklist-item', { role: 'listitem', 'data-status': status }));
				const indicator = dom.append(row, dom.$('span.ai-chat-checklist-indicator', { 'aria-hidden': 'true' }));
				if (status === 'in_progress') {
					const dots = dom.append(indicator, dom.$('span.ai-chat-checklist-dots'));
					for (let i = 0; i < 4; i++) {
						dom.append(dots, dom.$('span.ai-chat-checklist-dot'));
					}
				} else if (status === 'done') {
					indicator.classList.add(...ThemeIcon.asClassNameArray(Codicon.pass));
				} else if (status === 'failed') {
					indicator.classList.add(...ThemeIcon.asClassNameArray(Codicon.error));
				} else if (status === 'skipped') {
					indicator.classList.add(...ThemeIcon.asClassNameArray(Codicon.circleSlash));
				} else {
					indicator.classList.add(...ThemeIcon.asClassNameArray(Codicon.circleLargeOutline));
				}
				dom.append(row, dom.$('span.ai-chat-checklist-title', { dir: 'auto' }, item.title));
			}
		}

		const showWorking = Boolean(view.running && (view.checklist.length > 0 || view.phase || view.steps.some(step => step.state === 'running') || view.teamTasks.some(task => task.state === 'running' || task.state === 'waiting')));
		view.workingLine.hidden = !showWorking;
		dom.clearNode(view.workingLine);
		if (showWorking) {
			dom.append(view.workingLine, dom.$('span.ai-chat-working-pulse', undefined, localize('aiChat.workingStatus', "Working")));
		}
	}

	private renderQuestionPrompts(view: IResponseView): void {
		view.questionDisposables.clear();
		dom.clearNode(view.questionsHost);
		if (!view.questions.length) {
			view.questionsHost.hidden = true;
			return;
		}
		view.questionsHost.hidden = false;

		for (const prompt of view.questions) {
			const card = dom.append(view.questionsHost, dom.$('.ai-chat-question-card', { 'data-status': prompt.status }));
			const cardHeader = dom.append(card, dom.$('.ai-chat-question-header'));
			const titleWrap = dom.append(cardHeader, dom.$('.ai-chat-question-title-wrap'));
			const icon = dom.append(titleWrap, dom.$('span.ai-chat-question-icon', { 'aria-hidden': 'true' }));
			icon.classList.add(...ThemeIcon.asClassNameArray(Codicon.comment));
			const defaultTitle = prompt.questions.length > 1
				? localize('aiChat.quickQuestionsPlural', "Quick questions")
				: localize('aiChat.quickQuestionSingular', "Clarifying question");
			dom.append(titleWrap, dom.$('span.ai-chat-question-card-title', { dir: 'auto' }, prompt.title || defaultTitle));

			const resolver = prompt.status === 'pending' ? view.pendingQuestions.get(prompt.id) : undefined;
			if (resolver) {
				if (prompt.questions.length > 1) {
					dom.append(cardHeader, dom.$('span.ai-chat-question-badge', undefined, localize('aiChat.questionCountBadge', "{0} questions", prompt.questions.length)));
				}
				const form = dom.append(card, dom.$('.ai-chat-question-form'));
				const states: {
					item: IAIChatQuestionPrompt['questions'][number];
					selected: Set<string>;
					customActive: boolean;
					customValue: string;
					optionButtons: Map<string, HTMLButtonElement>;
					customRow: HTMLElement;
					customToggle: HTMLButtonElement;
					customInput: HTMLInputElement;
				}[] = [];

				const actionsRow = dom.$('.ai-chat-question-actions');
				const isReady = () => states.every(state => state.selected.size > 0 || (state.customActive && state.customValue.trim().length > 0));
				const buildAnswers = (): IAIChatQuestionAnswer[] => states.map(state => ({
					questionId: state.item.id,
					question: state.item.question,
					selectedOptions: [...state.selected],
					...(state.customActive && state.customValue.trim() ? { customAnswer: state.customValue.trim() } : {}),
				}));
				const submitAnswers = () => {
					if (!isReady()) { return; }
					resolver('answered', buildAnswers());
				};
				this.button(actionsRow, localize('aiChat.questionSkip', "Skip"), undefined, () => resolver('skipped'), false, view.questionDisposables);
				const submitButton = this.button(actionsRow, localize('aiChat.questionSubmit', "Submit Answer"), Codicon.check, submitAnswers, false, view.questionDisposables);
				submitButton.classList.add('ai-chat-primary');
				const syncCard = () => {
					for (const state of states) {
						for (const [label, btn] of state.optionButtons) {
							const active = state.selected.has(label);
							btn.classList.toggle('selected', active);
							btn.setAttribute('aria-checked', String(active));
						}
						const hasCustom = state.customActive;
						state.customRow.classList.toggle('selected', hasCustom);
						state.customToggle.setAttribute('aria-checked', String(hasCustom));
					}
					submitButton.disabled = !isReady();
				};

				for (const [index, q] of prompt.questions.entries()) {
					const block = dom.append(form, dom.$('.ai-chat-question-item'));
					const promptRow = dom.append(block, dom.$('.ai-chat-question-prompt-row'));
					const promptLabel = prompt.questions.length > 1 ? `${index + 1}. ${q.question}` : q.question;
					dom.append(promptRow, dom.$('.ai-chat-question-prompt', { dir: 'auto' }, promptLabel));
					if (q.multiSelect) {
						dom.append(promptRow, dom.$('span.ai-chat-question-hint', undefined, localize('aiChat.multiSelectHint', "Select one or more")));
					}

					const optionButtons = new Map<string, HTMLButtonElement>();
					const optionsList = dom.append(block, dom.$('.ai-chat-question-options', {
						role: q.multiSelect ? 'group' : 'radiogroup',
						'aria-label': q.question,
					}));
					const indicatorClass = q.multiSelect ? 'square' : 'round';

					const stateEntry = {
						item: q,
						selected: new Set<string>(),
						customActive: false,
						customValue: '',
						optionButtons,
						customRow: undefined! as HTMLElement,
						customToggle: undefined! as HTMLButtonElement,
						customInput: undefined! as HTMLInputElement,
					};

					for (const opt of q.options) {
						const optionBtn = dom.append(optionsList, dom.$('button.ai-chat-question-option', {
							type: 'button',
							role: q.multiSelect ? 'checkbox' : 'radio',
							'aria-checked': 'false',
							'data-recommended': opt.recommended ? 'true' : 'false',
						})) as HTMLButtonElement;
						const indicator = dom.append(optionBtn, dom.$(`span.ai-chat-question-check.${indicatorClass}`, { 'aria-hidden': 'true' }));
						const checkGlyph = dom.append(indicator, dom.$('span'));
						checkGlyph.classList.add(...ThemeIcon.asClassNameArray(Codicon.check));

						const body = dom.append(optionBtn, dom.$('span.ai-chat-question-option-body'));
						const topLine = dom.append(body, dom.$('span.ai-chat-question-option-top'));
						dom.append(topLine, dom.$('span.ai-chat-question-option-label', { dir: 'auto' }, opt.label));
						if (opt.recommended) {
							const recBadge = dom.append(topLine, dom.$('span.ai-chat-question-recommended'));
							const recIcon = dom.append(recBadge, dom.$('span', { 'aria-hidden': 'true' }));
							recIcon.classList.add(...ThemeIcon.asClassNameArray(Codicon.lightbulb));
							dom.append(recBadge, dom.$('span', undefined, localize('aiChat.recommendedBadge', "Recommended")));
						}
						if (opt.description) {
							dom.append(body, dom.$('span.ai-chat-question-option-desc', { dir: 'auto' }, opt.description));
						}
						optionButtons.set(opt.label, optionBtn);
						view.questionDisposables.add(dom.addDisposableListener(optionBtn, dom.EventType.CLICK, () => {
							if (q.multiSelect) {
								if (stateEntry.selected.has(opt.label)) {
									stateEntry.selected.delete(opt.label);
								} else {
									stateEntry.selected.add(opt.label);
								}
							} else {
								stateEntry.selected.clear();
								stateEntry.selected.add(opt.label);
								stateEntry.customActive = false;
							}
							syncCard();
						}));
					}

					const customRow = dom.append(optionsList, dom.$('.ai-chat-question-option.ai-chat-question-custom', {
						'data-recommended': 'false',
					}));
					const customToggle = dom.append(customRow, dom.$('button.ai-chat-question-custom-toggle', {
						type: 'button',
						role: q.multiSelect ? 'checkbox' : 'radio',
						'aria-checked': 'false',
						'aria-label': localize('aiChat.customOptionAria', "Custom answer"),
					})) as HTMLButtonElement;
					const customIndicator = dom.append(customToggle, dom.$(`span.ai-chat-question-check.${indicatorClass}`, { 'aria-hidden': 'true' }));
					const customGlyph = dom.append(customIndicator, dom.$('span'));
					customGlyph.classList.add(...ThemeIcon.asClassNameArray(Codicon.check));
					const customInput = dom.append(customRow, dom.$('input.ai-chat-question-custom-input', {
						type: 'text',
						dir: 'auto',
						placeholder: localize('aiChat.customOptionPlaceholder', "Other — type your own answer…"),
					})) as HTMLInputElement;

					stateEntry.customRow = customRow;
					stateEntry.customToggle = customToggle;
					stateEntry.customInput = customInput;

					const activateCustom = () => {
						if (q.multiSelect) {
							stateEntry.customActive = true;
						} else {
							stateEntry.selected.clear();
							stateEntry.customActive = true;
						}
						customInput.focus();
						syncCard();
					};
					view.questionDisposables.add(dom.addDisposableListener(customToggle, dom.EventType.CLICK, e => {
						e.stopPropagation();
						if (q.multiSelect && stateEntry.customActive && !stateEntry.customValue.trim()) {
							stateEntry.customActive = false;
							syncCard();
						} else {
							activateCustom();
						}
					}));
					view.questionDisposables.add(dom.addDisposableListener(customRow, dom.EventType.CLICK, () => {
						activateCustom();
					}));
					view.questionDisposables.add(dom.addDisposableListener(customInput, dom.EventType.INPUT, () => {
						stateEntry.customValue = customInput.value;
						if (customInput.value.trim()) {
							stateEntry.customActive = true;
							if (!q.multiSelect) { stateEntry.selected.clear(); }
						} else if (q.multiSelect) {
							stateEntry.customActive = false;
						}
						syncCard();
					}));
					view.questionDisposables.add(dom.addDisposableListener(customInput, dom.EventType.KEY_DOWN, event => {
						if (event.key === 'Enter' && !event.shiftKey) {
							event.preventDefault();
							if (isReady()) {
								submitAnswers();
							} else {
								const nextState = states[index + 1];
								nextState?.customInput.focus();
							}
						}
					}));

					states.push(stateEntry);
				}

				form.appendChild(actionsRow);
				syncCard();
			} else {
				const statusLabel = prompt.status === 'answered'
					? localize('aiChat.questionAnsweredBadge', "Answered")
					: prompt.status === 'skipped'
						? localize('aiChat.questionSkippedBadge', "Skipped")
						: localize('aiChat.questionCancelledBadge', "Cancelled");
				dom.append(cardHeader, dom.$('span.ai-chat-question-badge', undefined, statusLabel));
				const summaryList = dom.append(card, dom.$('.ai-chat-question-summary'));
				for (const q of prompt.questions) {
					const answer = prompt.answers?.find(item => item.questionId === q.id);
					const row = dom.append(summaryList, dom.$('.ai-chat-question-summary-row'));
					dom.append(row, dom.$('span.ai-chat-question-summary-q', { dir: 'auto' }, q.question));
					const values = [
						...(answer?.selectedOptions || []).map(opt => {
							const isRec = q.options.some(o => o.label === opt && o.recommended);
							return isRec ? `${opt} · ${localize('aiChat.recommendedBadge', "Recommended")}` : opt;
						}),
						...(answer?.customAnswer ? [answer.customAnswer] : []),
					];
					dom.append(row, dom.$('span.ai-chat-question-summary-a', { dir: 'auto' }, values.length ? values.join(', ') : statusLabel));
				}
			}
		}
	}

	private renderActivityTextDetails(view: IResponseView): void {
		const showThinkingNote = !view.thinking.trim() && !view.running && Boolean(view.usage?.reasoning && view.usage.reasoning > 0);
		view.thinkingBlock.hidden = !view.thinking.trim() && !showThinkingNote;
		view.thinkingBody.textContent = view.thinking.trim()
			? view.thinking
			: showThinkingNote
				? localize('aiChat.hiddenReasoningNote', "{0} reasoning tokens (provider returned summary count only).", this.formatCount(view.usage!.reasoning!))
				: '';

		const planText = view.plan.trim();
		view.planBlock.hidden = !planText;
		view.planBody.textContent = planText ? view.plan : '';
	}

	private renderActivityDetails(view: IResponseView): void {
		this.renderActivityTextDetails(view);

		dom.clearNode(view.stepsList);
		view.stepsList.hidden = !view.steps.length;
		for (const step of view.steps) {
			const item = dom.append(view.stepsList, dom.$('.ai-chat-step', { 'data-state': step.state }));
			const row = dom.append(item, dom.$('.ai-chat-step-row'));
			const glyph = dom.append(row, dom.$('span.ai-chat-step-icon', { 'aria-hidden': 'true' }));
			glyph.classList.add(...ThemeIcon.asClassNameArray(this.stepIcon(step.tool, step.state)));
			if (step.state === 'running') { glyph.classList.add('codicon-modifier-spin'); }
			if (step.agentName) {
				const agentBadge = dom.append(row, dom.$('span.ai-chat-step-agent', { dir: 'auto' }, step.agentName));
				if (step.agentId) {
					const actor = this.chatService.agents.find(candidate => candidate.id === step.agentId);
					if (actor) {
						agentBadge.style.background = `color-mix(in srgb, ${getAIChatMascotColor(actor.color).hex} 18%, transparent)`;
					}
				}
			}
			dom.append(row, dom.$('span.ai-chat-step-label', undefined, this.stepLabel(step.tool)));
			const targetText = step.query ? `"${step.query}" · ${step.path || '.'}` : (step.path || '.');
			dom.append(row, dom.$('span.ai-chat-step-path', { dir: 'ltr', title: targetText }, targetText));
			const statusText = step.state === 'waiting'
				? (step.tool === 'ask_question'
					? localize('aiChat.stepWaitingAnswer', "Answer needed")
					: localize('aiChat.stepWaiting', "Approval needed"))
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
			case 'plan': return Codicon.lightbulb;
			case 'plan_tasks': return Codicon.checklist;
			case 'delegate_tasks': return Codicon.organization;
			case 'ask_question': return Codicon.comment;
			case 'open_preview': return Codicon.globe;
			case 'list_files': return Codicon.folderOpened;
			case 'search_text': return Codicon.search;
			case 'read_file': return Codicon.file;
			case 'diagnostics': return Codicon.warning;
			case 'write_file':
			case 'create_file': return Codicon.newFile;
			case 'propose_edit': return Codicon.diff;
			case 'delete_file': return Codicon.trash;
			case 'rename_file': return Codicon.edit;
			case 'run_command': return Codicon.terminal;
			default: return Codicon.tools;
		}
	}

	private stepLabel(tool: string): string {
		switch (tool) {
			case 'plan': return localize('aiChat.stepPlan', "Plan");
			case 'plan_tasks': return localize('aiChat.stepPlanTasks', "Plan tasks");
			case 'delegate_tasks': return localize('aiChat.stepDelegateTasks', "Delegate tasks");
			case 'ask_question': return localize('aiChat.stepAskQuestion', "Ask user");
			case 'open_preview': return localize('aiChat.stepOpenPreview', "Open preview");
			case 'list_files': return localize('aiChat.stepListFiles', "List files");
			case 'search_text': return localize('aiChat.stepSearchText', "Search text");
			case 'read_file': return localize('aiChat.stepReadFile', "Read file");
			case 'diagnostics': return localize('aiChat.stepDiagnostics', "Diagnostics");
			case 'write_file':
			case 'create_file': return localize('aiChat.stepWriteFile', "Write file");
			case 'propose_edit': return localize('aiChat.stepEditFile', "Edit file");
			case 'delete_file': return localize('aiChat.stepDeleteFile', "Delete file");
			case 'rename_file': return localize('aiChat.stepRenameFile', "Rename file");
			case 'run_command': return localize('aiChat.stepRunCommand', "Run command");
			default: return tool;
		}
	}

	private shortToolName(tool: string): string {
		switch (tool) {
			case 'plan_tasks': return localize('aiChat.shortPlan', "Plan");
			case 'delegate_tasks': return localize('aiChat.shortDelegate', "Team");
			case 'ask_question': return localize('aiChat.shortAskQuestion', "Question");
			case 'open_preview': return localize('aiChat.shortPreview', "Preview");
			case 'list_files': return localize('aiChat.shortList', "List");
			case 'search_text': return localize('aiChat.shortSearch', "Search");
			case 'read_file': return localize('aiChat.shortRead', "Read");
			case 'diagnostics': return localize('aiChat.shortDiagnostics', "Diagnostics");
			case 'write_file':
			case 'create_file': return localize('aiChat.shortWrite', "Write");
			case 'propose_edit': return localize('aiChat.shortEdit', "Edit");
			case 'delete_file': return localize('aiChat.shortDelete', "Delete");
			case 'rename_file': return localize('aiChat.shortRename', "Rename");
			case 'run_command': return localize('aiChat.shortCommand', "Command");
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

	private renderProposal(proposal: IAIChatProposal, persist = true, ownerView?: IResponseView): IAIChatProposalReviewActions {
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
		const openDiff = () => { void this.chatService.tools.preview(proposal).catch(error => this.showError(error)); };
		const preview = this.button(actions, localize('aiChat.reviewDiff', "Review Diff"), Codicon.diff, openDiff, false, this.messageDisposables);
		const isWebPreviewable = /\.(html?|svg)$/i.test(proposal.resource.path);
		const livePreviewButton = isWebPreviewable
			? this.button(actions, localize('aiChat.previewInBrowser', "Preview"), Codicon.globe, () => {
				void this.commandService.executeCommand('workbench.action.aiChat.openBrowser', { resource: proposal.resource, sideBySide: true });
			}, false, this.messageDisposables)
			: undefined;
		if (livePreviewButton && proposal.isNewFile && proposal.state !== 'accepted') {
			livePreviewButton.disabled = true;
		}
		let handleAccept = () => { };
		let handleReject = () => { };
		const acceptButton = this.button(actions, localize('aiChat.accept', "Accept"), Codicon.check, () => handleAccept(), false, this.messageDisposables);
		acceptButton.classList.add('ai-chat-primary');
		const rejectButton = this.button(actions, localize('aiChat.reject', "Reject"), Codicon.close, () => handleReject(), false, this.messageDisposables);
		const acceptProposal = async (): Promise<void> => {
			if (proposal.state !== 'pending') { return; }
			acceptButton.disabled = true;
			rejectButton.disabled = true;
			try {
				await this.chatService.tools.accept(proposal);
				const updated: IAIChatProposal = proposal;
				if (updated.state !== 'accepted') { acceptButton.disabled = false; rejectButton.disabled = false; return; }
				this.editorPresence.disposeProposal(proposal);
				this.pendingProposals.delete(proposal);
				this.updateBatchReviewBar();
				state.textContent = localize('aiChat.applied', "Applied · use Undo in the editor to revert");
				preview.disabled = true;
				if (livePreviewButton) { livePreviewButton.disabled = false; }
				rejectButton.disabled = true;
				if (stored) { stored.state = 'accepted'; }
				const acceptedTurn: IAIChatTurn = { role: 'user', content: localize('aiChat.acceptedEditRecord', "IDE review result: The user authorized and applied the proposed {0} at {1}.", proposal.isNewFile ? 'new file' : 'edit', proposal.resource.toString()) };
				AIChatView.internalTurns.add(acceptedTurn);
				session.messages.push(acceptedTurn);
				this.chatService.saveSession();
				await this.editorPresence.celebrateApplied(proposal, this.chatService.activeAgent);
				const hasPendingChecklist = ownerView?.checklist.some(item => item.status === 'in_progress' || item.status === 'pending') ?? false;
				const hasUnpreviewedWebFile = Boolean(ownerView && /\.(html?|svg)$/i.test(proposal.resource.path) && !ownerView.steps.some(step => step.tool === 'open_preview' && step.state === 'done'));
				if (!this.batchAccepting && ownerView && this.chatService.activeSession === session && session.mode === 'agent' && (session.approval || 'ask') !== 'full' && !this.request.value && (hasPendingChecklist || hasUnpreviewedWebFile)) {
					void this.resumeAfterProposalAccept(ownerView, proposal);
				}
			} catch (error) {
				acceptButton.disabled = false;
				rejectButton.disabled = false;
				this.showError(error);
			}
		};
		const rejectProposal = () => {
			if (proposal.state !== 'pending') { return; }
			proposal.state = 'rejected';
			if (stored) { stored.state = 'rejected'; }
			this.chatService.saveSession();
			state.textContent = localize('aiChat.rejected', "Rejected · file unchanged");
			acceptButton.disabled = true;
			rejectButton.disabled = true;
			this.editorPresence.disposeProposal(proposal);
			this.pendingProposals.delete(proposal);
			this.updateBatchReviewBar();
		};
		handleAccept = () => { void acceptProposal(); };
		handleReject = rejectProposal;
		if (proposal.state !== 'pending') {
			acceptButton.disabled = true;
			rejectButton.disabled = true;
			state.textContent = proposal.state === 'accepted' ? localize('aiChat.acceptedBefore', "Accepted in this conversation") : localize('aiChat.rejected', "Rejected · file unchanged");
		} else {
			this.pendingProposals.set(proposal, { onAccept: acceptProposal, onReject: rejectProposal });
		}
		this.updateBatchReviewBar();
		return {
			onAccept: () => { void acceptProposal(); },
			onReject: rejectProposal,
			onReviewDiff: openDiff,
		};
	}

	private updateBatchReviewBar(): void {
		if (!this.batchReviewBar) { return; }
		for (const [proposal] of [...this.pendingProposals]) {
			if (proposal.state !== 'pending') {
				this.pendingProposals.delete(proposal);
			}
		}
		const count = this.pendingProposals.size;
		this.batchReviewBar.hidden = count < 2;
		if (count >= 2) {
			this.batchReviewLabel.textContent = localize('aiChat.pendingEditsCount', "{0} pending edits ready for review", count);
		}
	}

	private async acceptAllProposals(): Promise<void> {
		if (this.batchAccepting) { return; }
		this.batchAccepting = true;
		try {
			for (const [proposal, handlers] of [...this.pendingProposals]) {
				if (proposal.state === 'pending') {
					await handlers.onAccept();
				}
			}
		} finally {
			this.batchAccepting = false;
			this.updateBatchReviewBar();
		}
	}

	private rejectAllProposals(): void {
		for (const [proposal, handlers] of [...this.pendingProposals]) {
			if (proposal.state === 'pending') {
				handlers.onReject();
			}
		}
		this.updateBatchReviewBar();
	}

	private getSlashCommands() {
		return [
			{ command: '/agent', label: localize('aiChat.slash.agent', "Agent mode"), description: localize('aiChat.agentHint', "Read workspace files and propose changes for review"), icon: Codicon.robot, run: () => this.setMode('agent') },
			{ command: '/plan', label: localize('aiChat.slash.plan', "Plan mode"), description: localize('aiChat.planHint', "Create a plan with steps, risks, and validation"), icon: Codicon.lightbulb, run: () => this.setMode('plan') },
			{ command: '/chat', label: localize('aiChat.slash.chat', "Chat mode"), description: localize('aiChat.chatHint', "Ask questions and explore attached code"), icon: Codicon.commentDiscussion, run: () => this.setMode('chat') },
			{ command: '/dual', label: localize('aiChat.slash.dual', "Toggle Dual-Model"), description: localize('aiChat.dualModelToggleHint', "Strong model plans · Lighter model executes"), icon: Codicon.layers, run: () => {
				if (this.chatService.activeSession.mode !== 'agent') { this.setMode('agent'); }
				void this.toggleDualModel(!this.chatService.dualModelEnabled);
			} },
			{ command: '/model', label: localize('aiChat.slash.model', "Model settings"), description: localize('aiChat.settingsHint', "Configure the model connection"), icon: Codicon.settingsGear, run: () => this.toggleConnection(true) },
			{ command: '/preview', label: localize('aiChat.slash.preview', "Open Live Browser"), description: localize('aiChat.openBrowserMenuHint', "Preview a page or localhost app and comment on elements"), icon: Codicon.globe, run: () => {
				void this.commandService.executeCommand('workbench.action.aiChat.openBrowser', { sideBySide: true });
			} },
			{ command: '/theme', label: localize('aiChat.slash.theme', "Switch Light / Dark theme"), description: localize('aiChat.slash.themeHint', "Toggle between Meri Code Light and Meri Code Dark"), icon: Codicon.sparkle, run: () => {
				void this.commandService.executeCommand('workbench.action.graphite.toggleTheme');
			} },
			{ command: '/team', label: localize('aiChat.slash.team', "Toggle Agent Team"), description: localize('aiChat.slash.teamHint', "Let Meri coordinate Scout, Builder, and Verifier sub-agents in Agent mode"), icon: Codicon.organization, run: () => { void this.toggleTeamMode(!this.chatService.teamEnabled); } },
			{ command: '/new', label: localize('aiChat.slash.new', "Start New Chat"), description: localize('aiChat.slash.newHint', "Save this conversation and open a fresh session"), icon: Codicon.add, run: () => this.newChat() },
		];
	}

	private updateSlashMenu(): void {
		if (!this.slashMenu) { return; }
		const raw = this.input.value;
		if (!raw.startsWith('/') || /[\s\r\n]/.test(raw)) {
			this.closeSlashMenu();
			return;
		}
		const query = raw.toLowerCase();
		this.slashMatches = this.getSlashCommands().filter(item =>
			item.command.startsWith(query) || item.label.toLowerCase().includes(query.slice(1)),
		);
		if (!this.slashMatches.length) {
			this.closeSlashMenu();
			return;
		}
		this.closeMenus();
		this.slashMenuDisposables.clear();
		dom.clearNode(this.slashMenu);
		this.slashButtons = [];
		this.slashMatches.forEach((item, index) => {
			const button = dom.append(this.slashMenu, dom.$('button.ai-chat-menu-option.ai-chat-slash-item', {
				type: 'button',
				role: 'option',
				'aria-selected': String(index === 0),
			})) as HTMLButtonElement;
			const glyph = dom.append(button, dom.$('span.ai-chat-menu-icon', { 'aria-hidden': 'true' }));
			glyph.classList.add(...ThemeIcon.asClassNameArray(item.icon));
			const copy = dom.append(button, dom.$('span.ai-chat-menu-copy'));
			const top = dom.append(copy, dom.$('span.ai-chat-slash-head'));
			dom.append(top, dom.$('code.ai-chat-slash-cmd', undefined, item.command));
			dom.append(top, dom.$('span.ai-chat-menu-label', undefined, item.label));
			dom.append(copy, dom.$('span.ai-chat-menu-description', undefined, item.description));
			this.slashMenuDisposables.add(dom.addDisposableListener(button, dom.EventType.CLICK, () => {
				this.executeSlashCommand(index);
			}));
			this.slashButtons.push(button);
		});
		this.slashMenu.hidden = false;
		this.setActiveSlashIndex(0);
	}

	private setActiveSlashIndex(index: number): void {
		this.slashIndex = index;
		this.slashButtons.forEach((btn, i) => {
			const active = i === index;
			btn.classList.toggle('checked', active);
			btn.setAttribute('aria-selected', String(active));
			if (active) { btn.scrollIntoView({ block: 'nearest' }); }
		});
	}

	private executeSlashCommand(index: number): void {
		const item = this.slashMatches[index];
		if (!item) { return; }
		this.input.value = '';
		this.chatService.updateDraft('');
		this.closeSlashMenu();
		this.resizeInput();
		this.updateControls();
		item.run();
		if (item.command !== '/model') {
			this.input.focus();
		}
	}

	private closeSlashMenu(): void {
		if (!this.slashMenu || this.slashMenu.hidden) { return; }
		this.slashMenu.hidden = true;
		this.slashMenuDisposables.clear();
		dom.clearNode(this.slashMenu);
		this.slashMatches = [];
		this.slashButtons = [];
		this.slashIndex = 0;
	}

	private showError(error: unknown): void {
		const message = error instanceof Error ? error.message : localize('aiChat.unexpectedError', "Something went wrong. Check the model connection and try again.");
		this.error.textContent = message;
		this.error.hidden = false;
		if (this.connectionPanel && !this.connectionPanel.hidden) {
			this.setConnectionFeedback(message, true);
		}
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.root.style.height = `${height}px`;
		this.root.style.width = `${width}px`;
		this.closeMenus();
		this.resizeInput();
	}

	override getOptimalWidth(): number {
		return 400;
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

	private getActiveMascotElement(view?: IResponseView): HTMLElement | undefined {
		const win = dom.getWindow(this.root);
		const isVisibleInViewport = (el: HTMLElement | undefined): el is HTMLElement => {
			if (!el || el.hidden || !el.isConnected) { return false; }
			const rect = el.getBoundingClientRect();
			return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < win.innerHeight && rect.right > 0 && rect.left < win.innerWidth;
		};
		if (isVisibleInViewport(view?.mascot?.element)) {
			return view.mascot.element;
		}
		if (isVisibleInViewport(this.agentButtonMascot?.element)) {
			return this.agentButtonMascot.element;
		}
		if (isVisibleInViewport(this.welcomeMascot?.element)) {
			return this.welcomeMascot.element;
		}
		return view?.mascot?.element ?? this.agentButtonMascot?.element;
	}

	private celebrateTurnFinish(view: IResponseView): void {
		const returnTarget = this.getActiveMascotElement(view);
		const targetSession = this.chatService.activeSession;
		const agent = this.chatService.activeAgent;
		const startCelebration = () => {
			if (this.request.value || this.chatService.activeSession !== targetSession) {
				return;
			}
			view.mascot?.setState('celebrate');
			if (this.chatService.activeSession.mode === 'agent') {
				this.welcomeMascot.setState('celebrate');
			}
			const win = dom.getWindow(this.root);
			const timer = win.setTimeout(() => {
				view.mascot?.setState('idle');
				this.welcomeMascot.setState('idle');
			}, 1400);
			this.agentFinishTimeout.value = toDisposable(() => win.clearTimeout(timer));
		};
		if (this.chatService.activeSession.mode === 'agent') {
			void this.editorPresence.returnToChat(returnTarget, agent).finally(startCelebration);
		} else {
			this.editorPresence.resetFlightAnchor();
			startCelebration();
		}
	}

	private createModeGlyphSvg(doc: Document, mode: 'chat' | 'plan', size: number): SVGSVGElement {
		const ns = 'http://www.w3.org/2000/svg';
		const svg = doc.createElementNS(ns, 'svg');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('width', String(size));
		svg.setAttribute('height', String(size));
		svg.setAttribute('fill', 'none');
		svg.setAttribute('stroke', 'currentColor');
		svg.setAttribute('stroke-width', '1.75');
		svg.setAttribute('stroke-linecap', 'round');
		svg.setAttribute('stroke-linejoin', 'round');
		svg.setAttribute('aria-hidden', 'true');
		const elements: readonly [string, Record<string, string>][] = mode === 'chat'
			? [
				['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
				['path', { d: 'M8.5 9.5h7M8.5 13h4.5', opacity: '0.72' }],
			]
			: [
				['rect', { x: '3', y: '3', width: '7', height: '7', rx: '1.5' }],
				['rect', { x: '14', y: '3', width: '7', height: '7', rx: '1.5' }],
				['rect', { x: '14', y: '14', width: '7', height: '7', rx: '1.5' }],
				['path', { d: 'M10 6.5h4M17.5 10v4M6.5 10v7.5h7.5' }],
			];
		for (const [tag, attrs] of elements) {
			const node = doc.createElementNS(ns, tag);
			for (const [key, value] of Object.entries(attrs)) {
				node.setAttribute(key, value);
			}
			svg.appendChild(node);
		}
		return svg;
	}

	private renderWelcomeSuggestions(mode: AIChatMode): void {
		if (!this.welcomeSuggestionsHost || this.welcomeSuggestionsMode === mode) { return; }
		this.welcomeSuggestionsMode = mode;
		this.welcomeSuggestionsDisposables.clear();
		dom.clearNode(this.welcomeSuggestionsHost);

		const suggestions = mode === 'agent'
			? [
				{ label: localize('aiChat.starter.buildUi', "Build a new feature or UI"), icon: Codicon.sparkle, prompt: localize('aiChat.starter.buildUiPrompt', "Build a clean, responsive feature or UI page for this project, verify diagnostics, and open Live Preview when relevant.") },
				{ label: localize('aiChat.starter.fixFile', "Refactor & fix this file"), icon: Codicon.tools, prompt: localize('aiChat.starter.fixFilePrompt', "Inspect this file, fix bugs or edge cases cleanly, and propose minimal well-structured edits.") },
				{ label: localize('aiChat.starter.verifyTests', "Write & verify unit tests"), icon: Codicon.beaker, prompt: localize('aiChat.starter.verifyTestsPrompt', "Write focused unit tests covering core behavior and edge cases, then verify them.") },
			]
			: mode === 'plan'
				? [
					{ label: localize('aiChat.starter.planSteps', "Plan architecture & steps"), icon: Codicon.listOrdered, prompt: localize('aiChat.starter.planStepsPrompt', "Analyze the codebase and propose a clear step-by-step implementation plan with trade-offs.") },
					{ label: localize('aiChat.starter.scopeFiles', "Scope files for a feature"), icon: Codicon.files, prompt: localize('aiChat.starter.scopeFilesPrompt', "Identify which files and modules would need changes for a new feature and outline the structure.") },
					{ label: localize('aiChat.starter.auditRisks', "Audit edge cases & risks"), icon: Codicon.shield, prompt: localize('aiChat.starter.auditRisksPrompt', "Review this area for architectural risks, missing error handling, and edge cases before coding.") },
				]
				: [
					{ label: localize('aiChat.explain', "Explain this file"), icon: Codicon.book, prompt: localize('aiChat.explainPrompt', "Explain what this code does and how its main parts work together.") },
					{ label: localize('aiChat.review', "Find potential bugs"), icon: Codicon.bug, prompt: localize('aiChat.reviewPrompt', "Review this code for potential bugs. Explain each issue and suggest a fix.") },
					{ label: localize('aiChat.tests', "Help me write tests"), icon: Codicon.beaker, prompt: localize('aiChat.testsPrompt', "Suggest useful tests for this code, including edge cases, and explain what they verify.") },
				];

		for (const suggestion of suggestions) {
			const button = this.button(this.welcomeSuggestionsHost, suggestion.label, suggestion.icon, () => {
				this.input.value = suggestion.prompt;
				if (getCodeEditor(this.editorService.activeTextEditorControl)?.getModel()) {
					this.attachCurrentFile();
				}
				this.updateControls();
				this.input.focus();
			}, false, this.welcomeSuggestionsDisposables);
			const arrow = dom.append(button, dom.$('span.ai-chat-suggestion-arrow', { 'aria-hidden': 'true' }));
			arrow.classList.add(...ThemeIcon.asClassNameArray(Codicon.arrowRight));
		}
	}

	private updateWelcomeModeUI(mode: AIChatMode): void {
		this.renderWelcomeSuggestions(mode);
		const isAgent = mode === 'agent';
		this.welcomeMascotButton.hidden = !isAgent;
		this.welcomeModeGlyph.hidden = isAgent;
		this.welcomeAura.dataset.mode = mode;
		this.welcomeTitleAccent.dataset.mode = mode;
		if (!isAgent && this.renderedWelcomeGlyphMode !== mode) {
			this.renderedWelcomeGlyphMode = mode;
			this.welcomeModeGlyph.replaceChildren(this.createModeGlyphSvg(this.welcomeModeGlyph.ownerDocument, mode, 34));
		}
		const copy = mode === 'agent'
			? {
				main: localize('aiChat.welcomeAgentMain', "Craft your next "),
				accent: localize('aiChat.welcomeAgentAccent', "breakthrough."),
				description: localize('aiChat.descriptionAgent', "Inspect files, trace issues, and review clean diffs before saving."),
			}
			: mode === 'plan'
				? {
					main: localize('aiChat.welcomePlanMain', "Design the blueprint "),
					accent: localize('aiChat.welcomePlanAccent', "before code."),
					description: localize('aiChat.descriptionPlan', "Map touched files, risks, and checks before writing code."),
				}
				: {
					main: localize('aiChat.welcomeChatMain', "Clarity on every "),
					accent: localize('aiChat.welcomeChatAccent', "line of code."),
					description: localize('aiChat.descriptionChat', "Explore logic, debug snippets, and think cleanly with zero edits."),
				};
		this.welcomeTitleMain.textContent = copy.main;
		this.welcomeTitleAccent.textContent = copy.accent;
		this.welcomeDescription.textContent = copy.description;
	}

	private updateAgentUI(): void {
		if (!this.agentButton) { return; }
		const isTeam = this.chatService.activeSession.mode === 'agent' && this.chatService.teamEnabled;
		const lead = this.chatService.resolveAgent(DEFAULT_AI_CHAT_AGENT.id);
		const agent = isTeam ? lead : this.chatService.activeAgent;
		this.buttonLabels.get(this.agentButton)!.textContent = isTeam
			? localize('aiChat.teamAgentButtonLabel', "{0} · Team", lead.name)
			: agent.name;
		this.agentButton.dataset.team = String(isTeam);
		this.agentButton.setAttribute('aria-label', isTeam
			? localize('aiChat.activeTeamButton', "{0} Agent Team active. Configure lead or squad.", lead.name)
			: localize('aiChat.activeAgentButton', "Active agent: {0}. Switch or create agents.", agent.name));
		this.welcomeMascotButton.setAttribute('aria-label', localize('aiChat.customizeNamedAgent', "Customize {0}", agent.name));
		this.agentButtonMascot.update(agent);
		this.welcomeMascot.update(agent);
	}

	private renderAgentMenuOptions(): void {
		this.agentMenuDisposables.clear();
		dom.clearNode(this.agentMenu);
		const options: HTMLButtonElement[] = [];
		this.menuOptions.set(this.agentMenu, options);
		const isAgentMode = this.chatService.activeSession.mode === 'agent';
		const isTeam = isAgentMode && this.chatService.teamEnabled;
		const active = this.chatService.activeAgent;
		const effectiveId = isTeam ? DEFAULT_AI_CHAT_AGENT.id : active.id;

		if (isAgentMode) {
			const teamSection = dom.append(this.agentMenu, dom.$('.ai-chat-dual-section.ai-chat-team-menu-section'));
			const teamToggle = dom.append(teamSection, dom.$('button.ai-chat-dual-toggle', {
				type: 'button',
				role: 'switch',
				'aria-checked': String(isTeam),
			})) as HTMLButtonElement;
			teamToggle.classList.toggle('active', isTeam);
			const teamIcon = dom.append(teamToggle, dom.$('span.ai-chat-menu-icon', { 'aria-hidden': 'true' }));
			teamIcon.classList.add(...ThemeIcon.asClassNameArray(Codicon.organization));
			const teamCopy = dom.append(teamToggle, dom.$('span.ai-chat-menu-copy'));
			dom.append(teamCopy, dom.$('span.ai-chat-menu-label', undefined, localize('aiChat.teamModeToggle', "Agent Team (Meri + Squad)")));
			dom.append(teamCopy, dom.$('span.ai-chat-menu-description', undefined, localize('aiChat.teamModeToggleHint', "Opt-in · Meri delegates to Scout, Builder & Verifier")));
			const pill = dom.append(teamToggle, dom.$('span.ai-chat-dual-pill', undefined, isTeam ? localize('aiChat.on', "On") : localize('aiChat.off', "Off")));
			pill.setAttribute('aria-hidden', 'true');
			options.push(teamToggle);
			this.agentMenuDisposables.add(dom.addDisposableListener(teamToggle, dom.EventType.CLICK, () => {
				void this.toggleTeamMode(!isTeam);
			}));
			dom.append(this.agentMenu, dom.$('.ai-chat-menu-separator'));
		}

		for (const agent of this.chatService.agents) {
			const isSelected = agent.id === effectiveId;
			const isTeammateRow = isTeam && agent.id !== DEFAULT_AI_CHAT_AGENT.id;
			const option = dom.append(this.agentMenu, dom.$('button.ai-chat-menu-option', {
				type: 'button',
				role: 'menuitemradio',
				'aria-checked': String(isSelected),
			})) as HTMLButtonElement;
			option.dataset.value = agent.id;
			option.classList.toggle('checked', isSelected);
			const iconHost = dom.append(option, dom.$('span.ai-chat-menu-icon.ai-chat-menu-mascot', { 'aria-hidden': 'true' }));
			const mini = this.agentMenuDisposables.add(createAIChatMascot({ agent, size: 18, state: 'idle', shadow: false }));
			iconHost.appendChild(mini.element);
			const copy = dom.append(option, dom.$('span.ai-chat-menu-copy'));
			const labelRow = dom.append(copy, dom.$('span.ai-chat-agent-option-head'));
			dom.append(labelRow, dom.$('span.ai-chat-menu-label', { dir: 'auto' }, agent.name));
			const badge = isTeam
				? (agent.id === DEFAULT_AI_CHAT_AGENT.id
					? localize('aiChat.badgeLead', "Lead")
					: agent.teamMember === false
						? localize('aiChat.badgePaused', "Paused")
						: (agent.connection?.model || localize('aiChat.badgeSquad', "Squad")))
				: (agent.connection?.model || '');
			if (badge) {
				dom.append(labelRow, dom.$('span.ai-chat-agent-role-badge', { title: badge }, badge));
			}
			const hint = agent.instructions.trim()
				? agent.instructions.trim().replace(/\s+/g, ' ').slice(0, 72)
				: agent.builtIn
					? localize('aiChat.defaultAgentHint', "Built-in base agent · {0}", getAIChatMascotShape(agent.shape).label)
					: localize('aiChat.customAgentHint', "Custom agent · {0}", getAIChatMascotShape(agent.shape).label);
			dom.append(copy, dom.$('span.ai-chat-menu-description', { dir: 'auto' }, hint));
			const check = dom.append(option, dom.$('span.ai-chat-menu-check', { 'aria-hidden': 'true' }));
			check.classList.add(...ThemeIcon.asClassNameArray(isTeammateRow ? Codicon.edit : Codicon.check));
			options.push(option);
			this.agentMenuDisposables.add(dom.addDisposableListener(option, dom.EventType.CLICK, () => {
				if (isTeammateRow) {
					this.openAgentStudio(agent.id);
					return;
				}
				this.agentButton.focus();
				this.closeMenus();
				this.chatService.selectAgent(agent.id);
			}));
		}

		const editTarget = isTeam ? this.chatService.resolveAgent(DEFAULT_AI_CHAT_AGENT.id) : active;
		dom.append(this.agentMenu, dom.$('.ai-chat-menu-separator'));
		this.addMenuOption(
			this.agentMenu,
			localize('aiChat.editCurrentAgent', "Edit \"{0}\"…", editTarget.name),
			localize('aiChat.editCurrentAgentHint', "Customize mascot shape, color, glasses, or instructions"),
			Codicon.edit,
			undefined,
			() => this.openAgentStudio(editTarget.id),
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
		this.agentPanel = dom.append(parent, dom.$('.ai-chat-context-panel.ai-chat-agent-panel.ai-chat-modal', {
			role: 'dialog',
			'aria-modal': 'true',
			tabindex: '-1',
			'aria-label': localize('aiChat.agentStudioLabel', "Agent Studio"),
		}));
		this.agentPanel.hidden = true;
		this._register(dom.addDisposableListener(this.agentPanel, dom.EventType.KEY_DOWN, event => {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				this.toggleAgentPanel(false);
				this.agentButton.focus();
			}
		}));
		const header = dom.append(this.agentPanel, dom.$('.ai-chat-context-panel-header'));
		this.agentPanelTitle = dom.append(header, dom.$('h3', undefined, localize('aiChat.agentStudioHeading', "Agent Studio")));
		this.button(header, localize('aiChat.closeAgentStudio', "Close"), Codicon.close, () => this.toggleAgentPanel(false), true);

		const body = dom.append(this.agentPanel, dom.$('.ai-chat-context-panel-body.ai-chat-agent-panel-body'));
		const columns = dom.append(body, dom.$('.ai-chat-agent-studio-columns'));
		const leftCol = dom.append(columns, dom.$('.ai-chat-agent-studio-col'));
		const rightCol = dom.append(columns, dom.$('.ai-chat-agent-studio-col'));

		const hero = dom.append(leftCol, dom.$('.ai-chat-agent-studio-hero'));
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

		const identityGroup = dom.append(rightCol, dom.$('.ai-chat-studio-group'));
		dom.append(identityGroup, dom.$('span.ai-chat-studio-group-title', undefined, localize('aiChat.studioIdentity', "Identity")));
		this.agentNameInput = this.field(localize('aiChat.agentName', "Agent name"), 'text', localize('aiChat.agentNamePlaceholder', "e.g. Meri, Coder, Reviewer"), identityGroup);
		this.agentNameInput.dir = 'auto';
		this.agentNameInput.maxLength = 32;
		this._register(dom.addDisposableListener(this.agentNameInput, dom.EventType.INPUT, () => {
			this.agentDraft.name = this.agentNameInput.value;
		}));

		const visualGroup = dom.append(leftCol, dom.$('.ai-chat-studio-group'));
		dom.append(visualGroup, dom.$('span.ai-chat-studio-group-title', undefined, localize('aiChat.studioVisualStyle', "Visual Style")));
		const shapeSection = dom.append(visualGroup, dom.$('.ai-chat-agent-section'));
		const shapeHead = dom.append(shapeSection, dom.$('.ai-chat-agent-section-head'));
		dom.append(shapeHead, dom.$('span.ai-chat-agent-section-label', undefined, localize('aiChat.agentShape', "Mascot shape")));
		this.agentShapeNameLabel = dom.append(shapeHead, dom.$('span.ai-chat-agent-section-meta'));
		this.agentShapeGrid = dom.append(shapeSection, dom.$('.ai-chat-agent-shape-grid'));

		const colorSection = dom.append(visualGroup, dom.$('.ai-chat-agent-section'));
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

		const styleRow = dom.append(visualGroup, dom.$('.ai-chat-agent-style-row'));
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

		const behaviorGroup = dom.append(rightCol, dom.$('.ai-chat-studio-group.ai-chat-studio-behavior-group'));
		dom.append(behaviorGroup, dom.$('span.ai-chat-studio-group-title', undefined, localize('aiChat.studioBehavior', "Behavior & Prompt")));

		this.agentTeamSection = dom.append(behaviorGroup, dom.$('.ai-chat-studio-team-section'));
		this.agentTeamToggle = dom.append(this.agentTeamSection, dom.$('button.ai-chat-dual-toggle.ai-chat-studio-team-toggle', {
			type: 'button',
			role: 'switch',
			'aria-checked': 'true',
		})) as HTMLButtonElement;
		const teamCopy = dom.append(this.agentTeamToggle, dom.$('span.ai-chat-menu-copy'));
		dom.append(teamCopy, dom.$('span.ai-chat-menu-label', undefined, localize('aiChat.studioTeamInclude', "Include in Agent Team")));
		dom.append(teamCopy, dom.$('span.ai-chat-menu-description', undefined, localize('aiChat.studioTeamIncludeHint', "Allow Meri to delegate subtasks to this specialist")));
		const teamPill = this.agentTeamTogglePill = dom.append(this.agentTeamToggle, dom.$('span.ai-chat-dual-pill', undefined, localize('aiChat.on', "On")));
		teamPill.setAttribute('aria-hidden', 'true');
		this._register(dom.addDisposableListener(this.agentTeamToggle, dom.EventType.CLICK, () => {
			this.agentDraft.teamMember = this.agentDraft.teamMember === false;
			this.syncAgentStudioControls();
		}));

		const modelField = dom.append(this.agentTeamSection, dom.$('label.ai-chat-field'));
		dom.append(modelField, dom.$('span', undefined, localize('aiChat.studioExecutionModel', "Sub-agent execution model (optional)")));
		this.agentModelSelect = dom.append(modelField, dom.$('select', { dir: 'ltr' })) as HTMLSelectElement;
		this._register(dom.addDisposableListener(this.agentModelSelect, dom.EventType.CHANGE, () => {
			const raw = this.agentModelSelect.value;
			if (!raw) {
				delete this.agentDraft.connection;
			} else {
				try {
					const parsed = JSON.parse(raw) as IAIChatAgentModelRef;
					this.agentDraft.connection = parsed;
				} catch {
					delete this.agentDraft.connection;
				}
			}
		}));

		const promptField = dom.append(behaviorGroup, dom.$('label.ai-chat-field.ai-chat-agent-prompt-field'));
		dom.append(promptField, dom.$('span', undefined, localize('aiChat.agentInstructions', "Custom instructions / system prompt (optional)")));
		this.agentInstructionsInput = dom.append(promptField, dom.$('textarea', {
			rows: '4',
			dir: 'auto',
			placeholder: localize('aiChat.agentInstructionsPlaceholder', "e.g. Focus on clean TypeScript architecture, edge cases, and tests."),
		})) as HTMLTextAreaElement;
		this._register(dom.addDisposableListener(this.agentInstructionsInput, dom.EventType.INPUT, () => {
			this.agentDraft.instructions = this.agentInstructionsInput.value;
		}));

		const modalFooter = dom.append(this.agentPanel, dom.$('.ai-chat-modal-footer'));
		const leftActions = dom.append(modalFooter, dom.$('.ai-chat-connection-actions.ai-chat-studio-actions'));
		this.agentResetButton = this.button(leftActions, localize('aiChat.resetMeri', "Reset Defaults"), undefined, () => {
			const builtIn = (this.editingAgentId ? getBuiltInAIChatAgent(this.editingAgentId) : undefined) || DEFAULT_AI_CHAT_AGENT;
			this.agentDraft = { ...builtIn, instructions: builtIn.instructions };
			this.agentNameInput.value = this.agentDraft.name;
			this.agentInstructionsInput.value = this.agentDraft.instructions;
			this.syncAgentStudioControls();
		});
		this.agentResetButton.classList.add('ai-chat-secondary');
		this.agentDeleteButton = this.button(leftActions, localize('aiChat.deleteAgent', "Delete"), undefined, () => {
			if (this.editingAgentId && !isBuiltInAIChatAgent(this.editingAgentId)) {
				this.chatService.deleteAgent(this.editingAgentId);
				this.toggleAgentPanel(false);
			}
		});
		this.agentDeleteButton.classList.add('ai-chat-secondary', 'ai-chat-danger');
		const rightActions = dom.append(modalFooter, dom.$('.ai-chat-connection-actions.ai-chat-studio-actions'));
		const cancelButton = this.button(rightActions, localize('aiChat.cancel', "Cancel"), undefined, () => this.toggleAgentPanel(false));
		cancelButton.classList.add('ai-chat-secondary');
		this.agentSaveButton = this.button(rightActions, localize('aiChat.saveAgent', "Save Agent"), undefined, () => this.saveAgentStudio());
		this.agentSaveButton.classList.add('ai-chat-primary');
	}

	private openAgentStudio(agentId: string | undefined): void {
		if (this.request.value) { return; }
		this.editingAgentId = agentId;
		this.agentPanelState = 'idle';
		if (agentId) {
			const existing = this.chatService.resolveAgent(agentId);
			this.agentDraft = {
				...existing,
				...(existing.connection ? { connection: { ...existing.connection } } : {}),
			};
			this.agentPanelTitle.textContent = localize('aiChat.editAgentHeading', "Edit Agent · {0}", existing.name);
			const saveLabel = localize('aiChat.saveAgent', "Save Agent");
			this.buttonLabels.get(this.agentSaveButton)!.textContent = saveLabel;
			this.agentSaveButton.setAttribute('aria-label', saveLabel);
		} else {
			this.agentDraft = {
				id: '',
				name: localize('aiChat.newAgentDefaultName', "Agent {0}", this.chatService.agents.length),
				role: 'custom',
				teamMember: true,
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
		this.syncModalBackdrop();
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
		const isLead = editing?.id === DEFAULT_AI_CHAT_AGENT.id;
		this.agentTeamSection.hidden = isLead;
		if (!isLead) {
			const included = this.agentDraft.teamMember !== false;
			this.agentTeamToggle.classList.toggle('active', included);
			this.agentTeamToggle.setAttribute('aria-checked', String(included));
			this.agentTeamTogglePill.textContent = included ? localize('aiChat.on', "On") : localize('aiChat.off', "Off");
			dom.clearNode(this.agentModelSelect);
			const defaultOpt = dom.append(this.agentModelSelect, dom.$('option', { value: '' }, localize('aiChat.defaultSubagentModel', "Default (Worker / Active model)"))) as HTMLOptionElement;
			defaultOpt.selected = !this.agentDraft.connection;
			const toRefKey = (ref: IAIChatAgentModelRef): string => JSON.stringify({
				endpoint: ref.endpoint,
				model: ref.model,
				...(ref.application ? { application: ref.application } : {}),
				...(ref.providerID ? { providerID: ref.providerID } : {}),
			});
			const seenKeys = new Set<string>();
			const candidates: IAIChatAgentModelRef[] = [];
			for (const conn of [...this.chatService.connections, this.chatService.connection, this.chatService.workerConnection]) {
				if (!conn.model) { continue; }
				const ref: IAIChatAgentModelRef = {
					endpoint: conn.endpoint,
					model: conn.model,
					...(conn.application ? { application: conn.application } : {}),
					...(conn.providerID ? { providerID: conn.providerID } : {}),
				};
				const key = toRefKey(ref);
				if (!seenKeys.has(key)) {
					seenKeys.add(key);
					candidates.push(ref);
				}
			}
			if (this.agentDraft.connection && !seenKeys.has(toRefKey(this.agentDraft.connection))) {
				candidates.unshift(this.agentDraft.connection);
			}
			const selectedKey = this.agentDraft.connection ? toRefKey(this.agentDraft.connection) : '';
			for (const ref of candidates) {
				const key = toRefKey(ref);
				const label = ref.providerID ? `${ref.model} (${ref.providerID})` : ref.model;
				const opt = dom.append(this.agentModelSelect, dom.$('option', { value: key }, label)) as HTMLOptionElement;
				if (key === selectedKey) {
					opt.selected = true;
				}
			}
		}
		this.agentResetButton.hidden = !editing?.builtIn;
		this.agentDeleteButton.hidden = !editing || !!editing.builtIn;
	}

	private saveAgentStudio(): void {
		const isLead = this.editingAgentId === DEFAULT_AI_CHAT_AGENT.id;
		const payload = {
			name: this.agentNameInput.value.trim() || (this.editingAgentId ? this.chatService.resolveAgent(this.editingAgentId).name : localize('aiChat.defaultCustomName', "Custom Agent")),
			shape: this.agentDraft.shape,
			color: this.agentDraft.color,
			glasses: this.agentDraft.glasses,
			finish: this.agentDraft.finish,
			instructions: this.agentInstructionsInput.value,
			...(!isLead ? {
				teamMember: this.agentDraft.teamMember !== false,
				connection: this.agentDraft.connection,
			} : {}),
		};
		try {
			if (this.editingAgentId) {
				this.chatService.updateAgent(this.editingAgentId, payload);
				if (!this.chatService.teamEnabled || isLead) {
					this.chatService.selectAgent(this.editingAgentId);
				}
				this.status.textContent = localize('aiChat.agentUpdated', "Updated agent \"{0}\"", payload.name);
			} else {
				const created = this.chatService.createAgent(payload);
				this.status.textContent = localize('aiChat.agentCreated', "Created agent \"{0}\"", created.name);
			}
			void this.chatService.flushSession();
			this.toggleAgentPanel(false);
			this.updateControls();
		} catch (error) {
			this.showError(error);
		}
	}
}

const AI_CHAT_IMAGE_MIME_RE = /^image\/(png|jpeg|jpg|webp|gif)$/i;

function extractImageFilesFromDataTransfer(transfer: DataTransfer | null | undefined): File[] {
	if (!transfer) { return []; }
	const fromItems: File[] = [];
	if (transfer.items) {
		for (let i = 0; i < transfer.items.length; i++) {
			const item = transfer.items[i];
			if (item.kind === 'file' && AI_CHAT_IMAGE_MIME_RE.test(item.type)) {
				const file = item.getAsFile();
				if (file) { fromItems.push(file); }
			}
		}
	}
	if (fromItems.length) { return fromItems; }
	const fromFiles: File[] = [];
	if (transfer.files) {
		for (let i = 0; i < transfer.files.length; i++) {
			const file = transfer.files[i];
			if (AI_CHAT_IMAGE_MIME_RE.test(file.type)) {
				fromFiles.push(file);
			}
		}
	}
	return fromFiles;
}

function hasDraggedImageFiles(transfer: DataTransfer | null | undefined): boolean {
	if (!transfer) { return false; }
	if (transfer.items) {
		for (let i = 0; i < transfer.items.length; i++) {
			if (transfer.items[i].kind === 'file' && AI_CHAT_IMAGE_MIME_RE.test(transfer.items[i].type)) {
				return true;
			}
		}
	}
	if (transfer.files) {
		for (let i = 0; i < transfer.files.length; i++) {
			if (AI_CHAT_IMAGE_MIME_RE.test(transfer.files[i].type)) {
				return true;
			}
		}
	}
	return false;
}

async function readImageFileAsAttachment(doc: Document, file: File): Promise<IAIChatAttachment> {
	if (!AI_CHAT_IMAGE_MIME_RE.test(file.type)) {
		throw new Error(localize('aiChat.unsupportedImageType', "Unsupported image format. Use PNG, JPEG, WebP, or GIF."));
	}
	if (file.size > 20_000_000) {
		throw new Error(localize('aiChat.imageTooLarge', "Image files larger than 20 MB cannot be attached."));
	}
	const rawDataUrl = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => typeof reader.result === 'string'
			? resolve(reader.result)
			: reject(new Error(localize('aiChat.imageReadFailed', "Could not read image data.")));
		reader.onerror = () => reject(new Error(localize('aiChat.imageReadFailed', "Could not read image data.")));
		reader.readAsDataURL(file);
	});
	const loaded = await new Promise<{ img: HTMLImageElement; width: number; height: number }>((resolve, reject) => {
		const img = doc.createElement('img');
		img.onload = () => resolve({ img, width: img.naturalWidth || 1, height: img.naturalHeight || 1 });
		img.onerror = () => reject(new Error(localize('aiChat.invalidImageData', "The selected file is not a readable image.")));
		img.src = rawDataUrl;
	});

	let mimeType = file.type.toLowerCase() === 'image/jpg' ? 'image/jpeg' : file.type.toLowerCase();
	let dataUrl = rawDataUrl;
	const { width, height } = loaded;
	const needsCanvasCompress = !(mimeType === 'image/gif' && rawDataUrl.length <= 450_000)
		&& (Math.max(width, height) > 1536 || rawDataUrl.length > 420_000 || mimeType === 'image/webp');
	if (needsCanvasCompress) {
		const renderScaled = (maxEdge: number, outMime: string, quality?: number): string => {
			const scale = Math.min(1, maxEdge / Math.max(width, height));
			const targetW = Math.max(1, Math.round(width * scale));
			const targetH = Math.max(1, Math.round(height * scale));
			const canvas = doc.createElement('canvas');
			canvas.width = targetW;
			canvas.height = targetH;
			const ctx = canvas.getContext('2d');
			if (!ctx) { return rawDataUrl; }
			ctx.drawImage(loaded.img, 0, 0, targetW, targetH);
			return quality !== undefined ? canvas.toDataURL(outMime, quality) : canvas.toDataURL(outMime);
		};
		if (mimeType === 'image/png') {
			dataUrl = renderScaled(1536, 'image/png');
			if (dataUrl.length > 450_000) {
				mimeType = 'image/jpeg';
				dataUrl = renderScaled(1280, 'image/jpeg', 0.85);
			}
		} else {
			mimeType = 'image/jpeg';
			dataUrl = renderScaled(1536, 'image/jpeg', 0.85);
		}
		if (dataUrl.length > 480_000) {
			mimeType = 'image/jpeg';
			dataUrl = renderScaled(1024, 'image/jpeg', 0.72);
		}
	}
	if (dataUrl.length > 580_000) {
		throw new Error(localize('aiChat.imageCompressionLimit', "This screenshot is too dense to store cleanly; crop a smaller area and try again."));
	}
	const label = file.name?.trim() || localize('aiChat.pastedImage', "Screenshot.png");
	return {
		uri: `attachment://image/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
		kind: 'image',
		label: label.slice(0, 120),
		detail: `${width}×${height}`,
		mimeType,
		dataUrl,
		content: `[Attached image: ${label} (${width}x${height})]`,
	};
}
