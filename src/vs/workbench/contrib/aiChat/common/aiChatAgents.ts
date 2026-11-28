/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export type AIChatMascotShape =
	| 'curly16'
	| 'curly14'
	| 'circle'
	| 'squircle'
	| 'blob'
	| 'capsule'
	| 'drop'
	| 'hexagon'
	| 'star'
	| 'cloud';

export type AIChatMascotColor = 'purple' | 'cyan' | 'blue' | 'green' | 'orange' | 'coral' | 'pink' | 'chrome';
export type AIChatMascotGlasses = 'none' | 'round' | 'pantos';
export type AIChatMascotFinish = 'matte' | 'glossy';
export type AIChatMascotState = 'idle' | 'thinking' | 'working' | 'celebrate';

export interface IAIChatMascotPaletteEntry {
	readonly id: AIChatMascotColor;
	readonly label: string;
	readonly hex: string;
	readonly rim: string;
}

export interface IAIChatMascotShapeSpec {
	readonly id: AIChatMascotShape;
	readonly label: string;
	readonly path: string;
	readonly faceY: number;
	readonly faceScale: number;
	readonly shadowRx: number;
	readonly shadowY: number;
}

export interface IAIChatAgentProfile {
	readonly id: string;
	name: string;
	shape: AIChatMascotShape;
	color: AIChatMascotColor;
	glasses: AIChatMascotGlasses;
	finish: AIChatMascotFinish;
	instructions: string;
	readonly builtIn?: boolean;
}

export const MAX_AI_CHAT_AGENTS = 24;
export const MAX_AI_CHAT_AGENT_INSTRUCTIONS = 8_000;
export const DEFAULT_AI_CHAT_AGENT_ID = 'meri';

export const AI_CHAT_MASCOT_PALETTE: readonly IAIChatMascotPaletteEntry[] = [
	{ id: 'purple', label: 'Purple', hex: '#8057C8', rim: '#DFC7FF' },
	{ id: 'cyan', label: 'Cyan', hex: '#0EA5C6', rim: '#B6F5FF' },
	{ id: 'blue', label: 'Blue', hex: '#377FE6', rim: '#C2DEFF' },
	{ id: 'green', label: 'Green', hex: '#009957', rim: '#AEF8CE' },
	{ id: 'orange', label: 'Orange', hex: '#E78531', rim: '#FFE0C2' },
	{ id: 'coral', label: 'Coral', hex: '#E5634E', rim: '#FFD1C7' },
	{ id: 'pink', label: 'Pink', hex: '#D84F8B', rim: '#FFC9E2' },
	{ id: 'chrome', label: 'Silver', hex: '#A4AEBA', rim: '#F4F7FA' },
];

export const DEFAULT_AI_CHAT_AGENT: IAIChatAgentProfile = {
	id: DEFAULT_AI_CHAT_AGENT_ID,
	name: 'Meri',
	shape: 'curly16',
	color: 'purple',
	glasses: 'round',
	finish: 'matte',
	instructions: '',
	builtIn: true,
};

function buildCurlyPath(cx: number, cy: number, baseR: number, lobes: number, amp: number, twist = 0): string {
	let d = '';
	for (let i = 0; i < lobes; i++) {
		const a0 = (i / lobes) * Math.PI * 2 + twist;
		const a1 = ((i + 1) / lobes) * Math.PI * 2 + twist;
		const aMid = (a0 + a1) * 0.5;
		const rEdge = baseR * (0.92 + 0.03 * Math.sin(i * 2.1));
		const rTip = baseR + amp * (0.85 + 0.25 * Math.cos(i * 1.7));
		const x0 = cx + Math.cos(a0) * rEdge;
		const y0 = cy + Math.sin(a0) * rEdge;
		const xc = cx + Math.cos(aMid) * rTip;
		const yc = cy + Math.sin(aMid) * rTip;
		const x1 = cx + Math.cos(a1) * rEdge;
		const y1 = cy + Math.sin(a1) * rEdge;
		if (i === 0) {
			d += `M ${x0.toFixed(2)} ${y0.toFixed(2)} `;
		}
		d += `Q ${xc.toFixed(2)} ${yc.toFixed(2)} ${x1.toFixed(2)} ${y1.toFixed(2)} `;
	}
	return `${d}Z`;
}

