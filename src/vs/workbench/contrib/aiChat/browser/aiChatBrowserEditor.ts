/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IReference, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { isWeb } from '../../../../base/common/platform.js';
import { basename, dirname, joinPath } from '../../../../base/common/resources.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { IResolvedTextEditorModel, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr, IContextKey, IContextKeyService, RawContextKey } from '../../../../platform/contextkey/common/contextkey.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { getDefaultHoverDelegate } from '../../../../base/browser/ui/hover/hoverDelegateFactory.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../browser/editor.js';
import { EditorPane } from '../../../browser/parts/editor/editorPane.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorSerializer, IUntypedEditorInput } from '../../../common/editor.js';
import { EditorInput } from '../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../services/editor/common/editorGroupsService.js';
import { IEditorService, SIDE_GROUP } from '../../../services/editor/common/editorService.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { IWebviewElement, IWebviewService } from '../../webview/browser/webview.js';
import { IAIChatService } from './aiChatService.js';
import { IAIChatAttachment } from '../common/aiChatSession.js';

export const CONTEXT_AI_CHAT_BROWSER_COMMENT_ACTIVE = new RawContextKey<boolean>('aiChatBrowserCommentActive', false, localize('aiChat.browserCommentContext', "Whether page element commenting mode is active in Meri Live Browser"));

export interface IAIChatBrowserElementPayload {
	readonly elementId: string;
	readonly comment: string;
	readonly url?: string;
	readonly sourcePath?: string;
	readonly tagName?: string;
	readonly id?: string;
	readonly classNames?: readonly string[];
	readonly ancestors?: readonly { tagName: string; id?: string; classNames?: readonly string[] }[];
	readonly outerHTML?: string;
	readonly innerText?: string;
	readonly computedStyle?: string;
	readonly dimensions?: { top: number; left: number; width: number; height: number };
	readonly region?: { leftPct: number; topPct: number; widthPct: number; heightPct: number };
}

export interface IAIChatOpenBrowserArgs {
	readonly resource?: URI | string;
	readonly url?: string;
	readonly sideBySide?: boolean;
}

interface IBrowserHistoryEntry {
	readonly resource?: URI;
	readonly url?: string;
}

export class AIChatBrowserEditorInput extends EditorInput {
	static readonly ID = 'workbench.input.aiChatBrowser';
	private readonly targetChanged = this._register(new Emitter<void>());
	readonly onDidChangeTarget = this.targetChanged.event;

	private _workspaceResource?: URI;
	private _targetUrl?: string;

	constructor(workspaceResource?: URI, targetUrl?: string) {
		super();
		this._workspaceResource = workspaceResource;
		this._targetUrl = targetUrl;
	}

	override get typeId(): string { return AIChatBrowserEditorInput.ID; }
	override get resource(): URI | undefined {
		return this._workspaceResource ?? (this._targetUrl ? URI.parse(this._targetUrl) : undefined);
	}

	get workspaceResource(): URI | undefined { return this._workspaceResource; }
	get targetUrl(): string | undefined { return this._targetUrl; }

	setTarget(target: IBrowserHistoryEntry): void {
		this._workspaceResource = target.resource;
		this._targetUrl = target.url;
		this._onDidChangeLabel.fire();
		this.targetChanged.fire();
	}

	override getName(): string {
		if (this._workspaceResource) {
			return localize('aiChat.browserPreviewName', "Preview · {0}", basename(this._workspaceResource));
		}
		if (this._targetUrl) {
			try {
				const parsed = new URL(this._targetUrl);
				return parsed.host || this._targetUrl;
			} catch {
				return this._targetUrl;
			}
		}
		return localize('aiChat.browserDefaultName', "Live Browser");
	}

	override getDescription(): string | undefined {
		if (this._workspaceResource) {
			return this._workspaceResource.path;
		}
		return this._targetUrl;
	}

	override getIcon(): ThemeIcon { return Codicon.globe; }

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		if (this === other) { return true; }
		if (!(other instanceof AIChatBrowserEditorInput)) { return false; }
		if (this._workspaceResource && other._workspaceResource) {
			return this._workspaceResource.toString() === other._workspaceResource.toString();
		}
		if (this._targetUrl && other._targetUrl) {
			return this._targetUrl === other._targetUrl;
		}
		return !this._workspaceResource && !this._targetUrl && !other._workspaceResource && !other._targetUrl;
	}
}

export class AIChatBrowserSerializer implements IEditorSerializer {
	canSerialize(input: EditorInput): boolean {
		return input instanceof AIChatBrowserEditorInput;
	}

	serialize(input: AIChatBrowserEditorInput): string {
		return JSON.stringify({
			resource: input.workspaceResource?.toString(),
			url: input.targetUrl,
		});
	}

	deserialize(instantiationService: IInstantiationService, serialized: string): AIChatBrowserEditorInput {
		try {
			const data = JSON.parse(serialized) as { resource?: string; url?: string };
			return instantiationService.createInstance(
				AIChatBrowserEditorInput,
				data.resource ? URI.parse(data.resource) : undefined,
				data.url,
			);
		} catch {
			return instantiationService.createInstance(AIChatBrowserEditorInput, undefined, undefined);
		}
	}
}

export class AIChatBrowserEditor extends EditorPane {
	static readonly ID = 'workbench.editor.aiChatBrowser';

	private root!: HTMLElement;
	private toolbar!: HTMLElement;
	private backButton!: HTMLButtonElement;
	private forwardButton!: HTMLButtonElement;
	private reloadButton!: HTMLButtonElement;
	private urlForm!: HTMLFormElement;
	private urlInput!: HTMLInputElement;
	private mobileButton!: HTMLButtonElement;
	private commentButton!: HTMLButtonElement;
	private pinCountBadge!: HTMLElement;
	private externalButton!: HTMLButtonElement;
	private inspectBanner!: HTMLElement;
	private stage!: HTMLElement;
	private viewportFrame!: HTMLElement;
	private emptyState!: HTMLElement;
	private areaOverlay!: HTMLElement;

	private readonly inputListeners = this._register(new DisposableStore());
	private readonly frameDisposables = this._register(new DisposableStore());
	private readonly targetModelDisposables = this._register(new MutableDisposable<DisposableStore>());
	private watchedModelUri: string | undefined;
	private readonly activeCommentPins = new Map<string, { num: number; elementId: string; uri: string }>();
	private readonly commentContextKey: IContextKey<boolean>;

