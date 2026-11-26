/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/aiChat.css';
import * as dom from '../../../../base/browser/dom.js';
import { IRenderedMarkdown } from '../../../../base/browser/markdownRenderer.js';
import { getDefaultHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { DisposableStore, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { isWeb } from '../../../../base/common/platform.js';
import { basename } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { getCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { EditorMarkdownCodeBlockRenderer } from '../../../../editor/browser/widget/markdownRenderer/browser/editorMarkdownCodeBlockRenderer.js';
import { localize } from '../../../../nls.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IMarkdownRendererService } from '../../../../platform/markdown/browser/markdownRenderer.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IQuickInputService, IQuickPickItem } from '../../../../platform/quickinput/common/quickInput.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IViewPaneOptions, ViewPane } from '../../../browser/parts/views/viewPane.js';
import { IViewDescriptorService } from '../../../common/views.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AIChatApiFormat, AIChatAuthentication, IAIChatMessage } from '../common/aiChatProtocol.js';
import { AIChatMode, getAIChatCodeBlocks, IAIChatAttachment, IAIChatTurn } from '../common/aiChatSession.js';
import { IAIChatConnection, IAIChatService } from './aiChatService.js';
import { IAIChatProposal } from './aiChatTools.js';

interface IResponseView {
	content: string;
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
	private readonly renderScheduler = this._register(new RunOnceScheduler(() => this.renderResponse(), 60));
	private readonly draftScheduler = this._register(new RunOnceScheduler(() => { void this.persistDraft(); }, 250));
	private readonly attachmentDisposables = this._register(new DisposableStore());
	private readonly connectionTest = this._register(new MutableDisposable<CancellationTokenSource>());
	private readonly buttonLabels = new WeakMap<HTMLButtonElement, HTMLElement>();
	private readonly codeRenderer: EditorMarkdownCodeBlockRenderer;
	private response: IResponseView | undefined;
	private root!: HTMLElement;
	private welcome!: HTMLElement;
	private transcript!: HTMLElement;
	private messages!: HTMLElement;
	private connectionPanel!: HTMLElement;
	private providerButton!: HTMLButtonElement;
	private settingsButton!: HTMLButtonElement;
	private attachButton!: HTMLButtonElement;
	private attachmentList!: HTMLElement;
	private sessionTitle!: HTMLButtonElement;
	private modeButton!: HTMLButtonElement;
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
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this.codeRenderer = instantiationService.createInstance(EditorMarkdownCodeBlockRenderer);
		this._register(configurationService.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration('aiChat') && this.root) {
				this.updateControls();
			}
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
		this.button(heading, localize('aiChat.history', "Search Conversations"), Codicon.history, () => { void this.showHistory(); }, true);
		this.button(heading, localize('aiChat.new', "New Chat"), Codicon.add, () => this.newChat(), true);
		const toolbar = dom.append(container, dom.$('.ai-chat-toolbar'));
		this.providerButton = this.button(toolbar, localize('aiChat.connect', "Connect a model"), Codicon.chevronDown, () => { void this.pickModel(); });
		this.providerButton.classList.add('ai-chat-provider');
		this.providerButton.setAttribute('aria-expanded', 'false');
		this.settingsButton = this.button(toolbar, localize('aiChat.settings', "Model Settings"), Codicon.settingsGear, () => this.toggleConnection(), true);
		this.renderConnection(container);

		this.transcript = dom.append(container, dom.$('.ai-chat-transcript', { role: 'log', 'aria-label': localize('aiChat.conversation', "AI conversation"), 'aria-live': 'off', tabindex: '0' }));
		this._register(dom.addDisposableListener(this.transcript, dom.EventType.SCROLL, () => {
			this.following = this.transcript.scrollHeight - this.transcript.scrollTop - this.transcript.clientHeight < 48;
			this.jumpButton.hidden = this.following;
		}));
		this.welcome = dom.append(this.transcript, dom.$('.ai-chat-welcome'));
		const mark = dom.append(this.welcome, dom.$('.ai-chat-mark'));
		mark.classList.add(...ThemeIcon.asClassNameArray(Codicon.chatSparkle));
		mark.setAttribute('aria-hidden', 'true');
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
		this.jumpButton = this.button(container, localize('aiChat.latest', "Jump to latest"), Codicon.arrowDown, () => {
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
		const composer = dom.append(composerArea, dom.$('.ai-chat-composer'));
		this.attachmentList = dom.append(composer, dom.$('.ai-chat-attachments', { 'aria-label': localize('aiChat.context', "Attached context") }));
		this.input = dom.append(composer, dom.$('textarea.ai-chat-input')) as HTMLTextAreaElement;
		this.input.rows = 3;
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
		this.attachButton = this.button(actions, localize('aiChat.attach', "Attach File or Selection"), Codicon.attach, () => { void this.pickAttachment(); }, true);
		this.modeButton = this.button(actions, localize('aiChat.modeChat', "Chat"), Codicon.chevronDown, () => { void this.pickMode(); });
		this.modeButton.classList.add('ai-chat-mode');
		this.sendButton = this.button(actions, localize('aiChat.send', "Send"), Codicon.arrowUp, () => {
			if (this.request.value) {
				this.request.value.cancel();
			} else {
				void this.send();
			}
		}, true);
		this.sendButton.classList.add('ai-chat-send');
		const footer = dom.append(composerArea, dom.$('.ai-chat-footer'));
		this.status = dom.append(footer, dom.$('span', { role: 'status', 'aria-live': 'polite' }));
		dom.append(footer, dom.$('span', undefined, localize('aiChat.newline', "Shift+Enter for a new line")));
		this.status.textContent = localize('aiChat.ready', "Ready when you are");
		this.restoreSession();
	}

	private renderConnection(parent: HTMLElement): void {
		this.connectionPanel = dom.append(parent, dom.$('.ai-chat-connection', { 'aria-label': localize('aiChat.connectionSettings', "Model connection settings") }));
		this.connectionPanel.hidden = true;
		dom.append(this.connectionPanel, dom.$('h3', undefined, localize('aiChat.chooseProvider', "Bring your own model")));
		dom.append(this.connectionPanel, dom.$('p', undefined, localize('aiChat.providerHelp', "Connect a hosted provider, a compatible gateway, or a local model server.")));
		this.button(this.connectionPanel, localize('aiChat.providerPreset', "Choose Provider…"), Codicon.server, () => { void this.pickProviderPreset(); });
		this.apiFormatInput = this.selectField(this.connectionPanel, localize('aiChat.apiFormat', "API format"), [
			['auto', localize('aiChat.automaticFormat', "Automatic (detect from URL)")], ['openai', 'OpenAI Chat Completions'], ['responses', 'OpenAI Responses'],
			['anthropic', 'Anthropic Messages'], ['gemini', 'Google Gemini'], ['ollama', 'Ollama'], ['azure', 'Azure OpenAI'],
		]);
		this.endpointInput = this.field(localize('aiChat.baseUrl', "API base URL"), 'url', 'https://api.openai.com/v1');
		this.modelInput = this.field(localize('aiChat.modelName', "Model name"), 'text', localize('aiChat.modelExample', "Your provider's model ID"));
		this.keyInput = this.field(localize('aiChat.apiKey', "API key (optional for local models)"), 'password', localize('aiChat.keyPlaceholder', "Leave blank to keep a saved key"));
		this.keyInput.autocomplete = 'off';
		const advanced = dom.append(this.connectionPanel, dom.$('details.ai-chat-connection-advanced'));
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
		const maxTokens = this.maxTokensInput.value.trim() ? Number(this.maxTokensInput.value) : undefined;
		if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1)) {
			throw new Error(localize('aiChat.invalidMaxTokens', "Maximum output tokens must be a positive whole number."));
		}
		return {
			endpoint: this.endpointInput.value, model: this.modelInput.value, apiFormat: this.apiFormatInput.value as AIChatApiFormat,
			authentication: this.authenticationInput.value as AIChatAuthentication, stream: this.streamInput.value !== 'false',
			transport: this.transportInput.value as IAIChatConnection['transport'], proxyUrl: this.proxyInput.value.trim(), apiVersion: this.apiVersionInput.value.trim(), maxTokens,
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
		this.providerButton.setAttribute('aria-expanded', String(show));
		if (!show) { this.connectionTest.value?.cancel(); }
		if (show) {
			const connection = this.chatService.connection;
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
			this.modelInput.focus();
		}
	}

	private async saveConnection(): Promise<void> {
		if (this.saveButton.disabled) {
			return;
		}
		this.saveButton.disabled = true;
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
			this.saveButton.disabled = false;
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

	private appendMessage(role: 'user' | 'assistant', content: string, attachment?: string, model?: string): IResponseView {
		this.welcome.hidden = true;
		const article = dom.append(this.messages, dom.$(`article.ai-chat-message.ai-chat-message-${role}`));
		const header = dom.append(article, dom.$('.ai-chat-message-header'));
		dom.append(header, dom.$('span', undefined, role === 'user' ? localize('aiChat.you', "You") : model || localize('aiChat.assistant', "Assistant")));
		const rendered = this.messageDisposables.add(new MutableDisposable<IRenderedMarkdown>());
		const view: IResponseView = {
			content,
			model,
			codeActions: this.messageDisposables.add(new DisposableStore()),
			body: dom.$('.ai-chat-message-body', { dir: 'auto' }),
			rendered,
			copyButton: this.button(header, localize('aiChat.copy', "Copy Message"), Codicon.copy, () => {
				void this.clipboardService.writeText(view.content).then(() => {
					this.status.textContent = localize('aiChat.copied', "Message copied");
				}, error => this.showError(error));
			}, true, this.messageDisposables),
		};
		view.copyButton.disabled = !content;
		if (attachment) {
			dom.append(article, dom.$('.ai-chat-message-context', undefined, attachment));
		}
		article.appendChild(view.body);
		if (role === 'user') {
			view.body.textContent = content;
		} else if (content) {
			this.renderMessage(view);
		} else {
			view.body.textContent = localize('aiChat.thinking', "Thinking...");
		}
		if (this.following) { this.transcript.scrollTop = this.transcript.scrollHeight; }
		return view;
	}

	private renderResponse(): void {
		const response = this.response;
		if (!response?.content) {
			return;
		}
		this.renderMessage(response);
		if (this.following) {
			this.transcript.scrollTop = this.transcript.scrollHeight;
		}
	}

	private async send(): Promise<void> {
		const prompt = this.input.value.trim();
		if (!prompt || this.request.value) {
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
		const model = this.chatService.connection.model;
		const userMessage: IAIChatTurn = { role: 'user', content: [prompt, ...attachments.map(attachment => attachment.content)].join('\n\n'), displayContent: prompt, attachments, mode };
		const conversation: IAIChatMessage[] = [...session.messages.filter(message => !message.incomplete).slice(-40), userMessage];
		this.appendMessage('user', prompt, attachments.map(attachment => attachment.label).join(', '));
		const response = this.response = this.appendMessage('assistant', '', undefined, model);
		const source = new CancellationTokenSource();
		this.request.value = source;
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
		try {
			await this.chatService.send(conversation, text => {
				if (this.request.value === source && !source.token.isCancellationRequested) {
					response.content += text;
					this.status.textContent = localize('aiChat.responding', "Responding...");
					if (!this.renderScheduler.isScheduled()) { this.renderScheduler.schedule(); }
				}
			}, source.token, mode, (text, proposal) => {
				if (this.request.value !== source) { return; }
				if (proposal) { this.renderProposal(proposal); }
				this.status.textContent = proposal ? localize('aiChat.reviewReady', "Change ready for review") : localize('aiChat.toolComplete', "Tool complete · continuing");
			});
			if (this.request.value === source) {
				session.messages.push({ role: 'assistant', content: response.content, model, mode });
				this.status.textContent = localize('aiChat.done', "Response complete");
			}
		} catch (error) {
			if (this.request.value !== source) {
				session.messages.push({ role: 'assistant', content: response.content || localize('aiChat.stopped', "Response stopped"), model, mode, incomplete: true });
				this.chatService.saveSession();
				return;
			}
			if (source.token.isCancellationRequested || isCancellationError(error)) {
				session.messages.push({ role: 'assistant', content: response.content || localize('aiChat.stopped', "Response stopped"), model, mode, incomplete: true });
				this.status.textContent = localize('aiChat.stopped', "Response stopped");
				if (!response.content) {
					response.body.textContent = localize('aiChat.stopped', "Response stopped");
				}
			} else {
				session.messages.push({ role: 'assistant', content: response.content || localize('aiChat.failed', "The response could not be completed."), model, mode, incomplete: true });
				if (!this.input.value.trim()) {
					this.input.value = prompt;
					session.attachments = attachments;
					session.draft = prompt;
				}
				this.renderAttachments();
				response.body.textContent = response.content || localize('aiChat.failed', "The response could not be completed.");
				this.showError(error);
				this.retryButton.hidden = false;
				this.status.textContent = localize('aiChat.retry', "Check the connection and try again");
			}
		} finally {
			if (this.request.value === source) {
				this.renderScheduler.cancel();
				this.renderResponse();
				this.request.clear();
				session.updated = Date.now();
				this.chatService.saveSession();
				this.updateControls();
			}
		}
	}

	private newChat(): void {
		this.saveDraft();
		this.chatService.createSession();
		this.restoreSession();
		this.input.focus();
	}

	private restoreSession(): void {
		this.request.value?.cancel();
		this.request.clear();
		this.renderScheduler.cancel();
		this.response = undefined;
		this.messageDisposables.clear();
		dom.clearNode(this.messages);
		const session = this.chatService.activeSession;
		this.following = true;
		this.welcome.hidden = !!session.messages.length;
		for (const message of session.messages) {
			this.appendMessage(message.role, message.displayContent || message.content, message.attachments?.map(attachment => attachment.label).join(', '), message.model);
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
		const model = this.chatService.connection.model;
		this.buttonLabels.get(this.providerButton)!.textContent = model || localize('aiChat.connect', "Connect a model");
		this.providerButton.setAttribute('aria-label', model ? localize('aiChat.currentModel', "Model: {0}. Configure connection.", model) : localize('aiChat.connect', "Connect a model"));
		this.providerButton.disabled = busy;
		this.settingsButton.disabled = busy;
		this.disconnectButton.disabled = busy || !model;
		this.attachButton.disabled = busy;
		this.modeButton.disabled = busy;
		this.testButton.disabled = busy || !!this.connectionTest.value;
		this.buttonLabels.get(this.sessionTitle)!.textContent = this.chatService.activeSession.title;
		this.sessionTitle.setAttribute('aria-label', localize('aiChat.renameTitle', "Rename conversation: {0}", this.chatService.activeSession.title));
		this.buttonLabels.get(this.modeButton)!.textContent = this.modeLabel(this.chatService.activeSession.mode);
		this.modeButton.setAttribute('aria-label', this.modeLabel(this.chatService.activeSession.mode));
		this.sendButton.disabled = !busy && !this.input.value.trim();
		this.sendButton.setAttribute('aria-label', busy ? localize('aiChat.stop', "Stop Response") : localize('aiChat.send', "Send"));
		this.sendButton.firstElementChild!.className = ThemeIcon.asClassName(busy ? Codicon.primitiveSquare : Codicon.arrowUp);
		this.transcript.setAttribute('aria-busy', String(busy));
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
		this.input.style.height = 'auto';
		this.input.style.height = `${Math.min(200, Math.max(76, this.input.scrollHeight))}px`;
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
		if (!fromMention) {
			const choice = await this.quickInputService.pick([
				{ label: localize('aiChat.currentFile', "Current File or Selection"), current: true },
				{ label: localize('aiChat.searchFiles', "Search Workspace Files…"), current: false },
			], { placeHolder: localize('aiChat.attachChoice', "Choose context to share with the model") });
			if (!choice) { return; }
			if (choice.current) { this.attachCurrentFile(); this.input.focus(); return; }
		}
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

	private modeLabel(mode: AIChatMode): string {
		return mode === 'agent' ? localize('aiChat.modeAgent', "Agent") : mode === 'plan' ? localize('aiChat.modePlan', "Plan") : localize('aiChat.modeChat', "Chat");
	}

	private async pickMode(): Promise<void> {
		const choices: { label: string; description: string; mode: AIChatMode }[] = [
			{ label: this.modeLabel('chat'), description: localize('aiChat.chatHint', "Ask questions and explore attached code"), mode: 'chat' },
			{ label: this.modeLabel('plan'), description: localize('aiChat.planHint', "Create a plan with steps, risks, and validation"), mode: 'plan' },
			{ label: this.modeLabel('agent'), description: localize('aiChat.agentHint', "Read workspace files and propose changes for review"), mode: 'agent' },
		];
		const picked = await this.quickInputService.pick(choices, { placeHolder: localize('aiChat.pickMode', "How would you like to work?"), activeItem: choices.find(choice => choice.mode === this.chatService.activeSession.mode) });
		if (picked) {
			this.chatService.activeSession.mode = picked.mode;
			this.chatService.saveSession();
			this.status.textContent = picked.description;
			this.updateControls();
			this.input.focus();
		}
	}

	private async pickModel(): Promise<void> {
		const connections = this.chatService.connections;
		if (!connections.length) { this.toggleConnection(true); return; }
		const choices = connections.map(connection => ({ label: connection.label || connection.model, description: connection.endpoint, connection }));
		const picked = await this.quickInputService.pick([...choices, { label: localize('aiChat.addModel', "Connect Another Model…"), description: '', connection: undefined }], { placeHolder: localize('aiChat.pickModel', "Choose a model connection"), matchOnDescription: true });
		if (picked?.connection) {
			try {
				await this.chatService.selectConnection(picked.connection);
				this.chatService.activeSession.model = picked.connection.model;
				this.chatService.saveSession();
				this.updateControls();
			} catch (error) { this.showError(error); }
		} else if (picked) { this.toggleConnection(true); }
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
			await this.chatService.testConnection(this.readConnection(), this.keyInput.value, source.token);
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

	private renderMessage(view: IResponseView): void {
		view.codeActions.clear();
		const content = view.content.replace(/^```ide-tool[^\S\r\n]*\r?\n[\s\S]*?(?:^```[^\S\r\n]*$|$(?![\s\S]))/gm, localize('aiChat.toolRequest', "> Workspace tool request"));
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
		view.copyButton.disabled = !view.content;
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
		dom.append(card, dom.$('strong', { dir: 'ltr' }, basename(proposal.resource)));
		const state = dom.append(card, dom.$('p', undefined, localize('aiChat.proposalPending', "Proposed change · review before applying")));
		const actions = dom.append(card, dom.$('.ai-chat-connection-actions'));
		const preview = this.button(actions, localize('aiChat.reviewDiff', "Review Diff"), Codicon.diff, () => { void this.chatService.tools.preview(proposal).catch(error => this.showError(error)); }, false, this.messageDisposables);
		const accept = this.button(actions, localize('aiChat.accept', "Accept"), Codicon.check, () => {
			accept.disabled = true;
			reject.disabled = true;
			void this.chatService.tools.accept(proposal).then(() => {
				if (proposal.state !== 'accepted') { accept.disabled = false; reject.disabled = false; return; }
				state.textContent = localize('aiChat.applied', "Applied · use Undo in the editor to revert");
				preview.disabled = true;
				reject.disabled = true;
				if (stored) { stored.state = 'accepted'; }
				session.messages.push({ role: 'user', content: `IDE review result: The user accepted the proposed edit to ${proposal.resource.toString()}.` });
				this.chatService.saveSession();
			}, error => { accept.disabled = false; reject.disabled = false; this.showError(error); });
		}, false, this.messageDisposables);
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
		this.request.value?.cancel();
		this.connectionTest.value?.cancel();
		super.dispose();
	}
}
