/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as dom from '../../../../base/browser/dom.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import {
	AIChatMascotFinish,
	AIChatMascotGlasses,
	AIChatMascotState,
	getAIChatMascotColor,
	getAIChatMascotShape,
	IAIChatAgentProfile,
	IAIChatMascotPaletteEntry,
	IAIChatMascotShapeSpec,
} from '../common/aiChatAgents.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const EYE_GAP = 13.75;

let nextMascotUid = 1;

export interface IAIChatMascotOptions {
	agent: IAIChatAgentProfile;
	size: number;
	state?: AIChatMascotState;
	interactive?: boolean;
	trackPointerRoot?: HTMLElement;
	shadow?: boolean;
	decorative?: boolean;
}

export interface IAIChatMascotWidget extends IDisposable {
	readonly element: HTMLElement;
	update(agent: IAIChatAgentProfile, state?: AIChatMascotState): void;
	setState(state: AIChatMascotState): void;
}

function hexToRgb(hex: string): [number, number, number] {
	const value = Number.parseInt(hex.slice(1), 16);
	return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function mixHex(aHex: string, bHex: string, t: number): string {
	const a = hexToRgb(aHex);
	const b = hexToRgb(bHex);
	const parts = [0, 1, 2].map(index => Math.round(a[index] + (b[index] - a[index]) * t));
	return `#${parts.map(value => Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0')).join('')}`;
}

/** Preserves chromatic saturation in shaded recesses, matching MausBot's lighting rule. */
function deepShadeHex(hex: string, t: number): string {
	const rgb = hexToRgb(hex);
	const factor = 1 - t;
	const parts = rgb.map(channel => Math.round(channel * (factor * 0.72 + (channel / 255) * factor * 0.35)));
	return `#${parts.map(value => Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0')).join('')}`;
}

function svgEl<K extends keyof SVGElementTagNameMap>(doc: Document, tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
	const node = doc.createElementNS(SVG_NS, tag);
	for (const [key, value] of Object.entries(attrs)) {
		node.setAttribute(key, String(value));
	}
	return node;
}

class AIChatMascotWidget extends Disposable implements IAIChatMascotWidget {
	readonly element: HTMLElement;
	private readonly wrap: HTMLElement;
	private readonly fxSvg: SVGSVGElement;
	private readonly svg: SVGSVGElement;
	private readonly doc: Document;
	private readonly uid: number;
	private agent: IAIChatAgentProfile;
	private state: AIChatMascotState;
	private readonly shadow: boolean;
	private readonly interactive: boolean;
	private readonly trackPointerRoot?: HTMLElement;
	private readonly pointerListeners = this._register(new DisposableStore());

	private faceGroup: SVGGElement | undefined;
	private glassesGroup: SVGGElement | undefined;
	private eyeLeft: SVGRectElement | undefined;
	private eyeRight: SVGRectElement | undefined;
	private hlLeft: SVGEllipseElement | undefined;
	private hlRight: SVGEllipseElement | undefined;

	private gazeX = 0;
	private gazeY = 0;
	private targetGazeX = 0;
	private targetGazeY = 0;
	private blinkValue = 0;
	private nextBlinkAt = 0;
	private hovered = false;
	private lastAppliedKey = '';
	private rafHandle: number | undefined;
	private blinkTimeoutHandle: number | undefined;

	constructor(options: IAIChatMascotOptions) {
		super();
		this.uid = nextMascotUid++;
		this.agent = { ...options.agent };
		this.state = options.state ?? 'idle';
		this.shadow = options.shadow ?? true;
		this.interactive = options.interactive ?? false;
		this.trackPointerRoot = options.trackPointerRoot;

		this.element = dom.$('.ai-chat-mascot');
		this.element.style.width = `${options.size}px`;
		this.element.style.height = `${options.size}px`;
		this.element.dataset.state = this.state;
		if (options.decorative !== false) {
			this.element.setAttribute('aria-hidden', 'true');
		}
		this.doc = this.element.ownerDocument;

		this.fxSvg = svgEl(this.doc, 'svg', { viewBox: '-7 -7 134 134', class: 'ai-chat-mascot-fx', 'aria-hidden': 'true' });
		this.element.appendChild(this.fxSvg);

		this.wrap = dom.append(this.element, dom.$('.ai-chat-mascot-wrap'));
		this.svg = svgEl(this.doc, 'svg', {
			viewBox: '-7 -7 134 134',
			width: options.size,
			height: options.size,
			class: 'ai-chat-mascot-svg',
			'aria-hidden': 'true',
		});
		this.wrap.appendChild(this.svg);

		this.renderBody();
		this.renderFx();
		this.applyPose(true);

		if (this.interactive) {
			this.bindPointerTracking();
			this.scheduleNextBlink(1800);
		}
		this._register(toDisposable(() => {
			this.cancelRaf();
			this.clearBlinkTimeout();
		}));
	}

	update(agent: IAIChatAgentProfile, state?: AIChatMascotState): void {
		const nextState = state ?? this.state;
		const geometryChanged =
			this.agent.shape !== agent.shape ||
			this.agent.color !== agent.color ||
			this.agent.glasses !== agent.glasses ||
			this.agent.finish !== agent.finish ||
			this.state !== nextState;
		this.agent = { ...agent };
		if (state) {
			this.state = state;
			this.element.dataset.state = state;
		}
		if (geometryChanged) {
			this.renderBody();
			this.renderFx();
			this.applyPose(true);
		}
	}

	setState(state: AIChatMascotState): void {
		if (this.state === state) {
			return;
		}
		this.state = state;
		this.element.dataset.state = state;
		this.renderBody();
		this.renderFx();
		this.applyPose(true);
	}

	private renderBody(): void {
		this.svg.replaceChildren();
		const shape: IAIChatMascotShapeSpec = getAIChatMascotShape(this.agent.shape);
		const color: IAIChatMascotPaletteEntry = getAIChatMascotColor(this.agent.color);
		const uid = this.uid;
		const finish: AIChatMascotFinish = this.agent.finish;
		const glasses: AIChatMascotGlasses = this.agent.glasses;
		const ink = '#171B24';

		const defs = svgEl(this.doc, 'defs');
		const glossyGrad = svgEl(this.doc, 'linearGradient', { id: `ai-chat-grad-${uid}`, x1: '1', y1: '0', x2: '0', y2: '1' });
		glossyGrad.appendChild(svgEl(this.doc, 'stop', { offset: '0%', 'stop-color': mixHex(color.hex, '#ffffff', 0.55) }));
		glossyGrad.appendChild(svgEl(this.doc, 'stop', { offset: '55%', 'stop-color': color.hex }));
		glossyGrad.appendChild(svgEl(this.doc, 'stop', { offset: '100%', 'stop-color': mixHex(color.hex, '#000000', 0.42) }));
		defs.appendChild(glossyGrad);

		const matteGrad = svgEl(this.doc, 'linearGradient', { id: `ai-chat-matte-${uid}`, x1: '0.88', y1: '0.1', x2: '0.12', y2: '0.92' });
		matteGrad.appendChild(svgEl(this.doc, 'stop', { offset: '0%', 'stop-color': mixHex(color.hex, '#ffffff', 0.42) }));
		matteGrad.appendChild(svgEl(this.doc, 'stop', { offset: '50%', 'stop-color': color.hex }));
		matteGrad.appendChild(svgEl(this.doc, 'stop', { offset: '100%', 'stop-color': deepShadeHex(color.hex, 0.48) }));
		defs.appendChild(matteGrad);

		const lensGrad = svgEl(this.doc, 'linearGradient', { id: `ai-chat-lens-${uid}`, x1: '0', y1: '0', x2: '1', y2: '1' });
		lensGrad.appendChild(svgEl(this.doc, 'stop', { offset: '0%', 'stop-color': '#ffffff', 'stop-opacity': '0.24' }));
		lensGrad.appendChild(svgEl(this.doc, 'stop', { offset: '55%', 'stop-color': '#ffffff', 'stop-opacity': '0.03' }));
		lensGrad.appendChild(svgEl(this.doc, 'stop', { offset: '100%', 'stop-color': '#ffffff', 'stop-opacity': '0.14' }));
		defs.appendChild(lensGrad);

		this.svg.appendChild(defs);

		if (this.shadow) {
			this.svg.appendChild(svgEl(this.doc, 'ellipse', {
				cx: '60',
				cy: shape.shadowY,
				rx: shape.shadowRx,
				ry: '4.2',
				fill: deepShadeHex(color.hex, 0.7),
				opacity: '0.20',
			}));
		}

		const gradRef = finish === 'matte' ? `url(#ai-chat-matte-${uid})` : `url(#ai-chat-grad-${uid})`;
		this.svg.appendChild(svgEl(this.doc, 'path', { d: shape.path, fill: gradRef }));

		this.faceGroup = svgEl(this.doc, 'g', { transform: `translate(60, ${shape.faceY}) scale(${shape.faceScale})` });
		this.svg.appendChild(this.faceGroup);

		this.eyeLeft = undefined;
		this.eyeRight = undefined;
		this.hlLeft = undefined;
		this.hlRight = undefined;
		this.glassesGroup = undefined;

		if (this.state === 'celebrate') {
			const arcGroup = svgEl(this.doc, 'g');
			arcGroup.appendChild(svgEl(this.doc, 'path', {
				d: `M ${-EYE_GAP - 4.8} 1.5 Q ${-EYE_GAP} -7.2 ${-EYE_GAP + 4.8} 1.5`,
				fill: 'none', stroke: ink, 'stroke-width': '3.4', 'stroke-linecap': 'round',
			}));
			arcGroup.appendChild(svgEl(this.doc, 'path', {
				d: `M ${EYE_GAP - 4.8} 1.5 Q ${EYE_GAP} -7.2 ${EYE_GAP + 4.8} 1.5`,
				fill: 'none', stroke: ink, 'stroke-width': '3.4', 'stroke-linecap': 'round',
			}));
			this.faceGroup.appendChild(arcGroup);
		} else {
			const eyesGroup = svgEl(this.doc, 'g', { transform: `translate(0, ${this.state === 'thinking' ? -1.6 : 0})` });
			this.eyeLeft = svgEl(this.doc, 'rect', { x: -EYE_GAP - 3.6, y: -6.8, width: 7.2, height: 13.6, rx: 3.6, fill: ink });
			this.eyeRight = svgEl(this.doc, 'rect', { x: EYE_GAP - 3.6, y: -6.8, width: 7.2, height: 13.6, rx: 3.6, fill: ink });
			this.hlLeft = svgEl(this.doc, 'ellipse', {
				cx: -EYE_GAP + 1.15, cy: -3, rx: 1.15, ry: 2.1, fill: '#ffffff', opacity: '0.45',
				transform: `rotate(-14 ${-EYE_GAP + 1.15} -3)`,
			});
			this.hlRight = svgEl(this.doc, 'ellipse', {
				cx: EYE_GAP + 1.15, cy: -3, rx: 1.15, ry: 2.1, fill: '#ffffff', opacity: '0.45',
				transform: `rotate(-14 ${EYE_GAP + 1.15} -3)`,
			});
			eyesGroup.append(this.eyeLeft, this.eyeRight, this.hlLeft, this.hlRight);
			this.faceGroup.appendChild(eyesGroup);
		}

		if (this.state === 'celebrate') {
			this.faceGroup.appendChild(svgEl(this.doc, 'path', {
				d: 'M -7.5 13 Q 0 21.5 7.5 13',
				fill: 'none', stroke: ink, 'stroke-width': '3.5', 'stroke-linecap': 'round',
			}));
		} else if (this.state === 'thinking') {
			this.faceGroup.appendChild(svgEl(this.doc, 'circle', { cx: 3, cy: 14.5, r: 2.7, fill: ink }));
		} else if (this.state === 'working') {
			this.faceGroup.appendChild(svgEl(this.doc, 'path', {
				d: 'M -5.5 13.2 Q 0 16.5 5.5 13.2',
				fill: 'none', stroke: ink, 'stroke-width': '3.2', 'stroke-linecap': 'round',
			}));
		} else {
			this.faceGroup.appendChild(svgEl(this.doc, 'path', {
				d: 'M -6.5 12.5 Q 0 18.2 6.5 12.5',
				fill: 'none', stroke: ink, 'stroke-width': '3.3', 'stroke-linecap': 'round',
			}));
		}

		if (glasses !== 'none') {
			const lensFill = `url(#ai-chat-lens-${uid})`;
			this.glassesGroup = svgEl(this.doc, 'g', { transform: 'translate(0, 0)' });
			if (glasses === 'pantos') {
				this.glassesGroup.append(
					svgEl(this.doc, 'rect', { x: -24, y: -10.8, width: 20.5, height: 18.6, rx: 7.6, fill: lensFill, stroke: '#171B23', 'stroke-width': '2.85' }),
					svgEl(this.doc, 'rect', { x: 3.5, y: -10.8, width: 20.5, height: 18.6, rx: 7.6, fill: lensFill, stroke: '#171B23', 'stroke-width': '2.85' }),
					svgEl(this.doc, 'line', { x1: -3.5, y1: -2.2, x2: 3.5, y2: -2.2, stroke: '#171B23', 'stroke-width': '2.8', 'stroke-linecap': 'round' }),
				);
			} else {
				this.glassesGroup.append(
					svgEl(this.doc, 'circle', { cx: -13.75, cy: -1.2, r: 11, fill: lensFill, stroke: '#222835', 'stroke-width': '2.45' }),
					svgEl(this.doc, 'circle', { cx: 13.75, cy: -1.2, r: 11, fill: lensFill, stroke: '#222835', 'stroke-width': '2.45' }),
					svgEl(this.doc, 'circle', { cx: -13.75, cy: -1.2, r: 9.5, fill: 'none', stroke: '#ffffff', 'stroke-width': '0.7', opacity: '0.38' }),
					svgEl(this.doc, 'circle', { cx: 13.75, cy: -1.2, r: 9.5, fill: 'none', stroke: '#ffffff', 'stroke-width': '0.7', opacity: '0.38' }),
					svgEl(this.doc, 'path', { d: 'M -2.75 -1.8 Q 0 -4.8 2.75 -1.8', fill: 'none', stroke: '#222835', 'stroke-width': '2.4', 'stroke-linecap': 'round' }),
				);
			}
			this.faceGroup.appendChild(this.glassesGroup);
		}
	}

	private renderFx(): void {
		this.fxSvg.replaceChildren();
		const color = getAIChatMascotColor(this.agent.color);
		if (this.state === 'working') {
			const orbit = svgEl(this.doc, 'g', { class: 'ai-chat-mascot-orbit' });
			orbit.append(
				svgEl(this.doc, 'circle', {
					cx: 60, cy: 60, r: 53, fill: 'none', stroke: color.hex,
					'stroke-width': '2.8', 'stroke-dasharray': '48 120', 'stroke-linecap': 'round', opacity: '0.88',
				}),
				svgEl(this.doc, 'circle', {
					cx: 60, cy: 60, r: 53, fill: 'none', stroke: color.rim,
					'stroke-width': '2.1', 'stroke-dasharray': '22 146', 'stroke-dashoffset': '-90', 'stroke-linecap': 'round', opacity: '0.78',
				}),
			);
			this.fxSvg.appendChild(orbit);
		} else if (this.state === 'thinking') {
			this.fxSvg.append(
				svgEl(this.doc, 'circle', { cx: 93, cy: 24, r: 2.8, fill: color.hex, opacity: '0.88', class: 'ai-chat-mascot-thought' }),
				svgEl(this.doc, 'circle', { cx: 103, cy: 14, r: 3.8, fill: color.rim, stroke: color.hex, 'stroke-width': '1.2', opacity: '0.95', class: 'ai-chat-mascot-thought' }),
			);
		} else if (this.state === 'celebrate') {
			const dots: readonly [number, number, number, string, string][] = [
				[18, 24, 3, '#0EA5C6', '0s'],
				[102, 26, 3, '#E78531', '0.2s'],
				[22, 96, 2.6, '#009957', '0.4s'],
				[98, 94, 2.8, '#D84F8B', '0.6s'],
			];
			for (const [cx, cy, r, fill, delay] of dots) {
				const dot = svgEl(this.doc, 'circle', { cx, cy, r, fill, class: 'ai-chat-mascot-confetti' });
				dot.style.animationDelay = delay;
				this.fxSvg.appendChild(dot);
			}
		}
	}

	private isReducedMotion(): boolean {
		const win = dom.getWindow(this.element);
		if (win.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
			return true;
		}
		return !!this.element.closest('.monaco-reduce-motion');
	}

	private bindPointerTracking(): void {
		const target = this.trackPointerRoot ?? this.element;
		this.pointerListeners.add(dom.addDisposableListener(target, dom.EventType.POINTER_MOVE, event => {
			if (this.isReducedMotion()) {
				return;
			}
			const rect = target.getBoundingClientRect();
			if (!rect.width || !rect.height) {
				return;
			}
			const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
			const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
			this.hovered = true;
			this.targetGazeX = Math.max(-1, Math.min(1, nx * 1.1));
			this.targetGazeY = Math.max(-1, Math.min(1, ny * 1.1));
			this.startRaf();
		}));
		this.pointerListeners.add(dom.addDisposableListener(target, dom.EventType.POINTER_LEAVE, () => {
			this.hovered = false;
			this.targetGazeX = 0;
			this.targetGazeY = 0;
			this.startRaf();
		}));
	}

	private scheduleNextBlink(delayMs = 2600 + Math.random() * 2800): void {
		this.clearBlinkTimeout();
		const win = dom.getWindow(this.element);
		this.blinkTimeoutHandle = win.setTimeout(() => {
			this.blinkTimeoutHandle = undefined;
			if (!this.isReducedMotion() && (this.hovered || this.state !== 'idle')) {
				this.nextBlinkAt = performance.now();
				this.startRaf();
			} else {
				this.scheduleNextBlink();
			}
		}, delayMs);
	}

	private startRaf(): void {
		if (this.rafHandle !== undefined || this.isReducedMotion()) {
			return;
		}
		const win = dom.getWindow(this.element);
		const step = (now: number) => {
			this.rafHandle = undefined;
			this.gazeX += (this.targetGazeX - this.gazeX) * 0.16;
			this.gazeY += (this.targetGazeY - this.gazeY) * 0.16;
			if (this.nextBlinkAt > 0) {
				const dt = now - this.nextBlinkAt;
				if (dt < 140) {
					this.blinkValue = Math.sin((dt / 140) * Math.PI);
				} else {
					this.blinkValue = 0;
					this.nextBlinkAt = 0;
					this.scheduleNextBlink();
				}
			}
			this.applyPose(false);
			const settled =
				Math.abs(this.targetGazeX - this.gazeX) < 0.004 &&
				Math.abs(this.targetGazeY - this.gazeY) < 0.004 &&
				this.nextBlinkAt === 0 &&
				this.blinkValue === 0;
			if (!settled) {
				this.rafHandle = win.requestAnimationFrame(step);
			}
		};
		this.rafHandle = win.requestAnimationFrame(step);
	}

	private cancelRaf(): void {
		if (this.rafHandle !== undefined) {
			dom.getWindow(this.element).cancelAnimationFrame(this.rafHandle);
			this.rafHandle = undefined;
		}
	}

	private clearBlinkTimeout(): void {
		if (this.blinkTimeoutHandle !== undefined) {
			dom.getWindow(this.element).clearTimeout(this.blinkTimeoutHandle);
			this.blinkTimeoutHandle = undefined;
		}
	}

	private applyPose(force: boolean): void {
		if (!this.faceGroup) {
			return;
		}
		const key = `${this.gazeX.toFixed(3)}|${this.gazeY.toFixed(3)}|${this.blinkValue.toFixed(3)}`;
		if (!force && key === this.lastAppliedKey) {
			return;
		}
		this.lastAppliedKey = key;
		const shape = getAIChatMascotShape(this.agent.shape);
		const fx = 60 + this.gazeX * 5.2;
		const fy = shape.faceY + this.gazeY * 3.8;
		const tilt = this.gazeX * 4.0;
		const hOpen = Math.max(1.4, 13.6 * (1 - this.blinkValue));
		const eyeY = (-hOpen / 2).toFixed(2);
		const eyeRx = Math.min(3.6, hOpen * 0.5).toFixed(2);
		const hlOpacity = this.blinkValue > 0.35 ? '0' : '0.45';

		this.faceGroup.setAttribute('transform', `translate(${fx.toFixed(2)}, ${fy.toFixed(2)}) scale(${shape.faceScale}) rotate(${tilt.toFixed(2)})`);
		if (this.glassesGroup) {
			this.glassesGroup.setAttribute('transform', `translate(${(this.gazeX * 1.25).toFixed(2)}, ${(this.gazeY * 0.9).toFixed(2)})`);
		}
		if (this.eyeLeft && this.eyeRight) {
			for (const eye of [this.eyeLeft, this.eyeRight]) {
				eye.setAttribute('y', eyeY);
				eye.setAttribute('height', hOpen.toFixed(2));
				eye.setAttribute('rx', eyeRx);
			}
		}
		if (this.hlLeft && this.hlRight) {
			this.hlLeft.setAttribute('opacity', hlOpacity);
			this.hlRight.setAttribute('opacity', hlOpacity);
		}
	}
}

export function createAIChatMascot(options: IAIChatMascotOptions): IAIChatMascotWidget {
	return new AIChatMascotWidget(options);
}