	private currentIframe: HTMLIFrameElement | undefined;
	private currentWebview: IWebviewElement | undefined;
	private history: IBrowserHistoryEntry[] = [];
	private historyIndex = -1;
	private isInspectMode = false;
	private isMobileViewport = false;
	private nextPinNumber = 1;
	private reloadDebounce: number | undefined;
	private areaDragStart: { x: number; y: number } | undefined;
	private areaSelectionBox: HTMLElement | undefined;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@IFileService private readonly fileService: IFileService,
		@ITextModelService private readonly textModelService: ITextModelService,
		@IWorkspaceContextService private readonly workspaceService: IWorkspaceContextService,
		@IAIChatService private readonly aiChatService: IAIChatService,
		@IViewsService private readonly viewsService: IViewsService,
		@IOpenerService private readonly openerService: IOpenerService,
		@IWebviewService private readonly webviewService: IWebviewService,
		@IHoverService private readonly hoverService: IHoverService,
		@IContextKeyService contextKeyService: IContextKeyService,
	) {
		super(AIChatBrowserEditor.ID, group, telemetryService, themeService, storageService);
		this.commentContextKey = CONTEXT_AI_CHAT_BROWSER_COMMENT_ACTIVE.bindTo(contextKeyService);
		this._register(aiChatService.onDidRemoveSessionAttachment(attachment => {
			if (attachment.elementId) {
				this.activeCommentPins.delete(attachment.elementId);
				this.syncPinsToPreview();
			}
		}));
		this._register(aiChatService.onDidSendSessionAttachments(sent => {
			let changed = false;
			for (const item of sent) {
				if (item.elementId && this.activeCommentPins.delete(item.elementId)) {
					changed = true;
				}
			}
			if (changed) {
				this.setInspectMode(false);
				this.syncPinsToPreview();
			}
		}));
	}

	protected createEditor(parent: HTMLElement): void {
		this.root = dom.append(parent, dom.$('.ai-chat-browser', { tabindex: '0' }));
		this.toolbar = dom.append(this.root, dom.$('.ai-chat-browser-toolbar'));

		const nav = dom.append(this.toolbar, dom.$('.ai-chat-browser-nav'));
		this.backButton = this.makeToolbarButton(nav, localize('aiChat.browserBack', "Back"), Codicon.arrowLeft, () => this.goBack());
		this.forwardButton = this.makeToolbarButton(nav, localize('aiChat.browserForward', "Forward"), Codicon.arrowRight, () => this.goForward());
		this.reloadButton = this.makeToolbarButton(nav, localize('aiChat.browserReload', "Reload"), Codicon.refresh, () => { void this.reloadCurrentPage(); });

		this.urlForm = dom.append(this.toolbar, dom.$('form.ai-chat-browser-url-form')) as HTMLFormElement;
		const urlIcon = dom.append(this.urlForm, dom.$(`span.ai-chat-browser-url-icon${ThemeIcon.asCSSSelector(Codicon.globe)}`, { 'aria-hidden': 'true' }));
		urlIcon.setAttribute('aria-hidden', 'true');
		this.urlInput = dom.append(this.urlForm, dom.$('input.ai-chat-browser-url-input', {
			type: 'text',
			placeholder: localize('aiChat.browserUrlPlaceholder', "Workspace HTML path (e.g. login.html) or http://localhost:PORT"),
			'aria-label': localize('aiChat.browserUrlLabel', "Preview address or file path"),
		})) as HTMLInputElement;
		this._register(dom.addDisposableListener(this.urlForm, dom.EventType.SUBMIT, event => {
			event.preventDefault();
			void this.navigateFromInput(this.urlInput.value);
		}));

		const actions = dom.append(this.toolbar, dom.$('.ai-chat-browser-actions'));
		this.commentButton = this.makeToolbarButton(
			actions,
			localize('aiChat.commentOnPageTooltip', "Comment on part of the page (Ctrl+Shift+C)"),
			Codicon.comment,
			() => this.toggleInspectMode(),
		);
		this.commentButton.classList.add('ai-chat-browser-comment-btn');
		this.pinCountBadge = dom.append(this.commentButton, dom.$('span.ai-chat-browser-pin-badge'));
		this.pinCountBadge.hidden = true;

		this.mobileButton = this.makeToolbarButton(
			actions,
			localize('aiChat.browserMobileToggle', "Toggle Mobile / Desktop Viewport"),
			Codicon.deviceMobile,
			() => this.toggleMobileViewport(),
		);
		this.externalButton = this.makeToolbarButton(
			actions,
			localize('aiChat.browserOpenExternal', "Open in System Browser"),
			Codicon.linkExternal,
			() => { void this.openExternal(); },
		);

		this.inspectBanner = dom.append(this.root, dom.$('.ai-chat-browser-inspect-banner'));
		this.inspectBanner.hidden = true;
		dom.append(this.inspectBanner, dom.$(`span${ThemeIcon.asCSSSelector(Codicon.inspect)}`, { 'aria-hidden': 'true' }));
		dom.append(this.inspectBanner, dom.$('span.ai-chat-browser-inspect-text', undefined, localize('aiChat.browserInspectHint', "Comment mode active — hover & click any element on the page to annotate it for Meri (Esc to exit)")));
		const stopInspectBtn = dom.append(this.inspectBanner, dom.$('button.ai-chat-browser-banner-close', { type: 'button' }, localize('aiChat.doneInspecting', "Done"))) as HTMLButtonElement;
		this._register(dom.addDisposableListener(stopInspectBtn, dom.EventType.CLICK, () => this.setInspectMode(false)));

		this.stage = dom.append(this.root, dom.$('.ai-chat-browser-stage'));
		this.viewportFrame = dom.append(this.stage, dom.$('.ai-chat-browser-viewport'));
		this.emptyState = dom.append(this.viewportFrame, dom.$('.ai-chat-browser-empty'));
		this.renderEmptyState();

		this.areaOverlay = dom.append(this.viewportFrame, dom.$('.ai-chat-browser-area-overlay'));
		this.areaOverlay.hidden = true;
		this.areaSelectionBox = dom.append(this.areaOverlay, dom.$('.ai-chat-browser-area-rect'));
		this.areaSelectionBox.hidden = true;
		this.bindAreaOverlayEvents();

		const win = dom.getWindow(this.root);
		this._register(dom.addDisposableListener(win, 'message', (event: MessageEvent) => {
			if (this.currentIframe && event.source === this.currentIframe.contentWindow) {
				this.handlePickerMessage(event.data);
			}
		}));
		this._register(this.fileService.onDidFilesChange(event => {
			const browserInput = this.input instanceof AIChatBrowserEditorInput ? this.input : undefined;
			const target = browserInput?.workspaceResource;
			if (!target) { return; }
			const dir = dirname(target);
			if (event.affects(target) || event.affects(dir)) {
				this.scheduleWorkspaceReload();
			}
		}));
	}

	private makeToolbarButton(parent: HTMLElement, tooltip: string, icon: ThemeIcon, onClick: () => void): HTMLButtonElement {
		const button = dom.append(parent, dom.$('button.ai-chat-browser-btn', {
			type: 'button',
			'aria-label': tooltip,
		})) as HTMLButtonElement;
		dom.append(button, dom.$(`span${ThemeIcon.asCSSSelector(icon)}`, { 'aria-hidden': 'true' }));
		this._register(this.hoverService.setupManagedHover(getDefaultHoverDelegate('mouse'), button, tooltip));
		this._register(dom.addDisposableListener(button, dom.EventType.CLICK, () => onClick()));
		return button;
	}

	override async setInput(input: EditorInput, options: undefined, context: unknown, token: import('../../../../base/common/cancellation.js').CancellationToken): Promise<void> {
		await super.setInput(input, options, context as never, token);
		this.inputListeners.clear();
		if (!(input instanceof AIChatBrowserEditorInput)) {
			return;
		}
		this.inputListeners.add(input.onDidChangeTarget(() => {
			this.syncEntryIntoHistory({ resource: input.workspaceResource, url: input.targetUrl });
			void this.reloadCurrentPage();
		}));
		this.syncEntryIntoHistory({ resource: input.workspaceResource, url: input.targetUrl });
		await this.reloadCurrentPage();
	}

	private syncEntryIntoHistory(entry: IBrowserHistoryEntry): void {
		const current = this.history[this.historyIndex];
		if (current && current.resource?.toString() === entry.resource?.toString() && current.url === entry.url) {
			return;
		}
		if (entry.resource || entry.url) {
			this.history = this.history.slice(0, this.historyIndex + 1);
			this.history.push(entry);
			this.historyIndex = this.history.length - 1;
		}
		this.updateNavButtons();
	}

	private updateNavButtons(): void {
		this.backButton.disabled = this.historyIndex <= 0;
		this.forwardButton.disabled = this.historyIndex < 0 || this.historyIndex >= this.history.length - 1;
		const current = this.input instanceof AIChatBrowserEditorInput ? this.input : undefined;
		this.reloadButton.disabled = !current?.workspaceResource && !current?.targetUrl;
		this.externalButton.disabled = !current?.targetUrl;
	}

	private goBack(): void {
		if (this.historyIndex <= 0) { return; }
		this.historyIndex--;
		const entry = this.history[this.historyIndex];
		if (this.input instanceof AIChatBrowserEditorInput) {
			this.input.setTarget(entry);
		}
		this.updateNavButtons();
	}

	private goForward(): void {
		if (this.historyIndex >= this.history.length - 1) { return; }
		this.historyIndex++;
		const entry = this.history[this.historyIndex];
		if (this.input instanceof AIChatBrowserEditorInput) {
			this.input.setTarget(entry);
		}
		this.updateNavButtons();
	}

	private async navigateFromInput(rawValue: string): Promise<void> {
		const raw = rawValue.trim();
		if (!raw || !(this.input instanceof AIChatBrowserEditorInput)) { return; }
		if (/^https?:\/\//i.test(raw) || /^localhost(:|\/|$)/i.test(raw)) {
			const normalized = /^localhost/i.test(raw) ? `http://${raw}` : raw;
			this.input.setTarget({ url: normalized });
			return;
		}
		const clean = raw.replace(/\\/g, '/').replace(/^\.\//, '');
		const folder = this.workspaceService.getWorkspace().folders[0];
		if (folder) {
			const target = joinPath(folder.uri, clean);
			this.input.setTarget({ resource: target });
		}
	}

	toggleInspectMode(): boolean {
		return this.setInspectMode(!this.isInspectMode);
	}

	setInspectMode(enabled: boolean): boolean {
		this.isInspectMode = enabled;
		this.commentContextKey.set(enabled);
		this.commentButton?.classList.toggle('active', enabled);
		if (this.inspectBanner) {
			this.inspectBanner.hidden = !enabled;
		}
		const current = this.input instanceof AIChatBrowserEditorInput ? this.input : undefined;
		const usesAreaFallback = Boolean(current?.targetUrl && !current.workspaceResource);
		if (this.areaOverlay) {
			this.areaOverlay.hidden = !(enabled && usesAreaFallback);
		}
		this.postToPreview({ source: 'meri-host', type: 'set-inspect', enabled });
		return enabled;
	}

	private toggleMobileViewport(): void {
		this.isMobileViewport = !this.isMobileViewport;
		this.mobileButton.classList.toggle('active', this.isMobileViewport);
		this.viewportFrame.classList.toggle('mobile', this.isMobileViewport);
	}

	private async openExternal(): Promise<void> {
		const current = this.input instanceof AIChatBrowserEditorInput ? this.input : undefined;
		if (current?.targetUrl) {
			await this.openerService.open(URI.parse(current.targetUrl), { openExternal: true });
		}
	}

	private scheduleWorkspaceReload(): void {
		const win = dom.getWindow(this.root);
		if (this.reloadDebounce !== undefined) {
			win.clearTimeout(this.reloadDebounce);
		}
		this.reloadDebounce = win.setTimeout(() => {
			this.reloadDebounce = undefined;
			void this.reloadCurrentPage();
		}, 180);
	}

	async reloadCurrentPage(): Promise<void> {
		this.frameDisposables.clear();
		this.currentIframe = undefined;
		this.currentWebview = undefined;
		this.clearPreviewNodes();
		this.updateNavButtons();

		const browserInput = this.input instanceof AIChatBrowserEditorInput ? this.input : undefined;
		if (!browserInput) {
			void this.watchTargetModel(undefined);
			this.emptyState.hidden = false;
			return;
		}
		if (browserInput.workspaceResource) {
			void this.watchTargetModel(browserInput.workspaceResource);
			this.urlInput.value = basename(browserInput.workspaceResource);
			this.emptyState.hidden = true;
			await this.renderWorkspaceHtml(browserInput.workspaceResource);
			return;
		}
		if (browserInput.targetUrl) {
			void this.watchTargetModel(undefined);
			this.urlInput.value = browserInput.targetUrl;
			this.emptyState.hidden = true;
			this.renderExternalUrl(browserInput.targetUrl);
			return;
		}
		void this.watchTargetModel(undefined);
		this.urlInput.value = '';
		this.emptyState.hidden = false;
	}

	private async watchTargetModel(resource: URI | undefined): Promise<void> {
		const nextKey = resource?.toString();
		if (nextKey === this.watchedModelUri) {
			return;
		}
		this.watchedModelUri = nextKey;
		this.targetModelDisposables.clear();
		if (!resource) {
			return;
		}
		const store = new DisposableStore();
		this.targetModelDisposables.value = store;
		let ref: IReference<IResolvedTextEditorModel> | undefined;
		try {
			ref = await this.textModelService.createModelReference(resource);
			if (this.watchedModelUri !== nextKey) {
				ref.dispose();
				return;
			}
			store.add(ref);
			store.add(ref.object.textEditorModel.onDidChangeContent(() => this.scheduleWorkspaceReload()));
		} catch {
			ref?.dispose();
		}
	}

	private clearPreviewNodes(): void {
		const toRemove: ChildNode[] = [];
		for (let i = 0; i < this.viewportFrame.childNodes.length; i++) {
			const child = this.viewportFrame.childNodes[i];
			if (child !== this.emptyState && child !== this.areaOverlay) {
				toRemove.push(child);
			}
		}
		for (const node of toRemove) {
			node.remove();
		}
	}

	private async renderWorkspaceHtml(resource: URI): Promise<void> {
		let htmlContent = '';
		try {
			const ref = await this.textModelService.createModelReference(resource);
			try {
				htmlContent = ref.object.textEditorModel.getValue();
			} finally {
				ref.dispose();
			}
		} catch {
			try {
				const file = await this.fileService.readFile(resource);
				htmlContent = file.value.toString();
			} catch (err) {
				const errBox = dom.append(this.viewportFrame, dom.$('.ai-chat-browser-error'));
				errBox.textContent = localize('aiChat.browserLoadError', "Could not load preview for {0}: {1}", basename(resource), err instanceof Error ? err.message : String(err));
				return;
			}
		}

		const assembled = await this.assembleHtmlWithInspector(htmlContent, resource);
		const win = dom.getWindow(this.root);
		if (isWeb) {
			const iframe = dom.append(this.viewportFrame, dom.$('iframe.ai-chat-browser-frame', {
				title: basename(resource),
				sandbox: 'allow-scripts allow-forms allow-modals',
			})) as HTMLIFrameElement;
			try {
				iframe.setAttribute('srcdoc', assembled);
				this.frameDisposables.add(toDisposable(() => iframe.remove()));
				this.currentIframe = iframe;
				this.frameDisposables.add(dom.addDisposableListener(iframe, 'load', () => {
					this.postToPreview({ source: 'meri-host', type: 'set-inspect', enabled: this.isInspectMode });
					this.syncPinsToPreview();
				}));
				return;
			} catch {
				iframe.remove();
			}
		}

		const webview = this.frameDisposables.add(this.webviewService.createWebviewElement({
			providedViewType: 'meri.liveBrowser',
			title: basename(resource),
			options: {},
			contentOptions: { allowScripts: true, allowForms: true },
			extension: undefined,
		}));
		const host = dom.append(this.viewportFrame, dom.$('.ai-chat-browser-webview-host'));
		this.frameDisposables.add(toDisposable(() => host.remove()));
		webview.mountTo(host, win as never);
		webview.setHtml(assembled);
		this.frameDisposables.add(webview.onMessage(e => this.handlePickerMessage(e.message)));
		this.currentWebview = webview;
		this.setInspectMode(this.isInspectMode);
	}

	private renderExternalUrl(url: string): void {
		const iframe = dom.append(this.viewportFrame, dom.$('iframe.ai-chat-browser-frame', {
			title: url,
			src: url,
		})) as HTMLIFrameElement;
		this.frameDisposables.add(toDisposable(() => iframe.remove()));
		this.currentIframe = iframe;
		if (this.areaOverlay) {
			this.areaOverlay.hidden = !this.isInspectMode;
		}
	}

	private async assembleHtmlWithInspector(rawHtml: string, resource: URI): Promise<string> {
		let html = rawHtml;
		const baseDir = dirname(resource);

		// Inline relative local stylesheet links so CSS works cleanly inside sandboxed srcdoc.
		const cssMatches = [...html.matchAll(/<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi)];
		for (const match of cssMatches) {
			const href = match[1]?.trim();
			if (!href || /^https?:|^data:|^\/\//i.test(href)) { continue; }
			try {
				const cssUri = joinPath(baseDir, href);
				if (this.workspaceService.isInsideWorkspace(cssUri)) {
					const cssText = (await this.fileService.readFile(cssUri)).value.toString();
					html = html.replace(match[0], () => `<style data-meri-src="${escapeHtmlAttr(href)}">\n${cssText}\n</style>`);
				}
			} catch { /* Leave external or missing link tags untouched. */ }
		}

		// Inline relative local scripts inside workspace cleanly.
		const jsMatches = [...html.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi)];
		for (const match of jsMatches) {
			const src = match[1]?.trim();
			if (!src || /^https?:|^data:|^\/\//i.test(src)) { continue; }
			try {
				const jsUri = joinPath(baseDir, src);
				if (this.workspaceService.isInsideWorkspace(jsUri)) {
					const jsText = (await this.fileService.readFile(jsUri)).value.toString();
					html = html.replace(match[0], () => `<script data-meri-src="${escapeHtmlAttr(src)}">\n${jsText}\n</script>`);
				}
			} catch { /* Leave external or missing scripts untouched. */ }
		}

		const sourceLabel = this.workspaceService.getWorkspace().folders[0]
			? resource.path.replace(this.workspaceService.getWorkspace().folders[0].uri.path + '/', '')
			: basename(resource);
		const inspectorTag = `<script>${buildPageInspectorScript(sourceLabel)}</script>`;
		if (/<\/body>/i.test(html)) {
			return html.replace(/<\/body>/i, `${inspectorTag}\n</body>`);
		}
		return `${html}\n${inspectorTag}`;
	}

	private renderEmptyState(): void {
		dom.clearNode(this.emptyState);
		const wrap = dom.append(this.emptyState, dom.$('.ai-chat-browser-empty-card'));
		dom.append(wrap, dom.$(`span.ai-chat-browser-empty-icon${ThemeIcon.asCSSSelector(Codicon.globe)}`, { 'aria-hidden': 'true' }));
		dom.append(wrap, dom.$('h3', undefined, localize('aiChat.browserWelcomeTitle', "Meri Live Browser")));
		dom.append(wrap, dom.$('p', undefined, localize('aiChat.browserWelcomeSubtitle', "Preview workspace HTML pages or localhost apps and use Ctrl+Shift+C (Comment on part of the page) to pinpoint any UI element for Meri.")));
	}

	private postToPreview(message: unknown): void {
		if (this.currentWebview) {
			void this.currentWebview.postMessage(message);
		} else if (this.currentIframe?.contentWindow) {
			this.currentIframe.contentWindow.postMessage(message, '*');
		}
	}

	private syncPinsToPreview(): void {
		const activePins = [...this.activeCommentPins.values()].map(pin => ({ elementId: pin.elementId, num: pin.num }));
		this.pinCountBadge.hidden = activePins.length === 0;
		this.pinCountBadge.textContent = String(activePins.length);
		this.postToPreview({ source: 'meri-host', type: 'sync-pins', pins: activePins });
	}

	private handlePickerMessage(raw: unknown): void {
		if (!raw || typeof raw !== 'object') { return; }
		const msg = raw as Record<string, unknown>;
		if (msg.source !== 'meri-browser-picker') { return; }
		if (msg.type === 'exit-inspect') {
			this.setInspectMode(false);
			return;
		}
		if (msg.type === 'remove-comment' && typeof msg.elementId === 'string') {
			const existing = this.activeCommentPins.get(msg.elementId);
			if (existing) {
				this.activeCommentPins.delete(msg.elementId);
				this.syncPinsToPreview();
			}
			return;
		}
		if (msg.type === 'add-comment' && typeof msg.elementId === 'string' && typeof msg.comment === 'string') {
			const current = this.input instanceof AIChatBrowserEditorInput ? this.input : undefined;
			const payload: IAIChatBrowserElementPayload = {
				elementId: msg.elementId,
				comment: msg.comment,
				sourcePath: current?.workspaceResource ? relativePathForWorkspace(this.workspaceService, current.workspaceResource) : undefined,
				url: current?.targetUrl ?? (typeof msg.url === 'string' ? msg.url : undefined),
				tagName: typeof msg.tagName === 'string' ? msg.tagName : undefined,
				id: typeof msg.id === 'string' ? msg.id : undefined,
				classNames: Array.isArray(msg.classNames) ? msg.classNames.filter((c): c is string => typeof c === 'string') : undefined,
				ancestors: Array.isArray(msg.ancestors) ? msg.ancestors as IAIChatBrowserElementPayload['ancestors'] : undefined,
				outerHTML: typeof msg.outerHTML === 'string' ? msg.outerHTML : undefined,
				innerText: typeof msg.innerText === 'string' ? msg.innerText : undefined,
				computedStyle: typeof msg.computedStyle === 'string' ? msg.computedStyle : undefined,
				dimensions: (msg.dimensions && typeof msg.dimensions === 'object') ? msg.dimensions as IAIChatBrowserElementPayload['dimensions'] : undefined,
			};
			const pinNum = this.nextPinNumber++;
			const attachment = formatBrowserElementAttachment(payload, pinNum);
			this.activeCommentPins.set(payload.elementId, { num: pinNum, elementId: payload.elementId, uri: attachment.uri });
			this.syncPinsToPreview();
			void this.attachElementToChat(attachment);
		}
	}

	private bindAreaOverlayEvents(): void {
		this._register(dom.addDisposableListener(this.areaOverlay, dom.EventType.POINTER_DOWN, (e: PointerEvent) => {
			if (e.target !== this.areaOverlay) { return; }
			const rect = this.areaOverlay.getBoundingClientRect();
			this.areaDragStart = { x: e.clientX - rect.left, y: e.clientY - rect.top };
			if (this.areaSelectionBox) {
				this.areaSelectionBox.hidden = false;
				this.areaSelectionBox.style.left = `${this.areaDragStart.x}px`;
				this.areaSelectionBox.style.top = `${this.areaDragStart.y}px`;
				this.areaSelectionBox.style.width = '1px';
				this.areaSelectionBox.style.height = '1px';
			}
		}));
		this._register(dom.addDisposableListener(this.areaOverlay, dom.EventType.POINTER_MOVE, (e: PointerEvent) => {
			if (!this.areaDragStart || !this.areaSelectionBox) { return; }
			const rect = this.areaOverlay.getBoundingClientRect();
			const curX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
			const curY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
			this.areaSelectionBox.style.left = `${Math.min(this.areaDragStart.x, curX)}px`;
			this.areaSelectionBox.style.top = `${Math.min(this.areaDragStart.y, curY)}px`;
			this.areaSelectionBox.style.width = `${Math.max(4, Math.abs(curX - this.areaDragStart.x))}px`;
			this.areaSelectionBox.style.height = `${Math.max(4, Math.abs(curY - this.areaDragStart.y))}px`;
		}));
		this._register(dom.addDisposableListener(this.areaOverlay, dom.EventType.POINTER_UP, (e: PointerEvent) => {
			if (!this.areaDragStart) { return; }
			const rect = this.areaOverlay.getBoundingClientRect();
			const endX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
			const endY = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
			const start = this.areaDragStart;
			this.areaDragStart = undefined;
			const left = Math.min(start.x, endX);
			const top = Math.min(start.y, endY);
			const width = Math.max(48, Math.abs(endX - start.x));
			const height = Math.max(36, Math.abs(endY - start.y));
			this.promptAreaComment({
				left, top, width, height,
				leftPct: Math.round((left / Math.max(1, rect.width)) * 100),
				topPct: Math.round((top / Math.max(1, rect.height)) * 100),
				widthPct: Math.round((width / Math.max(1, rect.width)) * 100),
				heightPct: Math.round((height / Math.max(1, rect.height)) * 100),
			});
		}));
	}

	private promptAreaComment(region: { left: number; top: number; width: number; height: number; leftPct: number; topPct: number; widthPct: number; heightPct: number }): void {
		const existing = this.areaOverlay.lastElementChild;
		if (existing && dom.isHTMLElement(existing) && existing.classList.contains('ai-chat-browser-area-popover')) {
			existing.remove();
		}
		const popover = dom.append(this.areaOverlay, dom.$('.ai-chat-browser-area-popover'));
		popover.style.left = `${Math.min(Math.max(12, region.left), Math.max(12, this.areaOverlay.clientWidth - 280))}px`;
		popover.style.top = `${Math.min(Math.max(12, region.top + region.height + 8), Math.max(12, this.areaOverlay.clientHeight - 130))}px`;
		const input = dom.append(popover, dom.$('input.ai-chat-browser-area-input', {
			type: 'text',
			placeholder: localize('aiChat.areaCommentPlaceholder', "Comment on this part of the page…"),
			dir: 'auto',
		})) as HTMLInputElement;
		const row = dom.append(popover, dom.$('.ai-chat-browser-area-actions'));
		const addBtn = dom.append(row, dom.$('button.ai-chat-browser-area-submit', { type: 'button' }, localize('aiChat.addComment', "Add to Chat"))) as HTMLButtonElement;
		const cancelBtn = dom.append(row, dom.$('button.ai-chat-browser-area-cancel', { type: 'button' }, localize('aiChat.cancelComment', "Cancel"))) as HTMLButtonElement;
		const closePopover = () => {
			popover.remove();
			if (this.areaSelectionBox) { this.areaSelectionBox.hidden = true; }
		};
		const submit = () => {
			const comment = input.value.trim();
			if (!comment) { closePopover(); return; }
			const current = this.input instanceof AIChatBrowserEditorInput ? this.input : undefined;
			const elementId = `meri-area-${Date.now()}`;
			const pinNum = this.nextPinNumber++;
			const attachment = formatBrowserElementAttachment({
				elementId,
				comment,
				url: current?.targetUrl,
				region: { leftPct: region.leftPct, topPct: region.topPct, widthPct: region.widthPct, heightPct: region.heightPct },
			}, pinNum);
			this.activeCommentPins.set(elementId, { num: pinNum, elementId, uri: attachment.uri });
			this.syncPinsToPreview();
			closePopover();
			this.setInspectMode(false);
			void this.attachElementToChat(attachment);
		};
		addBtn.addEventListener('click', submit);
		cancelBtn.addEventListener('click', closePopover);
		input.addEventListener('keydown', ev => {
			if (ev.key === 'Enter') { ev.preventDefault(); submit(); }
			else if (ev.key === 'Escape') { ev.preventDefault(); closePopover(); }
		});
		input.focus();
	}

	private async attachElementToChat(attachment: IAIChatAttachment): Promise<void> {
		this.aiChatService.enqueueExternalAttachment(attachment);
		await this.viewsService.openView('workbench.view.aiChat.chat', true);
	}

	layout(dimension: dom.Dimension): void {
		if (!this.root) { return; }
		this.root.style.width = `${dimension.width}px`;
		this.root.style.height = `${dimension.height}px`;
	}

	override focus(): void {
		super.focus();
		this.root?.focus();
	}
}

export function formatBrowserElementAttachment(payload: IAIChatBrowserElementPayload, pinNumber?: number): IAIChatAttachment {
	const cls = payload.classNames?.length ? `.${payload.classNames.slice(0, 2).join('.')}` : '';
	const idPart = payload.id ? `#${payload.id}` : '';
	const tag = payload.tagName ? payload.tagName.toLowerCase() : (payload.region ? 'page-region' : 'element');
	const shortName = `<${tag}${idPart || cls}>`;
	const pinPrefix = typeof pinNumber === 'number' ? `[#${pinNumber}] ` : '';
	const label = `${pinPrefix}${shortName}`;

	const htmlPath = payload.ancestors?.length
		? payload.ancestors.map(a => `${a.tagName.toLowerCase()}${a.id ? `#${a.id}` : ''}${a.classNames?.length ? `.${a.classNames.slice(0, 2).join('.')}` : ''}`).join(' > ')
		: undefined;

	const lines: string[] = [
		'Attached Element Context from Integrated Browser',
		`User Comment: ${payload.comment}`,
		`Element: ${shortName}${cls && idPart ? ` (${cls})` : ''}`,
	];
	if (payload.sourcePath) {
		lines.push(`Workspace Source File: ${payload.sourcePath}`);
	}
	if (payload.url) {
		lines.push(`Page URL: ${payload.url}`);
	}
	if (htmlPath) {
		lines.push(`HTML Path: ${htmlPath}`);
	}
	if (payload.dimensions) {
		lines.push(`Dimensions: ${Math.round(payload.dimensions.width)}x${Math.round(payload.dimensions.height)}px at (${Math.round(payload.dimensions.left)}, ${Math.round(payload.dimensions.top)})`);
	}
	if (payload.region) {
		lines.push(`Selected Page Region: left=${payload.region.leftPct}%, top=${payload.region.topPct}%, width=${payload.region.widthPct}%, height=${payload.region.heightPct}%`);
	}
	if (payload.innerText?.trim()) {
		lines.push(`Visible Text: ${JSON.stringify(payload.innerText.trim().slice(0, 300))}`);
	}
	if (payload.outerHTML?.trim()) {
		lines.push(`Outer HTML:\n\`\`\`html\n${payload.outerHTML.slice(0, 3500)}\n\`\`\``);
	}
	if (payload.computedStyle?.trim()) {
		lines.push(`Computed CSS:\n\`\`\`css\n${payload.computedStyle.slice(0, 2000)}\n\`\`\``);
	}

	return {
		uri: `browser-element://${encodeURIComponent(payload.elementId)}`,
		kind: 'element',
		label: label.slice(0, 200),
		detail: payload.comment.slice(0, 280),
		sourcePath: payload.sourcePath,
		elementId: payload.elementId,
		content: lines.join('\n\n').slice(0, 20_000),
	};
}

function relativePathForWorkspace(workspaceService: IWorkspaceContextService, resource: URI): string {
	for (const folder of workspaceService.getWorkspace().folders) {
		const prefix = folder.uri.path.endsWith('/') ? folder.uri.path : folder.uri.path + '/';
		if (resource.path.startsWith(prefix)) {
			return resource.path.slice(prefix.length);
		}
	}
	return basename(resource);
}

function escapeHtmlAttr(value: string): string {
	return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildPageInspectorScript(sourceLabel: string): string {
	return `(() => {
  if (window.__meriPageInspectorReady) return;
  window.__meriPageInspectorReady = true;
  const vscodeApi = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  const post = (payload) => {
    try {
      if (vscodeApi) { vscodeApi.postMessage(payload); }
      else if (window.parent && window.parent !== window) { window.parent.postMessage(payload, '*'); }
    } catch {}
  };

  let inspectEnabled = false;
  let hoveredEl = null;
  let seq = 1;
  const pinnedElements = new Map();

  const overlayRoot = document.createElement('div');
  overlayRoot.id = '__meri_overlay_root';
  overlayRoot.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483645;font-family:system-ui,-apple-system,sans-serif;direction:ltr;';

  const hl = document.createElement('div');
  hl.id = '__meri_hl';
  hl.style.cssText = 'position:fixed;display:none;pointer-events:none;border:2px solid #8b5cf6;background:rgba(139,92,246,0.14);border-radius:4px;box-shadow:0 0 0 1px rgba(255,255,255,0.28);transition:all 60ms ease-out;';

  const badge = document.createElement('div');
  badge.id = '__meri_badge';
  badge.style.cssText = 'position:fixed;display:none;pointer-events:none;background:#1e1b2e;color:#f5f3ff;border:1px solid rgba(167,139,250,0.65);border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;white-space:nowrap;box-shadow:0 4px 12px rgba(0,0,0,0.38);';

  const pinsLayer = document.createElement('div');
  pinsLayer.id = '__meri_pins';
  pinsLayer.style.cssText = 'position:fixed;inset:0;pointer-events:none;';

  overlayRoot.appendChild(hl);
  overlayRoot.appendChild(badge);
  overlayRoot.appendChild(pinsLayer);
  document.documentElement.appendChild(overlayRoot);

  let activePopover = null;
  const closePopover = () => {
    if (activePopover) {
      activePopover.remove();
      activePopover = null;
    }
  };

  const isOverlayNode = (el) => {
    let cur = el;
    while (cur) {
      if (cur.id && typeof cur.id === 'string' && cur.id.startsWith('__meri_')) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const describeAncestors = (el) => {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && chain.length < 8) {
      const cls = typeof cur.className === 'string' ? cur.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3) : [];
      chain.unshift({ tagName: cur.tagName.toLowerCase(), id: cur.id || undefined, classNames: cls });
      cur = cur.parentElement;
    }
    return chain;
  };

  const getComputedCssSummary = (el) => {
    const cs = window.getComputedStyle(el);
    const props = ['display','position','color','background-color','font-size','font-family','font-weight','padding','margin','border-radius','border','text-align','justify-content','align-items','gap','width','height'];
    return props.map(p => p + ': ' + cs.getPropertyValue(p) + ';').join('\\n');
  };

  const showHighlight = (el) => {
    if (!el || isOverlayNode(el)) {
      hl.style.display = 'none';
      badge.style.display = 'none';
      return;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    hl.style.display = 'block';
    hl.style.left = r.left + 'px';
    hl.style.top = r.top + 'px';
    hl.style.width = r.width + 'px';
    hl.style.height = r.height + 'px';
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
    const id = el.id ? '#' + el.id : '';
    badge.textContent = el.tagName.toLowerCase() + id + cls + ' · ' + Math.round(r.width) + 'x' + Math.round(r.height);
    badge.style.display = 'block';
    badge.style.left = Math.max(6, Math.min(window.innerWidth - 180, r.left)) + 'px';
    badge.style.top = (r.top > 28 ? r.top - 24 : r.bottom + 6) + 'px';
  };

  const redrawPins = () => {
    while (pinsLayer.firstChild) pinsLayer.removeChild(pinsLayer.firstChild);
    for (const [elementId, entry] of pinnedElements.entries()) {
      if (!entry.el || !entry.el.isConnected) continue;
      const r = entry.el.getBoundingClientRect();
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.id = '__meri_pin_' + elementId;
      pin.textContent = String(entry.num);
      pin.title = 'Click to remove comment pin #' + entry.num;
      pin.style.cssText = 'position:fixed;pointer-events:auto;width:22px;height:22px;border-radius:999px;border:2px solid #ffffff;background:#7c3aed;color:#ffffff;font-size:11px;font-weight:700;cursor:pointer;box-shadow:0 3px 10px rgba(0,0,0,0.4);display:inline-flex;align-items:center;justify-content:center;padding:0;';
      pin.style.left = Math.max(4, Math.min(window.innerWidth - 26, r.right - 10)) + 'px';
      pin.style.top = Math.max(4, Math.min(window.innerHeight - 26, r.top - 10)) + 'px';
      pin.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        pinnedElements.delete(elementId);
        redrawPins();
        post({ source: 'meri-browser-picker', type: 'remove-comment', elementId });
      });
      pinsLayer.appendChild(pin);
    }
  };

  const openPopoverFor = (el) => {
    closePopover();
    const r = el.getBoundingClientRect();
    const pop = document.createElement('div');
    pop.id = '__meri_popover';
    pop.style.cssText = 'position:fixed;pointer-events:auto;width:280px;background:#18181f;color:#f3f4f6;border:1px solid rgba(167,139,250,0.55);border-radius:12px;padding:10px;box-shadow:0 12px 32px rgba(0,0,0,0.48);font-family:system-ui,-apple-system,sans-serif;z-index:2147483647;';
    pop.style.left = Math.max(8, Math.min(window.innerWidth - 294, r.left)) + 'px';
    const preferTop = r.bottom + 140 > window.innerHeight && r.top > 150;
    pop.style.top = (preferTop ? Math.max(8, r.top - 134) : Math.min(window.innerHeight - 136, r.bottom + 8)) + 'px';

    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;font-size:11px;font-weight:600;color:#c4b5fd;';
    const id = el.id ? '#' + el.id : '';
    hdr.textContent = '<' + el.tagName.toLowerCase() + id + '> · Comment for Meri';

    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.dir = 'auto';
    ta.placeholder = 'Tell Meri what to change here…';
    ta.style.cssText = 'width:100%;box-sizing:border-box;resize:none;border-radius:8px;border:1px solid rgba(255,255,255,0.16);background:#101016;color:#f9fafb;padding:7px 9px;font:inherit;font-size:12px;line-height:1.45;outline:none;';

    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;justify-content:flex-end;gap:6px;margin-top:8px;';

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'padding:4px 10px;border-radius:6px;border:1px solid rgba(255,255,255,0.14);background:transparent;color:#d1d5db;font-size:11px;cursor:pointer;';

    const submit = document.createElement('button');
    submit.type = 'button';
    submit.textContent = 'Add Comment';
    submit.style.cssText = 'padding:4px 11px;border-radius:6px;border:none;background:#7c3aed;color:#ffffff;font-size:11px;font-weight:600;cursor:pointer;';

    const send = () => {
      const comment = ta.value.trim();
      if (!comment) { closePopover(); return; }
      const elementId = 'meri-el-' + (seq++) + '-' + Date.now();
      const num = pinnedElements.size + 1;
      pinnedElements.set(elementId, { el, num });
      redrawPins();
      const ancestors = describeAncestors(el);
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\\s+/).filter(Boolean) : [];
      post({
        source: 'meri-browser-picker',
        type: 'add-comment',
        elementId,
        comment,
        url: ${JSON.stringify(sourceLabel)},
        tagName: el.tagName.toLowerCase(),
        id: el.id || undefined,
        classNames: cls,
        ancestors,
        outerHTML: (el.outerHTML || '').slice(0, 3500),
        innerText: (el.innerText || el.textContent || '').trim().slice(0, 400),
        computedStyle: getComputedCssSummary(el),
        dimensions: { top: r.top, left: r.left, width: r.width, height: r.height },
      });
      closePopover();
    };

    cancel.addEventListener('click', closePopover);
    submit.addEventListener('click', send);
    ta.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); send(); }
      else if (ev.key === 'Escape') { ev.preventDefault(); closePopover(); }
    });

    bar.appendChild(cancel);
    bar.appendChild(submit);
    pop.appendChild(hdr);
    pop.appendChild(ta);
    pop.appendChild(bar);
    overlayRoot.appendChild(pop);
    activePopover = pop;
    ta.focus();
  };

  document.addEventListener('pointermove', (ev) => {
    if (!inspectEnabled || activePopover) return;
    const target = document.elementFromPoint(ev.clientX, ev.clientY);
    if (target && !isOverlayNode(target)) {
      hoveredEl = target;
      showHighlight(target);
    }
  }, true);

  document.addEventListener('click', (ev) => {
    if (!inspectEnabled) return;
    if (isOverlayNode(ev.target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    const target = hoveredEl || document.elementFromPoint(ev.clientX, ev.clientY);
    if (target && !isOverlayNode(target)) {
      openPopoverFor(target);
    }
  }, true);

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && inspectEnabled) {
      if (activePopover) { closePopover(); return; }
      post({ source: 'meri-browser-picker', type: 'exit-inspect' });
    }
  }, true);

  window.addEventListener('scroll', redrawPins, true);
  window.addEventListener('resize', redrawPins, true);

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || msg.source !== 'meri-host') return;
    if (msg.type === 'set-inspect') {
      inspectEnabled = Boolean(msg.enabled);
      document.documentElement.style.cursor = inspectEnabled ? 'crosshair' : '';
      if (!inspectEnabled) {
        hl.style.display = 'none';
        badge.style.display = 'none';
        closePopover();
      }
    } else if (msg.type === 'sync-pins' && Array.isArray(msg.pins)) {
      const allowed = new Map(msg.pins.map(p => [p.elementId, p.num]));
      for (const id of [...pinnedElements.keys()]) {
        if (!allowed.has(id)) {
          pinnedElements.delete(id);
        } else {
          const item = pinnedElements.get(id);
          item.num = allowed.get(id);
        }
      }
      redrawPins();
    }
  });
})();`;
}

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(AIChatBrowserEditor, AIChatBrowserEditor.ID, localize('aiChat.liveBrowserPane', "Live Browser")),
	[new SyncDescriptor(AIChatBrowserEditorInput)],
);
Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(
	AIChatBrowserEditorInput.ID,
	AIChatBrowserSerializer,
);

registerAction2(class OpenAIChatBrowserAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.aiChat.openBrowser',
			title: localize2('aiChat.openBrowser', "Meri Code: Open Live Browser"),
			f1: true,
		});
	}

	async run(accessor: ServicesAccessor, args?: IAIChatOpenBrowserArgs | string): Promise<void> {
		const editorService = accessor.get(IEditorService);
		const instantiationService = accessor.get(IInstantiationService);
		const parsedArgs: IAIChatOpenBrowserArgs = typeof args === 'string'
			? (/^https?:\/\//i.test(args) ? { url: args } : { resource: args })
			: (args ?? {});

		let resource: URI | undefined;
		if (parsedArgs.resource instanceof URI) {
			resource = parsedArgs.resource;
		} else if (typeof parsedArgs.resource === 'string') {
			resource = URI.parse(parsedArgs.resource);
		} else if (!parsedArgs.url) {
			const active = editorService.activeEditor?.resource;
			if (active && /\.(html?|svg)$/i.test(active.path)) {
				resource = active;
			}
		}

		const group = parsedArgs.sideBySide ? SIDE_GROUP : undefined;
		const existing = editorService.editors.find(e => e instanceof AIChatBrowserEditorInput) as AIChatBrowserEditorInput | undefined;
		if (existing && (resource || parsedArgs.url)) {
			existing.setTarget({ resource, url: parsedArgs.url });
			await editorService.openEditor(existing, { pinned: true, revealIfOpened: true }, group);
			return;
		}
		const input = instantiationService.createInstance(AIChatBrowserEditorInput, resource, parsedArgs.url);
		await editorService.openEditor(input, { pinned: true, revealIfOpened: true }, group);
	}
});