function buildRoundedStarPath(cx: number, cy: number, outerR: number, innerR: number): string {
	const pts: [number, number][] = [];
	for (let i = 0; i < 10; i++) {
		const a = (i / 10) * Math.PI * 2 - Math.PI / 2;
		const r = i % 2 === 0 ? outerR : innerR;
		pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
	}
	const round = 0.28;
	let d = '';
	for (let i = 0; i < pts.length; i++) {
		const prev = pts[(i - 1 + pts.length) % pts.length];
		const curr = pts[i];
		const next = pts[(i + 1) % pts.length];
		const p1: [number, number] = [curr[0] + (prev[0] - curr[0]) * round, curr[1] + (prev[1] - curr[1]) * round];
		const p2: [number, number] = [curr[0] + (next[0] - curr[0]) * round, curr[1] + (next[1] - curr[1]) * round];
		d += i === 0 ? `M ${p1[0].toFixed(2)} ${p1[1].toFixed(2)} ` : `L ${p1[0].toFixed(2)} ${p1[1].toFixed(2)} `;
		d += `Q ${curr[0].toFixed(2)} ${curr[1].toFixed(2)} ${p2[0].toFixed(2)} ${p2[1].toFixed(2)} `;
	}
	return `${d}Z`;
}

export const AI_CHAT_MASCOT_SHAPES: readonly IAIChatMascotShapeSpec[] = [
	{
		id: 'curly16',
		label: 'Curly Puff',
		path: buildCurlyPath(60, 61, 40.5, 16, 8.8, 0),
		faceY: 59,
		faceScale: 1,
		shadowRx: 27,
		shadowY: 106,
	},
	{
		id: 'curly14',
		label: 'Curly Wave',
		path: buildCurlyPath(60, 61, 41.5, 14, 7.6, 0.12),
		faceY: 59,
		faceScale: 1,
		shadowRx: 28,
		shadowY: 105,
	},
	{
		id: 'circle',
		label: 'Circle',
		path: 'M 104 60 A 44 44 0 1 1 16 60 A 44 44 0 1 1 104 60 Z',
		faceY: 59,
		faceScale: 1.04,
		shadowRx: 26,
		shadowY: 108,
	},
	{
		id: 'squircle',
		label: 'Squircle',
		path: 'M 60 16 C 93 16 104 27 104 60 C 104 93 93 104 60 104 C 27 104 16 93 16 60 C 16 27 27 16 60 16 Z',
		faceY: 59,
		faceScale: 1.06,
		shadowRx: 30,
		shadowY: 108,
	},
	{
		id: 'blob',
		label: 'Blob',
		path: 'M 58 16 C 76 14 92 23 100 38 C 107 54 105 74 94 88 C 82 102 62 108 44 101 C 26 95 14 78 15 59 C 16 38 38 18 58 16 Z',
		faceY: 60,
		faceScale: 0.98,
		shadowRx: 27,
		shadowY: 108,
	},
	{
		id: 'capsule',
		label: 'Capsule',
		path: 'M 60 12 C 79 12 94 27 94 46 L 94 74 C 94 93 79 108 60 108 C 41 108 26 93 26 74 L 26 46 C 26 27 41 12 60 12 Z',
		faceY: 55,
		faceScale: 0.88,
		shadowRx: 22,
		shadowY: 111,
	},
	{
		id: 'drop',
		label: 'Drop',
		path: 'M 56 16 Q 60 9 64 16 C 78 36 96 55 96 74 C 96 94 80 108 60 108 C 40 108 24 94 24 74 C 24 55 42 36 56 16 Z',
		faceY: 71,
		faceScale: 0.9,
		shadowRx: 24,
		shadowY: 111,
	},
	{
		id: 'hexagon',
		label: 'Hexagon',
		path: 'M 51 19 Q 60 14 69 19 L 91 32 Q 100 37 100 47 L 100 73 Q 100 83 91 88 L 69 101 Q 60 106 51 101 L 29 88 Q 20 83 20 73 L 20 47 Q 20 37 29 32 Z',
		faceY: 59,
		faceScale: 0.95,
		shadowRx: 26,
		shadowY: 109,
	},
	{
		id: 'star',
		label: 'Star',
		path: buildRoundedStarPath(60, 62, 48, 30),
		faceY: 63,
		faceScale: 0.82,
		shadowRx: 24,
		shadowY: 109,
	},
	{
		id: 'cloud',
		label: 'Cloud',
		path: 'M 30 92 C 16 92 10 82 10 71 C 10 59 18 51 28 50 C 31 33 45 22 61 22 C 76 22 88 31 91 44 C 103 44 111 54 111 67 C 111 81 102 92 89 92 Z',
		faceY: 64,
		faceScale: 0.94,
		shadowRx: 34,
		shadowY: 98,
	},
];

