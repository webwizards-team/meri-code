/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { Disposable, DisposableStore, IReference, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { URI } from '../../../../base/common/uri.js';
import { ContentWidgetPositionPreference, getCodeEditor, ICodeEditor, IContentWidget, IContentWidgetPosition, IOverlayWidget, IOverlayWidgetPosition } from '../../../../editor/browser/editorBrowser.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { IPosition } from '../../../../editor/common/core/position.js';
import { Range } from '../../../../editor/common/core/range.js';
import { IEditorDecorationsCollection, ScrollType } from '../../../../editor/common/editorCommon.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelDeltaDecoration } from '../../../../editor/common/model.js';
import { IResolvedTextEditorModel, ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { localize } from '../../../../nls.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { getAIChatMascotColor, IAIChatAgentProfile } from '../common/aiChatAgents.js';
import { computeAIChatEditHunk } from '../common/aiChatSession.js';
import { createAIChatMascot, IAIChatMascotWidget } from './aiChatMascot.js';
import { IAIChatProposal } from './aiChatTools.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

let nextOverlayWidgetId = 1;

export interface IAIChatProposalReviewActions {
	readonly onAccept: () => void;
	readonly onReject: () => void;
	readonly onReviewDiff: () => void;
}

class EditorMascotCursorWidget extends Disposable implements IContentWidget {
	private static counter = 1;
	readonly id = `aiChat.editorMascotCursor.${EditorMascotCursorWidget.counter++}`;
	readonly allowEditorOverflow = true;
	readonly suppressMouseDown = false;

	private readonly root: HTMLElement;
	private readonly mascotWidget: IAIChatMascotWidget;
	private readonly badge: HTMLElement;
	private position: IPosition;

	constructor(
		private readonly editor: ICodeEditor,
		agent: IAIChatAgentProfile,
		initialPosition: IPosition,
		badgeText: string,
	) {
		super();
		const accent = getAIChatMascotColor(agent.color).hex;
		this.position = initialPosition;
		this.root = dom.$('.ai-chat-editor-cursor-widget');
		this.root.dataset.phase = 'active';
		this.root.style.borderColor = accent;
		const pointer = createPointerSvg(this.root.ownerDocument);
		pointer.style.color = accent;
		this.root.appendChild(pointer);
		const mascotHost = dom.append(this.root, dom.$('.ai-chat-editor-cursor-mascot'));
		this.mascotWidget = this._register(createAIChatMascot({
			agent,
			size: 22,
			state: 'thinking',
			shadow: true,
		}));
		mascotHost.appendChild(this.mascotWidget.element);
		this.badge = dom.append(this.root, dom.$('span.ai-chat-editor-cursor-badge', undefined, badgeText));

		this.editor.addContentWidget(this);
		this._register(toDisposable(() => this.editor.removeContentWidget(this)));
	}

	getId(): string { return this.id; }
	getDomNode(): HTMLElement { return this.root; }
	getPosition(): IContentWidgetPosition | null {
		return {
			position: this.position,
			preference: [ContentWidgetPositionPreference.ABOVE, ContentWidgetPositionPreference.BELOW, ContentWidgetPositionPreference.EXACT],
		};
	}

	moveTo(position: IPosition, badgeText: string, state: 'idle' | 'thinking' | 'working' | 'celebrate', phase: string): void {
		this.position = position;
		this.badge.textContent = badgeText;
		this.root.dataset.phase = phase;
		this.mascotWidget.setState(state);
		this.editor.layoutContentWidget(this);
	}
}

function createPointerSvg(doc: Document): SVGSVGElement {
	const svg = doc.createElementNS(SVG_NS, 'svg');
	svg.setAttribute('viewBox', '0 0 18 18');
	svg.setAttribute('class', 'ai-chat-editor-pointer');
	svg.setAttribute('aria-hidden', 'true');
	const path = doc.createElementNS(SVG_NS, 'path');
	path.setAttribute('d', 'M 2.5 2.2 L 14.5 7.4 L 9.2 9.4 L 7.1 14.7 Z');
	path.setAttribute('fill', 'currentColor');
	path.setAttribute('stroke', '#ffffff');
	path.setAttribute('stroke-width', '1.4');
	path.setAttribute('stroke-linejoin', 'round');
	svg.appendChild(path);
	return svg;
}

/** Renders the active Agent mascot directly inside open code editors during reads, selections, and edits. */
export class AIChatEditorPresence extends Disposable {
	private readonly transient = this._register(new MutableDisposable<DisposableStore>());
	private readonly celebrateCleanup = this._register(new MutableDisposable<CancellationTokenSource>());
	private readonly proposalOverlays = new Map<IAIChatProposal, DisposableStore>();
	private readonly flightSlot = this._register(new MutableDisposable<DisposableStore>());
	private hasFlownToEditor = false;
	private lastScreenPoint: { x: number; y: number } | undefined;
	private launchedSourceElement: HTMLElement | undefined;
	private activeCelebratePromise: Promise<void> | undefined;

	constructor(
		@IEditorService private readonly editorService: IEditorService,
		@ITextModelService private readonly textModelService: ITextModelService,
		@ILanguageService private readonly languageService: ILanguageService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
	) {
		super();
		this._register(toDisposable(() => this.disposeAllProposals()));
	}

	override dispose(): void {
		this.resetFlightAnchor();
		super.dispose();
	}

	resetFlightAnchor(): void {
		this.flightSlot.clear();
		this.hasFlownToEditor = false;
		this.lastScreenPoint = undefined;
		if (this.launchedSourceElement) {
			this.launchedSourceElement.classList.remove('ai-chat-mascot-launched');
			this.launchedSourceElement = undefined;
		}
	}

	async returnToChat(targetElement: HTMLElement | undefined, agent: IAIChatAgentProfile, token: CancellationToken = CancellationToken.None): Promise<void> {
		if (this.activeCelebratePromise && !token.isCancellationRequested) {
			await this.activeCelebratePromise.catch(() => undefined);
		}
		const origin = this.lastScreenPoint;
		const wasOut = this.hasFlownToEditor;
		if (!wasOut || !origin || !targetElement || token.isCancellationRequested) {
			this.resetFlightAnchor();
			return;
		}
		const win = dom.getWindow(targetElement);
		const targetRect = targetElement.getBoundingClientRect();
		if (targetRect.width <= 0 || targetRect.height <= 0 || isReducedMotionWindow(win, targetElement.ownerDocument)) {
			this.resetFlightAnchor();
			return;
		}
		this.cancelCelebrate();
		this.transient.clear();
		const destination = clampScreenPoint({
			x: targetRect.left + targetRect.width * 0.5,
			y: targetRect.top + targetRect.height * 0.5,
		}, win);
		await this.flyBetweenPoints(
			targetElement.ownerDocument,
			origin,
			destination,
			agent,
			localize('aiChat.returningToChat', "{0} · Returning", agent.name),
			'return',
			token,
			targetElement,
		);
		this.resetFlightAnchor();
	}

	async inspectFile(resource: URI, agent: IAIChatAgentProfile, token: CancellationToken, sourceElement?: HTMLElement): Promise<void> {
		this.cancelCelebrate();
		this.transient.clear();
		const editor = await this.openCodeEditor(resource, token);
		if (!editor || !editor.hasModel() || token.isCancellationRequested) { return; }

		const model = editor.getModel();
		const lineCount = Math.max(1, model.getLineCount());
		const maxScanLine = Math.min(lineCount, 18);
		editor.revealLinesInCenterIfOutsideViewport(1, maxScanLine, ScrollType.Smooth);

		if (!this.prefersReducedMotion(editor)) {
			await this.flyToEditorPosition(
				editor,
				{ lineNumber: 1, column: 1 },
				agent,
				localize('aiChat.editorFlyingToFile', "{0} · Opening {1}", agent.name, resourceBasename(resource)),
				sourceElement,
				token,
			);
		} else {
			this.hasFlownToEditor = true;
		}
		if (token.isCancellationRequested || !editor.hasModel()) { return; }

		const session = new DisposableStore();
		this.transient.value = session;
		const decorations = addEditorDecorations(editor, session);
		const cursor = session.add(new EditorMascotCursorWidget(editor, agent, { lineNumber: 1, column: 1 }, localize('aiChat.editorReading', "{0} · Reading", agent.name)));
		session.add(editor.onDidDispose(() => {
			if (this.transient.value === session) { this.transient.clear(); }
		}));

		if (this.prefersReducedMotion(editor)) {
			decorations.set([{ range: new Range(1, 1, 1, model.getLineMaxColumn(1)), options: { description: 'aiChat-scan', className: 'ai-chat-editor-scan-line', isWholeLine: true } }]);
			this.updateLastEditorPoint(editor, { lineNumber: 1, column: 1 });
			await waitCancellable(90, token);
			if (this.transient.value === session) { this.transient.clear(); }
			return;
		}

		const waypoints = buildScanWaypoints(maxScanLine);
		for (const lineNumber of waypoints) {
			if (token.isCancellationRequested || this.transient.value !== session || !editor.hasModel()) { break; }
			const maxCol = Math.max(1, model.getLineMaxColumn(lineNumber));
			const startCol = Math.min(maxCol, 2);
			const endCol = Math.min(maxCol, Math.max(8, Math.min(32, maxCol)));
			const readingLabel = localize('aiChat.editorReadingFile', "{0} · Reading {1}:{2}", agent.name, resourceBasename(resource), lineNumber);
			cursor.moveTo({ lineNumber, column: startCol }, readingLabel, 'thinking', 'read');
			decorations.set([{
				range: new Range(lineNumber, 1, lineNumber, maxCol),
				options: { description: 'aiChat-scan', className: 'ai-chat-editor-scan-line', isWholeLine: true },
			}]);
			this.updateLastEditorPoint(editor, { lineNumber, column: startCol });
			await waitCancellable(65, token);
			if (token.isCancellationRequested || this.transient.value !== session || !editor.hasModel()) { break; }
			if (endCol > startCol + 2) {
				cursor.moveTo({ lineNumber, column: endCol }, readingLabel, 'thinking', 'read');
				this.updateLastEditorPoint(editor, { lineNumber, column: endCol });
				await waitCancellable(60, token);
			}
		}
		if (this.transient.value === session) {
			this.transient.clear();
		}
	}

	private async flyToEditorPosition(
		editor: ICodeEditor,
		position: IPosition,
		agent: IAIChatAgentProfile,
		badgeText: string,
		sourceElement: HTMLElement | undefined,
		token: CancellationToken,
	): Promise<void> {
		if (token.isCancellationRequested || this.prefersReducedMotion(editor)) {
			this.hasFlownToEditor = true;
			this.updateLastEditorPoint(editor, position);
			return;
		}
		const editorDom = editor.getDomNode();
		if (!editorDom) { return; }
		const win = dom.getWindow(editorDom);
		await waitAnimationFrame(win, token);
		if (token.isCancellationRequested || !editor.hasModel()) { return; }

		const destination = getEditorScreenPoint(editor, position);
		if (!destination) { return; }

		const origin = this.resolveFlightOrigin(sourceElement, editorDom.ownerDocument, destination);
		this.hasFlownToEditor = true;
		if (!origin) {
			this.lastScreenPoint = destination;
			return;
		}
		await this.flyBetweenPoints(editorDom.ownerDocument, origin, destination, agent, badgeText, 'fly', token, editorDom);
		if (!token.isCancellationRequested) {
			this.lastScreenPoint = destination;
		}
	}

	private async flyToElementCenter(
		targetElement: HTMLElement,
		agent: IAIChatAgentProfile,
		badgeText: string,
		sourceElement: HTMLElement | undefined,
		token: CancellationToken,
	): Promise<void> {
		if (token.isCancellationRequested) { return; }
		const win = dom.getWindow(targetElement);
		if (isReducedMotionWindow(win, targetElement.ownerDocument)) {
			this.hasFlownToEditor = true;
			return;
		}
		await waitAnimationFrame(win, token);
		if (token.isCancellationRequested) { return; }
		const rect = targetElement.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) {
			this.hasFlownToEditor = true;
			return;
		}
		const destination = clampScreenPoint({
			x: rect.left + Math.min(72, rect.width * 0.28),
			y: rect.top + Math.min(48, rect.height * 0.38),
		}, win);
		const origin = this.resolveFlightOrigin(sourceElement, targetElement.ownerDocument, destination);
		this.hasFlownToEditor = true;
		if (!origin) {
			this.lastScreenPoint = destination;
			return;
		}
		await this.flyBetweenPoints(targetElement.ownerDocument, origin, destination, agent, badgeText, 'fly', token, targetElement);
		if (!token.isCancellationRequested) {
			this.lastScreenPoint = destination;
		}
	}

	private resolveFlightOrigin(
		sourceElement: HTMLElement | undefined,
		doc: Document,
		destination: { x: number; y: number },
	): { x: number; y: number } | undefined {
		const win = doc.defaultView;
		if (!this.hasFlownToEditor && sourceElement && sourceElement.isConnected) {
			const rect = sourceElement.getBoundingClientRect();
			if (rect.width > 0 && rect.height > 0 && win) {
				if (this.launchedSourceElement && this.launchedSourceElement !== sourceElement) {
					this.launchedSourceElement.classList.remove('ai-chat-mascot-launched');
				}
				this.launchedSourceElement = sourceElement;
				sourceElement.classList.add('ai-chat-mascot-launched');
				return clampScreenPoint({
					x: rect.left + rect.width * 0.5,
					y: rect.top + rect.height * 0.5,
				}, win);
			}
		}
		if (this.lastScreenPoint && Math.hypot(destination.x - this.lastScreenPoint.x, destination.y - this.lastScreenPoint.y) > 44) {
			return this.lastScreenPoint;
		}
		return undefined;
	}

	private async flyBetweenPoints(
		doc: Document,
		from: { x: number; y: number },
		to: { x: number; y: number },
		agent: IAIChatAgentProfile,
		badgeText: string,
		mode: 'fly' | 'return',
		token: CancellationToken,
		anchor?: HTMLElement,
	): Promise<void> {
		const body = getWorkbenchHost(anchor, doc);
		const win = doc.defaultView;
		if (!body || !win || token.isCancellationRequested) { return; }

		const flight = new DisposableStore();
		this.flightSlot.value = flight;

		const accent = getAIChatMascotColor(agent.color).hex;
		const stage = dom.append(body, dom.$('.ai-chat-flight-stage', { 'aria-hidden': 'true' }));
		flight.add(toDisposable(() => stage.remove()));

		const trails: HTMLElement[] = [];
		for (let i = 0; i < 4; i++) {
			const trail = dom.append(stage, dom.$('.ai-chat-flight-trail'));
			trail.dataset.step = String(i);
			trail.style.backgroundColor = accent;
			trail.style.transform = `translate3d(${from.x}px, ${from.y}px, 0) scale(${1 - i * 0.16})`;
			trails.push(trail);
		}

		const actor = dom.append(stage, dom.$('.ai-chat-flight-actor'));
		actor.dataset.action = mode;
		const pointer = createPointerSvg(doc);
		pointer.style.color = accent;
		actor.appendChild(pointer);
		const mascotWrap = dom.append(actor, dom.$('.ai-chat-flight-actor-mascot'));
		const mascot = flight.add(createAIChatMascot({
			agent,
			size: 28,
			state: mode === 'return' ? 'celebrate' : 'working',
			shadow: true,
		}));
		mascotWrap.appendChild(mascot.element);
		const badge = dom.append(actor, dom.$('.ai-chat-flight-actor-badge', undefined, badgeText));
		badge.style.borderColor = accent;

		const dx = to.x - from.x;
		const dy = to.y - from.y;
		const distance = Math.hypot(dx, dy);
		const arcLift = Math.min(132, Math.max(46, distance * 0.25));
		const control = {
			x: (from.x + to.x) * 0.5,
			y: Math.min(from.y, to.y) - arcLift,
		};
		const durationMs = Math.round(Math.min(620, Math.max(380, distance * 0.62)));
		const history: { x: number; y: number }[] = [from];

		actor.style.transform = `translate3d(${from.x}px, ${from.y}px, 0)`;

		await new Promise<void>(resolve => {
			let rafId = 0;
			let settled = false;
			const finish = () => {
				if (settled) { return; }
				settled = true;
				if (rafId) { win.cancelAnimationFrame(rafId); }
				resolve();
			};
			flight.add(toDisposable(() => finish()));
			const cancelSub = token.onCancellationRequested(() => finish());
			flight.add(cancelSub);

			const started = win.performance.now();
			const step = (now: number) => {
				if (settled || token.isCancellationRequested || this.flightSlot.value !== flight) {
					finish();
					return;
				}
				const raw = Math.min(1, (now - started) / durationMs);
				const t = raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2;
				const inv = 1 - t;
				const x = inv * inv * from.x + 2 * inv * t * control.x + t * t * to.x;
				const y = inv * inv * from.y + 2 * inv * t * control.y + t * t * to.y;
				const vx = 2 * inv * (control.x - from.x) + 2 * t * (to.x - control.x);
				const tilt = Math.max(-14, Math.min(14, vx * 0.015));
				const popScale = 1 + Math.sin(Math.PI * t) * 0.14;
				actor.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) rotate(${tilt.toFixed(1)}deg) scale(${popScale.toFixed(3)})`;
				this.lastScreenPoint = { x, y };

				history.unshift({ x, y });
				if (history.length > 14) {
					history.pop();
				}
				for (let i = 0; i < trails.length; i++) {
					const pt = history[Math.min(history.length - 1, (i + 1) * 3)];
					const fade = Math.max(0, (1 - raw * 0.25) * (0.68 - i * 0.15));
					trails[i].style.opacity = fade.toFixed(2);
					trails[i].style.transform = `translate3d(${pt.x.toFixed(1)}px, ${pt.y.toFixed(1)}px, 0) scale(${(1 - i * 0.18).toFixed(2)})`;
				}

				if (raw >= 1) {
					finish();
					return;
				}
				rafId = win.requestAnimationFrame(step);
			};
			rafId = win.requestAnimationFrame(step);
		});

		if (this.flightSlot.value === flight) {
			this.flightSlot.clear();
		}
	}

	private updateLastEditorPoint(editor: ICodeEditor, position: IPosition): void {
		const point = getEditorScreenPoint(editor, position);
		if (point) {
			this.lastScreenPoint = point;
		}
	}

	private async presentNewFileProposal(
		proposal: IAIChatProposal,
		agent: IAIChatAgentProfile,
		autoApply: boolean,
		actions: IAIChatProposalReviewActions | undefined,
		sourceElement: HTMLElement | undefined,
		token: CancellationToken,
	): Promise<void> {
		let previewRef: IReference<IResolvedTextEditorModel> | undefined;
		let previewEditor: ICodeEditor | null = null;
		try {
			const language = this.languageService.createByFilepathOrFirstLine(proposal.resource);
			previewRef = await this.textModelService.createSyntheticDocument('', language);
			if (token.isCancellationRequested) {
				previewRef.dispose();
				return;
			}
			const syntheticUri = previewRef.object.textEditorModel.uri;
			const pane = await this.editorService.openEditor({
				resource: syntheticUri,
				label: resourceBasename(proposal.resource),
				description: localize('aiChat.newFileBadge', "New file"),
				options: { pinned: true, preserveFocus: true, revealIfOpened: true },
			});
			if (token.isCancellationRequested) {
				const matches = this.editorService.findEditors(syntheticUri);
				if (matches.length) { void this.editorService.closeEditors(matches, { preserveFocus: true }); }
				previewRef.dispose();
				return;
			}
			previewEditor = getCodeEditor(pane?.getControl() ?? null);
			if (!previewEditor || !previewEditor.hasModel()) {
				const matches = this.editorService.findEditors(syntheticUri);
				if (matches.length) { void this.editorService.closeEditors(matches, { preserveFocus: true }); }
				previewRef.dispose();
				previewRef = undefined;
				previewEditor = null;
			}
		} catch {
			previewRef?.dispose();
			previewRef = undefined;
			previewEditor = null;
		}

		if (previewEditor && previewRef) {
			await this.presentNewFileInCodeEditor(previewEditor, previewRef, proposal, agent, autoApply, actions, sourceElement, token);
			return;
		}

		const activeEditor = getCodeEditor(this.editorService.activeTextEditorControl);
		const targetWin = dom.getWindow(activeEditor?.getDomNode() ?? sourceElement ?? undefined);
		const editorGroupEl = this.layoutService.getContainer(targetWin, Parts.EDITOR_PART);
		const anchorNode = activeEditor?.getDomNode() ?? editorGroupEl ?? sourceElement;
		const win = dom.getWindow(anchorNode ?? undefined);
		const doc = win.document;
		if (!doc?.body || token.isCancellationRequested) { return; }

		const overlay = new DisposableStore();
		this.proposalOverlays.set(proposal, overlay);
		overlay.add(toDisposable(() => {
			if (this.proposalOverlays.get(proposal) === overlay) {
				this.proposalOverlays.delete(proposal);
			}
		}));

		const accent = getAIChatMascotColor(agent.color).hex;
		const fileLabel = resourceBasename(proposal.resource);
		const card = dom.$('.ai-chat-editor-zone.ai-chat-editor-newfile-overlay');
		card.style.borderInlineStartColor = accent;

		const zoneHeader = dom.append(card, dom.$('.ai-chat-editor-zone-header'));
		const headerLeft = dom.append(zoneHeader, dom.$('.ai-chat-editor-zone-status'));
		const headerMascot = overlay.add(createAIChatMascot({
			agent,
			size: 18,
			state: 'working',
			shadow: false,
		}));
		headerLeft.appendChild(headerMascot.element);
		const statusLabel = dom.append(
			headerLeft,
			dom.$('span', undefined, localize('aiChat.newFileWriting', "{0} · Writing new file {1}…", agent.name, fileLabel)),
		);
		const actionRow = dom.append(zoneHeader, dom.$('.ai-chat-editor-zone-actions'));
		if (!autoApply && actions) {
			const acceptBtn = makeZoneButton(actionRow, localize('aiChat.accept', "Accept"), Codicon.check, true, actions.onAccept, overlay);
			acceptBtn.classList.add('ai-chat-zone-accept');
			makeZoneButton(actionRow, localize('aiChat.reject', "Reject"), Codicon.close, false, actions.onReject, overlay);
			makeZoneButton(actionRow, localize('aiChat.reviewDiff', "Review Diff"), Codicon.diff, false, actions.onReviewDiff, overlay);
		} else {
			actionRow.hidden = true;
		}

		const codeStage = dom.append(card, dom.$('.ai-chat-editor-zone-stage'));
		const codePre = dom.append(codeStage, dom.$('pre.ai-chat-editor-zone-code'));
		activeEditor?.applyFontInfo(codePre);
		const textSpan = dom.append(codePre, dom.$('span'));
		const caret = dom.append(codePre, dom.$('span.ai-chat-editor-typing-caret', { 'aria-hidden': 'true' }));
		caret.style.height = '15px';
		caret.style.backgroundColor = accent;

		const runner = dom.append(codeStage, dom.$('.ai-chat-editor-writing-runner'));
		const runnerPointer = createPointerSvg(doc);
		runnerPointer.style.color = accent;
		runner.appendChild(runnerPointer);
		const runnerMascot = overlay.add(createAIChatMascot({
			agent,
			size: 20,
			state: 'working',
			shadow: true,
		}));
		runner.appendChild(runnerMascot.element);

		if (activeEditor && activeEditor.hasModel()) {
			const overlayWidgetId = `aiChat.newFileZone.${nextOverlayWidgetId++}`;
			const syncNewFileLayout = () => {
				const layout = activeEditor.getLayoutInfo();
				card.style.left = `${Math.max(16, layout.contentLeft + 8)}px`;
				card.style.width = `${Math.max(240, Math.min(580, layout.contentWidth - 24))}px`;
			};
			syncNewFileLayout();
			const overlayWidget: IOverlayWidget = {
				getId: () => overlayWidgetId,
				getDomNode: () => card,
				getPosition: () => null,
			};
			activeEditor.addOverlayWidget(overlayWidget);
			overlay.add(toDisposable(() => activeEditor.removeOverlayWidget(overlayWidget)));
			overlay.add(activeEditor.onDidLayoutChange(() => syncNewFileLayout()));
			overlay.add(activeEditor.onDidDispose(() => this.disposeProposal(proposal)));
		} else {
			card.classList.add('ai-chat-editor-newfile-portal');
			if (editorGroupEl) {
				card.classList.add('ai-chat-editor-newfile-in-group');
				editorGroupEl.appendChild(card);
			} else {
				(getWorkbenchHost(sourceElement, doc) ?? doc.body).appendChild(card);
			}
			overlay.add(toDisposable(() => card.remove()));
		}

		await this.flyToElementCenter(
			card,
			agent,
			localize('aiChat.editorCreatingFile', "{0} · Creating {1}", agent.name, fileLabel),
			sourceElement,
			token,
		);
		if (token.isCancellationRequested || this.proposalOverlays.get(proposal) !== overlay) { return; }

		const reducedMotion = isReducedMotionWindow(win, doc);
		const previewLines = proposal.modified.split('\n').slice(0, 14);
		const fullPreview = previewLines.join('\n') || localize('aiChat.emptyNewFilePreview', "// (empty file)");
		const updateRunnerPosition = () => {
			const left = Math.max(0, Math.min(Math.max(0, codeStage.clientWidth - 28), caret.offsetLeft + 4));
			const top = Math.max(0, caret.offsetTop - codePre.scrollTop);
			runner.style.transform = `translate3d(${left}px, ${top}px, 0)`;
			const stageRect = codeStage.getBoundingClientRect();
			if (stageRect.width > 0 && stageRect.height > 0) {
				this.lastScreenPoint = clampScreenPoint({
					x: stageRect.left + left + 12,
					y: stageRect.top + top + 10,
				}, win);
			}
		};

		if (reducedMotion || fullPreview.length === 0) {
			textSpan.textContent = fullPreview;
			updateRunnerPosition();
			await waitCancellable(60, token);
		} else {
			const totalSteps = Math.min(18, Math.max(8, Math.ceil(fullPreview.length / 6)));
			const chunk = Math.max(1, Math.ceil(fullPreview.length / totalSteps));
			const stepDelay = Math.max(36, Math.min(62, Math.round(760 / totalSteps)));
			for (let index = chunk; index < fullPreview.length + chunk; index += chunk) {
				if (token.isCancellationRequested || this.proposalOverlays.get(proposal) !== overlay) { break; }
				textSpan.textContent = fullPreview.slice(0, Math.min(fullPreview.length, index));
				updateRunnerPosition();
				codePre.scrollTop = codePre.scrollHeight;
				await waitCancellable(stepDelay, token);
			}
		}
		if (token.isCancellationRequested || this.proposalOverlays.get(proposal) !== overlay) { return; }

		caret.hidden = true;
		runner.hidden = true;
		headerMascot.setState(autoApply ? 'celebrate' : 'idle');
		statusLabel.textContent = autoApply
			? localize('aiChat.applyingNewFile', "{0} · Creating {1}…", agent.name, fileLabel)
			: localize('aiChat.readyNewFile', "New file ready · {0}", fileLabel);
		if (autoApply) {
			this.disposeProposal(proposal);
		}
	}

	private async presentNewFileInCodeEditor(
		editor: ICodeEditor,
		previewRef: IReference<IResolvedTextEditorModel>,
		proposal: IAIChatProposal,
		agent: IAIChatAgentProfile,
		autoApply: boolean,
		actions: IAIChatProposalReviewActions | undefined,
		sourceElement: HTMLElement | undefined,
		token: CancellationToken,
	): Promise<void> {
		const overlay = new DisposableStore();
		this.proposalOverlays.set(proposal, overlay);
		const syntheticUri = previewRef.object.textEditorModel.uri;
		overlay.add(toDisposable(() => {
			if (this.proposalOverlays.get(proposal) === overlay) {
				this.proposalOverlays.delete(proposal);
			}
			const matches = this.editorService.findEditors(syntheticUri);
			if (matches.length) {
				void this.editorService.closeEditors(matches, { preserveFocus: true }).finally(() => previewRef.dispose());
			} else {
				previewRef.dispose();
			}
		}));
		overlay.add(editor.onDidDispose(() => {
			if (this.proposalOverlays.get(proposal) === overlay) {
				overlay.dispose();
			}
		}));

		const model = previewRef.object.textEditorModel;
		const accent = getAIChatMascotColor(agent.color).hex;
		const fileLabel = resourceBasename(proposal.resource);
		const zoneNode = dom.$('.ai-chat-editor-zone.ai-chat-editor-newfile-overlay.ai-chat-editor-newfile-banner');
		zoneNode.style.borderInlineStartColor = accent;

		const zoneHeader = dom.append(zoneNode, dom.$('.ai-chat-editor-zone-header'));
		const headerLeft = dom.append(zoneHeader, dom.$('.ai-chat-editor-zone-status'));
		const headerMascot = overlay.add(createAIChatMascot({
			agent,
			size: 18,
			state: 'working',
			shadow: false,
		}));
		headerLeft.appendChild(headerMascot.element);
		const statusLabel = dom.append(
			headerLeft,
			dom.$('span', undefined, localize('aiChat.newFileWriting', "{0} · Writing new file {1}…", agent.name, fileLabel)),
		);
		const actionRow = dom.append(zoneHeader, dom.$('.ai-chat-editor-zone-actions'));
		if (!autoApply && actions) {
			const acceptBtn = makeZoneButton(actionRow, localize('aiChat.accept', "Accept"), Codicon.check, true, actions.onAccept, overlay);
			acceptBtn.classList.add('ai-chat-zone-accept');
			makeZoneButton(actionRow, localize('aiChat.reject', "Reject"), Codicon.close, false, actions.onReject, overlay);
			makeZoneButton(actionRow, localize('aiChat.reviewDiff', "Review Diff"), Codicon.diff, false, actions.onReviewDiff, overlay);
		} else {
			actionRow.hidden = true;
		}

		let zoneTop = 0;
		let zoneHeight = 42;
		let zoneId = '';
		const overlayWidgetId = `aiChat.newFileBanner.${nextOverlayWidgetId++}`;
		const overlayWidget: IOverlayWidget = {
			getId: () => overlayWidgetId,
			getDomNode: () => zoneNode,
			getPosition: (): IOverlayWidgetPosition => ({
				preference: { top: zoneTop, left: editor.getLayoutInfo().contentLeft },
			}),
		};
		const syncBanner = () => {
			if (overlay.isDisposed || !editor.hasModel()) { return; }
			const layout = editor.getLayoutInfo();
			zoneNode.style.width = `${Math.max(260, layout.contentWidth - layout.verticalScrollbarWidth)}px`;
			zoneNode.style.height = `${zoneHeight}px`;
			editor.layoutOverlayWidget(overlayWidget);
		};
		editor.addOverlayWidget(overlayWidget);
		overlay.add(toDisposable(() => editor.removeOverlayWidget(overlayWidget)));
		overlay.add(editor.onDidLayoutChange(() => syncBanner()));
		syncBanner();

		const spacerNode = dom.$('.ai-chat-editor-zone-spacer');
		editor.changeViewZones(accessor => {
			zoneId = accessor.addZone({
				afterLineNumber: 0,
				heightInPx: zoneHeight,
				suppressMouseDown: false,
				domNode: spacerNode,
				onDomNodeTop: top => {
					zoneTop = top;
					editor.layoutOverlayWidget(overlayWidget);
				},
				onComputedHeight: height => {
					zoneHeight = height;
					syncBanner();
				},
			});
		});
		overlay.add(toDisposable(() => {
			if (zoneId && editor.hasModel()) {
				try {
					editor.changeViewZones(accessor => accessor.removeZone(zoneId));
				} catch { /* Editor may already be tearing down. */ }
			}
		}));

		if (!this.prefersReducedMotion(editor)) {
			await this.flyToEditorPosition(
				editor,
				{ lineNumber: 1, column: 1 },
				agent,
				localize('aiChat.editorCreatingFile', "{0} · Creating {1}", agent.name, fileLabel),
				sourceElement,
				token,
			);
			if (token.isCancellationRequested || overlay.isDisposed || !editor.hasModel()) { return; }
		} else {
			this.hasFlownToEditor = true;
		}

		const decorations = addEditorDecorations(editor, overlay);
		const cursorSlot = overlay.add(new MutableDisposable<EditorMascotCursorWidget>());
		const cursor = cursorSlot.value = new EditorMascotCursorWidget(
			editor,
			agent,
			{ lineNumber: 1, column: 1 },
			localize('aiChat.editorWriting', "{0} · Writing", agent.name),
		);
		this.updateLastEditorPoint(editor, { lineNumber: 1, column: 1 });

		const fullText = proposal.modified;
		if (this.prefersReducedMotion(editor) || !fullText.length) {
			model.setValue(fullText);
			await waitCancellable(60, token);
		} else {
			const frames = Math.min(28, Math.max(10, Math.ceil(fullText.length / 18)));
			const stepDelay = Math.max(20, Math.min(44, Math.round(760 / frames)));
			for (let frame = 1; frame <= frames; frame++) {
				if (token.isCancellationRequested || overlay.isDisposed || !editor.hasModel()) { return; }
				const endIdx = frame === frames ? fullText.length : Math.ceil((fullText.length * frame) / frames);
				model.setValue(fullText.slice(0, endIdx));
				const lineCount = Math.max(1, model.getLineCount());
				const col = model.getLineMaxColumn(lineCount);
				const pos = { lineNumber: lineCount, column: col };
				cursor.moveTo(pos, localize('aiChat.editorWriting', "{0} · Writing", agent.name), 'working', 'write');
				this.updateLastEditorPoint(editor, pos);
				decorations.set([{
					range: new Range(1, 1, lineCount, col),
					options: { description: 'aiChat-newfile', className: 'ai-chat-editor-added-line', isWholeLine: true },
				}]);
				editor.revealLineInCenterIfOutsideViewport(lineCount, ScrollType.Immediate);
				await waitCancellable(stepDelay, token);
			}
		}
		if (token.isCancellationRequested || overlay.isDisposed || !editor.hasModel()) { return; }

		if (model.getValue() !== fullText) {
			model.setValue(fullText);
		}
		const finalLines = Math.max(1, model.getLineCount());
		decorations.set([{
			range: new Range(1, 1, finalLines, model.getLineMaxColumn(finalLines)),
			options: { description: 'aiChat-newfile', className: 'ai-chat-editor-added-line', isWholeLine: true },
		}]);
		editor.revealLine(1, ScrollType.Smooth);
		cursorSlot.clear();
		headerMascot.setState(autoApply ? 'celebrate' : 'idle');
		statusLabel.textContent = autoApply
			? localize('aiChat.applyingNewFile', "{0} · Creating {1}…", agent.name, fileLabel)
			: localize('aiChat.readyNewFile', "New file ready · {0}", fileLabel);
		if (autoApply) {
			this.disposeProposal(proposal);
		}
	}

	async presentProposal(
		proposal: IAIChatProposal,
		agent: IAIChatAgentProfile,
		autoApply: boolean,
		actions: IAIChatProposalReviewActions | undefined,
		token: CancellationToken,
		sourceElement?: HTMLElement,
	): Promise<void> {
		this.cancelCelebrate();
		this.transient.clear();
		this.disposeProposal(proposal);
		if (proposal.isNewFile) {
			await this.presentNewFileProposal(proposal, agent, autoApply, actions, sourceElement, token);
			return;
		}
		const editor = await this.openCodeEditor(proposal.resource, token);
		if (!editor || !editor.hasModel() || token.isCancellationRequested) { return; }

		const model = editor.getModel();
		if (model.getValue() !== proposal.original) { return; }

		const hunk = computeAIChatEditHunk(proposal.original, proposal.modified);
		const overlay = new DisposableStore();
		this.proposalOverlays.set(proposal, overlay);
		overlay.add(toDisposable(() => {
			if (this.proposalOverlays.get(proposal) === overlay) {
				this.proposalOverlays.delete(proposal);
			}
		}));
		overlay.add(editor.onDidDispose(() => overlay.dispose()));

		const decorations = addEditorDecorations(editor, overlay);
		const startCol = Math.min(Math.max(1, hunk.startColumn), model.getLineMaxColumn(hunk.startLineNumber));
		const endCol = Math.min(Math.max(1, hunk.endColumn), model.getLineMaxColumn(hunk.endLineNumber));
		editor.revealLinesInCenter(hunk.firstChangedLine, hunk.lastChangedLine, ScrollType.Smooth);

		const reducedMotion = this.prefersReducedMotion(editor);
		if (!reducedMotion) {
			await this.flyToEditorPosition(
				editor,
				{ lineNumber: hunk.startLineNumber, column: startCol },
				agent,
				localize('aiChat.editorHeadingToEdit', "{0} · Editing {1}", agent.name, resourceBasename(proposal.resource)),
				sourceElement,
				token,
			);
			if (token.isCancellationRequested || overlay.isDisposed || !editor.hasModel()) { return; }
		} else {
			this.hasFlownToEditor = true;
		}

		const selectCursorSlot = overlay.add(new MutableDisposable<EditorMascotCursorWidget>());
		const cursor = selectCursorSlot.value = new EditorMascotCursorWidget(
			editor,
			agent,
			{ lineNumber: hunk.startLineNumber, column: startCol },
			localize('aiChat.editorSelecting', "{0} · Selecting", agent.name),
		);
		this.updateLastEditorPoint(editor, { lineNumber: hunk.startLineNumber, column: startCol });

		if (!reducedMotion) {
			const steps = 8;
			for (let i = 1; i <= steps; i++) {
				if (token.isCancellationRequested || overlay.isDisposed || !editor.hasModel()) { return; }
				const t = i / steps;
				const currentLine = Math.round(hunk.startLineNumber + (hunk.endLineNumber - hunk.startLineNumber) * t);
				const targetEndCol = currentLine === hunk.endLineNumber ? endCol : model.getLineMaxColumn(currentLine);
				const currentCol = currentLine === hunk.startLineNumber
					? Math.max(startCol, Math.round(startCol + (targetEndCol - startCol) * t))
					: Math.max(1, Math.round(1 + (targetEndCol - 1) * t));
				const currentPos = { lineNumber: currentLine, column: currentCol };
				cursor.moveTo(currentPos, localize('aiChat.editorSelecting', "{0} · Selecting", agent.name), 'thinking', 'select');
				this.updateLastEditorPoint(editor, currentPos);
				decorations.set([{
					range: new Range(hunk.startLineNumber, startCol, currentLine, Math.max(1, currentCol)),
					options: {
						description: 'aiChat-select',
						className: 'ai-chat-editor-select-line',
						inlineClassName: 'ai-chat-editor-select-inline',
					},
				}]);
				await waitCancellable(62, token);
			}
		}

		if (token.isCancellationRequested || overlay.isDisposed || !editor.hasModel()) { return; }

		// Transition into red removed-line tint (if replacing existing lines) + live animated preview ViewZone
		const nextDecorations: IModelDeltaDecoration[] = [];
		if (hunk.hasRemovedLines) {
			nextDecorations.push({
				range: new Range(hunk.firstChangedLine, 1, hunk.lastChangedLine, model.getLineMaxColumn(hunk.lastChangedLine)),
				options: {
					description: 'aiChat-removed',
					className: 'ai-chat-editor-removed-line',
					isWholeLine: true,
				},
			});
		}
		decorations.set(nextDecorations);

		// Hand off from the floating selection cursor to the live typing runner & overlay review zone.
		selectCursorSlot.clear();

		const accent = getAIChatMascotColor(agent.color).hex;
		const zoneNode = dom.$('.ai-chat-editor-zone');
		zoneNode.style.borderInlineStartColor = accent;
		const fontInfo = editor.getOption(EditorOption.fontInfo);
		const lineHeight = editor.getOption(EditorOption.lineHeight);

		const zoneHeader = dom.append(zoneNode, dom.$('.ai-chat-editor-zone-header'));
		const headerLeft = dom.append(zoneHeader, dom.$('.ai-chat-editor-zone-status'));
		const headerMascot = overlay.add(createAIChatMascot({
			agent,
			size: 18,
			state: 'working',
			shadow: false,
		}));
		headerLeft.appendChild(headerMascot.element);
		const statusLabel = dom.append(headerLeft, dom.$('span', undefined, localize('aiChat.editorWritingLabel', "{0} is writing changes…", agent.name)));
		const actionRow = dom.append(zoneHeader, dom.$('.ai-chat-editor-zone-actions'));
		actionRow.hidden = true;
		if (!autoApply && actions) {
			const acceptBtn = makeZoneButton(actionRow, localize('aiChat.accept', "Accept"), Codicon.check, true, actions.onAccept, overlay);
			acceptBtn.classList.add('ai-chat-zone-accept');
			makeZoneButton(actionRow, localize('aiChat.reject', "Reject"), Codicon.close, false, actions.onReject, overlay);
			makeZoneButton(actionRow, localize('aiChat.reviewDiff', "Review Diff"), Codicon.diff, false, actions.onReviewDiff, overlay);
		}

		const codeStage = dom.append(zoneNode, dom.$('.ai-chat-editor-zone-stage'));
		const isDeletionOnly = !hunk.addedText && hunk.hasRemovedLines;
		const showRemovedPreview = hunk.hasRemovedLines && hunk.removedText.length > 0;
		let removedPre: HTMLElement | undefined;
		if (showRemovedPreview) {
			removedPre = dom.append(codeStage, dom.$('pre.ai-chat-editor-zone-removed'));
			removedPre.style.fontFamily = fontInfo.fontFamily;
			removedPre.style.fontSize = `${fontInfo.fontSize}px`;
			removedPre.style.lineHeight = `${lineHeight}px`;
			const removedLines = hunk.removedText.split(/\r?\n/);
			const clipped = removedLines.slice(0, 6).map(line => `- ${line}`).join('\n');
			removedPre.textContent = removedLines.length > 6
				? `${clipped}\n${localize('aiChat.moreRemovedLines', "… +{0} more removed line(s)", removedLines.length - 6)}`
				: clipped;
		}
		const codePre = dom.append(codeStage, dom.$('pre.ai-chat-editor-zone-code'));
		codePre.style.fontFamily = fontInfo.fontFamily;
		codePre.style.fontSize = `${fontInfo.fontSize}px`;
		codePre.style.lineHeight = `${lineHeight}px`;
		if (hunk.hasRemovedLines && hunk.addedText) {
			codePre.classList.add('is-diff-added');
		}
		if (isDeletionOnly) {
			codePre.classList.add('is-deletion-only');
			if (showRemovedPreview) {
				codePre.hidden = true;
			}
		}
		const typedSpan = dom.append(codePre, dom.$('span'));
		const caret = dom.append(codePre, dom.$('span.ai-chat-editor-typing-caret', { 'aria-hidden': 'true' }));
		caret.style.height = `${Math.max(12, lineHeight - 3)}px`;
		caret.style.backgroundColor = accent;
		const runner = dom.append(codeStage, dom.$('.ai-chat-editor-writing-runner'));
		const runnerPointer = createPointerSvg(runner.ownerDocument);
		runnerPointer.style.color = accent;
		runner.appendChild(runnerPointer);
		const runnerMascot = overlay.add(createAIChatMascot({
			agent,
			size: 20,
			state: 'working',
			shadow: true,
		}));
		runner.appendChild(runnerMascot.element);

		const textToType = hunk.addedText || (isDeletionOnly && !showRemovedPreview ? localize('aiChat.removedLinesPreview', "// Removed line(s)") : '');
		if (!textToType.length) {
			caret.hidden = true;
			runner.hidden = true;
		}
		let zoneId = '';
		const defaultHeaderHeight = 36;
		const defaultPaddingVertical = 14;
		const maxCodeHeight = Math.max(lineHeight * 2, 18 * lineHeight);
		let zoneTop = 0;
		let zoneHeight = defaultHeaderHeight + defaultPaddingVertical + Math.max(lineHeight + 4, 24);

		const overlayWidgetId = `aiChat.editorZone.${nextOverlayWidgetId++}`;
		const overlayWidget: IOverlayWidget = {
			getId: () => overlayWidgetId,
			getDomNode: () => zoneNode,
			getPosition: (): IOverlayWidgetPosition => ({
				preference: { top: zoneTop, left: editor.getLayoutInfo().contentLeft },
			}),
		};
		const syncZoneHeight = () => {
			if (overlay.isDisposed || !zoneId || !editor.hasModel()) { return; }
			const measuredHeader = Math.ceil(zoneHeader.getBoundingClientRect().height);
			const effectiveHeader = Math.max(32, measuredHeader || defaultHeaderHeight);
			const stageStyle = dom.getWindow(codeStage).getComputedStyle(codeStage);
			const stagePad = (parseFloat(stageStyle.paddingTop) || 6) + (parseFloat(stageStyle.paddingBottom) || 6);
			const borderExtra = 4;
			const removedHeight = removedPre && !removedPre.hidden ? Math.min(lineHeight * 7 + 8, Math.ceil(removedPre.scrollHeight) + 4) : 0;
			const addedHeight = codePre.hidden ? 0 : Math.max(lineHeight + 4, Math.ceil(codePre.scrollHeight));
			const measuredCode = Math.max(lineHeight + 4, removedHeight + addedHeight);
			const nextHeight = effectiveHeader + stagePad + borderExtra + Math.min(maxCodeHeight, measuredCode);
			if (nextHeight !== zone.heightInPx) {
				zone.heightInPx = nextHeight;
				editor.changeViewZones(accessor => accessor.layoutZone(zoneId));
			}
		};
		const syncOverlay = () => {
			if (overlay.isDisposed || !editor.hasModel()) { return; }
			const layout = editor.getLayoutInfo();
			zoneNode.style.width = `${Math.max(240, layout.contentWidth - layout.verticalScrollbarWidth)}px`;
			zoneNode.style.height = `${zoneHeight}px`;
			editor.layoutOverlayWidget(overlayWidget);
		};

		editor.addOverlayWidget(overlayWidget);
		overlay.add(toDisposable(() => editor.removeOverlayWidget(overlayWidget)));
		overlay.add(editor.onDidLayoutChange(() => {
			syncOverlay();
			syncZoneHeight();
		}));
		syncOverlay();

		const spacerNode = dom.$('.ai-chat-editor-zone-spacer');
		const zone = {
			afterLineNumber: hunk.afterLineNumber,
			heightInPx: zoneHeight,
			suppressMouseDown: false,
			domNode: spacerNode,
			onDomNodeTop: (top: number) => {
				zoneTop = top;
				editor.layoutOverlayWidget(overlayWidget);
			},
			onComputedHeight: (height: number) => {
				zoneHeight = height;
				syncOverlay();
			},
		};
		editor.changeViewZones(accessor => {
			zoneId = accessor.addZone(zone);
		});
		overlay.add(toDisposable(() => {
			if (zoneId && editor.hasModel()) {
				try {
					editor.changeViewZones(accessor => accessor.removeZone(zoneId));
				} catch { /* Editor may already be tearing down. */ }
			}
		}));

		const updateRunnerPosition = () => {
			const left = Math.max(0, Math.min(Math.max(0, codeStage.clientWidth - 28), caret.offsetLeft + 4));
			const top = Math.max(0, caret.offsetTop - codePre.scrollTop - Math.max(0, 18 - lineHeight) * 0.5);
			runner.style.transform = `translate3d(${left}px, ${top}px, 0)`;
			const stageRect = codeStage.getBoundingClientRect();
			if (stageRect.width > 0 && stageRect.height > 0) {
				this.lastScreenPoint = clampScreenPoint({
					x: stageRect.left + left + 12,
					y: stageRect.top + top + 10,
				}, dom.getWindow(codeStage));
			}
		};

		if (reducedMotion || !textToType.length) {
			typedSpan.textContent = textToType;
			syncZoneHeight();
			updateRunnerPosition();
			await waitCancellable(60, token);
		} else {
			const frames = Math.min(38, Math.max(14, Math.ceil(textToType.length / 4)));
			const totalDurationMs = Math.min(1080, Math.max(540, textToType.length * 16));
			const stepDelay = Math.max(20, Math.round(totalDurationMs / frames));
			for (let frame = 1; frame <= frames; frame++) {
				if (token.isCancellationRequested || overlay.isDisposed || !editor.hasModel()) { return; }
				const sliceEnd = frame === frames ? textToType.length : Math.ceil((textToType.length * frame) / frames);
				const visible = textToType.slice(0, sliceEnd);
				typedSpan.textContent = visible;
				syncZoneHeight();
				updateRunnerPosition();
				codePre.scrollTop = codePre.scrollHeight;
				await waitCancellable(stepDelay, token);
			}
		}

		if (token.isCancellationRequested || overlay.isDisposed) { return; }

		caret.hidden = true;
		runner.hidden = true;

		if (autoApply) {
			// Caller invokes tools.accept(proposal) immediately next, followed by celebrateApplied().
			return;
		}

		statusLabel.textContent = localize('aiChat.editorReadyReview', "{0} prepared this edit", agent.name);
		headerMascot.setState('idle');
		actionRow.hidden = false;
		zoneNode.classList.add('ready');
		syncZoneHeight();
	}

	async celebrateApplied(proposal: IAIChatProposal, agent: IAIChatAgentProfile, token: CancellationToken = CancellationToken.None): Promise<void> {
		const run = this.runCelebrateApplied(proposal, agent, token);
		this.activeCelebratePromise = run;
		try {
			await run;
		} finally {
			if (this.activeCelebratePromise === run) {
				this.activeCelebratePromise = undefined;
			}
		}
	}

	private async runCelebrateApplied(proposal: IAIChatProposal, agent: IAIChatAgentProfile, token: CancellationToken): Promise<void> {
		this.disposeProposal(proposal);
		this.cancelCelebrate();
		const editor = await this.openCodeEditor(proposal.resource, token);
		if (!editor || !editor.hasModel() || token.isCancellationRequested) { return; }

		const cleanupSource = new CancellationTokenSource();
		this.celebrateCleanup.value = cleanupSource;
		const store = new DisposableStore();
		this.transient.value = store;
		store.add(cleanupSource);
		store.add(editor.onDidDispose(() => {
			if (this.transient.value === store) { this.transient.clear(); }
		}));

		const model = editor.getModel();
		const hunk = computeAIChatEditHunk(proposal.original, proposal.modified);
		const appliedStart = proposal.isNewFile ? 1 : Math.min(model.getLineCount(), hunk.firstChangedLine);
		const insertedLineCount = Math.max(1, hunk.addedLines.length);
		const appliedEnd = proposal.isNewFile
			? Math.min(model.getLineCount(), insertedLineCount)
			: Math.min(model.getLineCount(), appliedStart + insertedLineCount - 1);

		editor.revealLinesInCenterIfOutsideViewport(appliedStart, appliedEnd, ScrollType.Smooth);

		const reducedMotion = this.prefersReducedMotion(editor);
		if (!reducedMotion && this.lastScreenPoint) {
			await this.flyToEditorPosition(
				editor,
				{ lineNumber: appliedStart, column: 1 },
				agent,
				proposal.isNewFile
					? localize('aiChat.editorCreating', "{0} · Writing file", agent.name)
					: localize('aiChat.editorApplied', "{0} · Applied!", agent.name),
				undefined,
				cleanupSource.token,
			);
			if (cleanupSource.token.isCancellationRequested || token.isCancellationRequested || this.transient.value !== store || !editor.hasModel()) { return; }
		}

		const decorations = addEditorDecorations(editor, store);
		const cursor = store.add(new EditorMascotCursorWidget(
			editor,
			agent,
			{ lineNumber: appliedStart, column: 1 },
			proposal.isNewFile
				? localize('aiChat.editorCreating', "{0} · Writing file", agent.name)
				: localize('aiChat.editorApplied', "{0} · Applied!", agent.name),
		));

		if (proposal.isNewFile && !reducedMotion) {
			const sweepEnd = Math.min(model.getLineCount(), Math.max(appliedStart, Math.min(12, appliedEnd)));
			for (let line = appliedStart; line <= sweepEnd; line++) {
				if (cleanupSource.token.isCancellationRequested || token.isCancellationRequested || this.transient.value !== store || !editor.hasModel()) { return; }
				const col = Math.min(model.getLineMaxColumn(line), 16);
				const pos = { lineNumber: line, column: col };
				cursor.moveTo(pos, localize('aiChat.editorCreating', "{0} · Writing file", agent.name), 'working', 'write');
				this.updateLastEditorPoint(editor, pos);
				decorations.set([{
					range: new Range(appliedStart, 1, line, model.getLineMaxColumn(line)),
					options: { description: 'aiChat-applied', className: 'ai-chat-editor-applied-line', isWholeLine: true },
				}]);
				await waitCancellable(58, cleanupSource.token);
			}
		} else {
			decorations.set([{
				range: new Range(appliedStart, 1, appliedEnd, model.getLineMaxColumn(appliedEnd)),
				options: { description: 'aiChat-applied', className: 'ai-chat-editor-applied-line', isWholeLine: true },
			}]);
		}

		if (cleanupSource.token.isCancellationRequested || token.isCancellationRequested || this.transient.value !== store || !editor.hasModel()) { return; }

		const endPos = { lineNumber: appliedEnd, column: Math.min(model.getLineMaxColumn(appliedEnd), 12) };
		cursor.moveTo(
			endPos,
			localize('aiChat.editorApplied', "{0} · Applied!", agent.name),
			'celebrate',
			'done',
		);
		this.updateLastEditorPoint(editor, endPos);

		await waitCancellable(reducedMotion ? 200 : 700, cleanupSource.token);
		if (this.transient.value === store) {
			this.transient.clear();
		}
	}

	disposeProposal(proposal: IAIChatProposal): void {
		const existing = this.proposalOverlays.get(proposal);
		if (existing) {
			this.proposalOverlays.delete(proposal);
			existing.dispose();
		}
	}

	clearTransient(): void {
		this.cancelCelebrate();
		this.transient.clear();
	}

	disposeAllProposals(): void {
		this.clearTransient();
		this.resetFlightAnchor();
		for (const overlay of [...this.proposalOverlays.values()]) {
			overlay.dispose();
		}
		this.proposalOverlays.clear();
	}

	private cancelCelebrate(): void {
		this.celebrateCleanup.value?.cancel();
		this.celebrateCleanup.clear();
	}

	private prefersReducedMotion(editor: ICodeEditor): boolean {
		const targetWin = editor.getContainerDomNode().ownerDocument.defaultView;
		return Boolean(targetWin?.matchMedia?.('(prefers-reduced-motion: reduce)').matches || editor.getContainerDomNode().closest('.monaco-reduce-motion'));
	}

	private async openCodeEditor(resource: URI, token: CancellationToken): Promise<ICodeEditor | null> {
		try {
			const pane = await this.editorService.openEditor({
				resource,
				options: { preserveFocus: true, revealIfOpened: true },
			});
			if (token.isCancellationRequested) { return null; }
			return getCodeEditor(pane?.getControl() ?? null);
		} catch {
			return null;
		}
	}
}

function addEditorDecorations(editor: ICodeEditor, store: DisposableStore): IEditorDecorationsCollection {
	const collection = editor.createDecorationsCollection();
	store.add(toDisposable(() => collection.clear()));
	return collection;
}

function makeZoneButton(parent: HTMLElement, label: string, icon: ThemeIcon, primary: boolean, action: () => void, store: DisposableStore): HTMLButtonElement {
	const button = dom.append(parent, dom.$('button.ai-chat-zone-button', { type: 'button', 'aria-label': label })) as HTMLButtonElement;
	if (primary) { button.classList.add('primary'); }
	const glyph = dom.append(button, dom.$('span', { 'aria-hidden': 'true' }));
	glyph.classList.add(...ThemeIcon.asClassNameArray(icon));
	dom.append(button, dom.$('span', undefined, label));
	store.add(dom.addDisposableListener(button, dom.EventType.CLICK, event => {
		event.preventDefault();
		event.stopPropagation();
		action();
	}));
	return button;
}

function buildScanWaypoints(maxScanLine: number): number[] {
	if (maxScanLine <= 1) { return [1]; }
	const step = Math.max(1, Math.floor(maxScanLine / 7));
	const points: number[] = [];
	for (let line = 1; line <= maxScanLine; line += step) {
		points.push(line);
	}
	if (points[points.length - 1] !== maxScanLine) {
		points.push(maxScanLine);
	}
	return points;
}

function getEditorScreenPoint(editor: ICodeEditor, position: IPosition): { x: number; y: number } | undefined {
	const editorDom = editor.getDomNode();
	const visible = editor.getScrolledVisiblePosition(position);
	if (!editorDom || !visible) {
		return undefined;
	}
	const rect = editorDom.getBoundingClientRect();
	if (rect.width <= 0 || rect.height <= 0) {
		return undefined;
	}
	return clampScreenPoint({
		x: rect.left + Math.max(24, visible.left + 12),
		y: rect.top + Math.max(18, Math.min(rect.height - 28, visible.top + visible.height * 0.5)),
	}, dom.getWindow(editorDom));
}

function clampScreenPoint(point: { x: number; y: number }, win: Window): { x: number; y: number } {
	return {
		x: Math.max(16, Math.min(Math.max(16, win.innerWidth - 140), point.x)),
		y: Math.max(16, Math.min(Math.max(16, win.innerHeight - 48), point.y)),
	};
}

function isReducedMotionWindow(win: Window, doc: Document): boolean {
	return Boolean(
		win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
		doc.body?.classList.contains('monaco-reduce-motion'),
	);
}

function resourceBasename(resource: URI): string {
	const slash = resource.path.lastIndexOf('/');
	return slash >= 0 ? resource.path.slice(slash + 1) : resource.path || 'file';
}

function getWorkbenchHost(anchor: HTMLElement | undefined, doc: Document): HTMLElement | null {
	let current: HTMLElement | null = anchor ?? null;
	while (current) {
		if (current.classList.contains('monaco-workbench')) {
			return current;
		}
		current = current.parentElement;
	}
	if (doc.body) {
		for (let i = 0; i < doc.body.children.length; i++) {
			const child = doc.body.children[i];
			if (dom.isHTMLElement(child) && child.classList.contains('monaco-workbench')) {
				return child;
			}
		}
	}
	return doc.body;
}

function waitAnimationFrame(win: Window, token: CancellationToken): Promise<void> {
	if (token.isCancellationRequested) {
		return Promise.resolve();
	}
	return new Promise<void>(resolve => {
		let done = false;
		const finish = () => {
			if (done) { return; }
			done = true;
			sub.dispose();
			resolve();
		};
		const sub = token.onCancellationRequested(finish);
		win.requestAnimationFrame(() => finish());
	});
}

function waitCancellable(ms: number, token: CancellationToken): Promise<void> {
	if (token.isCancellationRequested || ms <= 0) {
		return Promise.resolve();
	}
	return new Promise<void>(resolve => {
		let done = false;
		const finish = () => {
			if (done) { return; }
			done = true;
			clearTimeout(timer);
			sub.dispose();
			resolve();
		};
		const timer = setTimeout(finish, ms);
		const sub = token.onCancellationRequested(finish);
	});
}