registerAction2(class TogglePageCommentAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.aiChat.togglePageComment',
			title: localize2('aiChat.commentOnPageAction', "Comment on part of the page"),
			icon: Codicon.comment,
			f1: true,
			precondition: ContextKeyExpr.equals('activeEditor', AIChatBrowserEditorInput.ID),
			keybinding: {
				weight: KeybindingWeight.WorkbenchContrib + 50,
				primary: KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyC,
			},
		});
	}

	run(accessor: ServicesAccessor): void {
		const pane = accessor.get(IEditorService).activeEditorPane;
		if (pane instanceof AIChatBrowserEditor) {
			pane.toggleInspectMode();
		}
	}
});

registerAction2(class AttachBrowserElementAction extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.aiChat.attachBrowserElement',
			title: localize2('aiChat.attachBrowserElement', "Attach Browser Element to AI Chat"),
		});
	}

	async run(accessor: ServicesAccessor, payload?: IAIChatBrowserElementPayload | IAIChatAttachment): Promise<void> {
		if (!payload) { return; }
		const chatService = accessor.get(IAIChatService);
		const viewsService = accessor.get(IViewsService);
		const asAttachment = payload as Partial<IAIChatAttachment>;
		const attachment: IAIChatAttachment = typeof asAttachment.uri === 'string' && typeof asAttachment.content === 'string'
			? payload as IAIChatAttachment
			: formatBrowserElementAttachment(payload as IAIChatBrowserElementPayload);
		chatService.enqueueExternalAttachment(attachment);
		await viewsService.openView('workbench.view.aiChat.chat', true);
	}
});

export class AIChatBrowserContribution extends Disposable {
	constructor(
		@IAIChatService aiChatService: IAIChatService,
		@ICommandService commandService: ICommandService,
	) {
		super();
		aiChatService.tools.setPreviewOpener(async target => {
			await commandService.executeCommand('workbench.action.aiChat.openBrowser', {
				resource: target.resource,
				url: target.url,
				sideBySide: true,
			});
		});
	}
}

registerWorkbenchContribution2('workbench.contrib.aiChatBrowser', AIChatBrowserContribution, WorkbenchPhase.AfterRestored);