const VALID_SHAPES = new Set<string>(AI_CHAT_MASCOT_SHAPES.map(shape => shape.id));
const VALID_COLORS = new Set<string>(AI_CHAT_MASCOT_PALETTE.map(color => color.id));

export function validAIChatMascotShape(value: unknown, fallback: AIChatMascotShape = DEFAULT_AI_CHAT_AGENT.shape): AIChatMascotShape {
	return typeof value === 'string' && VALID_SHAPES.has(value) ? value as AIChatMascotShape : fallback;
}

export function validAIChatMascotColor(value: unknown, fallback: AIChatMascotColor = DEFAULT_AI_CHAT_AGENT.color): AIChatMascotColor {
	return typeof value === 'string' && VALID_COLORS.has(value) ? value as AIChatMascotColor : fallback;
}

export function validAIChatMascotGlasses(value: unknown, fallback: AIChatMascotGlasses = DEFAULT_AI_CHAT_AGENT.glasses): AIChatMascotGlasses {
	return value === 'none' || value === 'round' || value === 'pantos' ? value : fallback;
}

export function validAIChatMascotFinish(value: unknown, fallback: AIChatMascotFinish = DEFAULT_AI_CHAT_AGENT.finish): AIChatMascotFinish {
	return value === 'matte' || value === 'glossy' ? value : fallback;
}

export function getAIChatMascotShape(shape: AIChatMascotShape): IAIChatMascotShapeSpec {
	return AI_CHAT_MASCOT_SHAPES.find(item => item.id === shape) || AI_CHAT_MASCOT_SHAPES[0];
}

export function getAIChatMascotColor(color: AIChatMascotColor): IAIChatMascotPaletteEntry {
	return AI_CHAT_MASCOT_PALETTE.find(item => item.id === color) || AI_CHAT_MASCOT_PALETTE[0];
}

/** Restores custom agent profiles from IDE storage, ensuring built-in Meri is always present. */
export function restoreAIChatAgents(raw: string | undefined): IAIChatAgentProfile[] {
	const result: IAIChatAgentProfile[] = [{ ...DEFAULT_AI_CHAT_AGENT }];
	try {
		const parsed: unknown = JSON.parse(raw || '[]');
		if (!Array.isArray(parsed)) {
			return result;
		}
		const seen = new Set<string>([DEFAULT_AI_CHAT_AGENT_ID]);
		for (const item of parsed) {
			if (!item || typeof item !== 'object') {
				continue;
			}
			const record = item as Partial<IAIChatAgentProfile>;
			if (typeof record.id !== 'string' || !/^[\w-]{1,64}$/.test(record.id)) {
				continue;
			}
			if (record.id === DEFAULT_AI_CHAT_AGENT_ID) {
				result[0] = {
					id: DEFAULT_AI_CHAT_AGENT_ID,
					name: typeof record.name === 'string' && record.name.trim() ? record.name.trim().slice(0, 32) : DEFAULT_AI_CHAT_AGENT.name,
					shape: validAIChatMascotShape(record.shape, DEFAULT_AI_CHAT_AGENT.shape),
					color: validAIChatMascotColor(record.color, DEFAULT_AI_CHAT_AGENT.color),
					glasses: validAIChatMascotGlasses(record.glasses, DEFAULT_AI_CHAT_AGENT.glasses),
					finish: validAIChatMascotFinish(record.finish, DEFAULT_AI_CHAT_AGENT.finish),
					instructions: typeof record.instructions === 'string' ? record.instructions.slice(0, MAX_AI_CHAT_AGENT_INSTRUCTIONS) : '',
					builtIn: true,
				};
				continue;
			}
			if (seen.has(record.id) || result.length >= MAX_AI_CHAT_AGENTS) {
				continue;
			}
			seen.add(record.id);
			result.push({
				id: record.id,
				name: typeof record.name === 'string' && record.name.trim() ? record.name.trim().slice(0, 32) : 'Agent',
				shape: validAIChatMascotShape(record.shape, 'circle'),
				color: validAIChatMascotColor(record.color, 'cyan'),
				glasses: validAIChatMascotGlasses(record.glasses, 'none'),
				finish: validAIChatMascotFinish(record.finish, 'glossy'),
				instructions: typeof record.instructions === 'string' ? record.instructions.slice(0, MAX_AI_CHAT_AGENT_INSTRUCTIONS) : '',
			});
		}
	} catch {
		return [{ ...DEFAULT_AI_CHAT_AGENT }];
	}
	return result;
}
