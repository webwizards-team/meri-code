/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Optional maintainer task. Normal builds use the checked-in assets and need no network.
import { mkdir, readFile, writeFile, copyFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const root = path.resolve(import.meta.dirname, '../..');
const icons = path.join(root, 'extensions/theme-graphite/icons');
const fonts = path.join(root, 'src/vs/workbench/contrib/modernUI/browser/media/fonts');
await Promise.all([mkdir(icons, { recursive: true }), mkdir(fonts, { recursive: true })]);
const temporary = await mkdtemp(path.join(process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Temp/opencode') : tmpdir(), 'graphite-assets-'));

async function download(url, destination) {
	const response = await fetch(url);
	if (!response.ok) { throw new Error(`${response.status}: ${url}`); }
	await writeFile(destination, Buffer.from(await response.arrayBuffer()));
}

try {
	await download('https://registry.npmjs.org/lucide-static/-/lucide-static-0.468.0.tgz', path.join(temporary, 'lucide.tgz'));
	execFileSync('tar', ['-xf', path.join(temporary, 'lucide.tgz'), '-C', temporary]);
	const source = path.join(temporary, 'package');
	const info = JSON.parse(await readFile(path.join(source, 'font/info.json'), 'utf8'));
	await copyFile(path.join(source, 'font/lucide.woff2'), path.join(icons, 'lucide.woff2'));
	await copyFile(path.join(source, 'LICENSE'), path.join(icons, 'LICENSE-Lucide.txt'));
	const mapping = {
		'files': 'files', 'search': 'search', 'source-control': 'git-branch', 'debug-alt': 'bug-play', 'extensions': 'blocks',
		'settings-gear': 'settings-2', 'settings': 'settings-2', 'account': 'circle-user-round', 'accounts-view-bar-icon': 'circle-user-round',
		'chat-sparkle': 'sparkles', 'chat-view-icon': 'sparkles', 'ai-chat-view-icon': 'sparkles', 'comment-discussion': 'messages-square',
		'add': 'plus', 'remove': 'minus', 'close': 'x', 'check': 'check', 'copy': 'copy', 'attach': 'paperclip', 'history': 'history',
		'arrow-up': 'arrow-up', 'arrow-down': 'arrow-down', 'chevron-down': 'chevron-down', 'chevron-right': 'chevron-right',
		'chevron-left': 'chevron-left', 'chevron-up': 'chevron-up', 'more': 'ellipsis', 'ellipsis': 'ellipsis',
		'refresh': 'rotate-cw', 'trash': 'trash-2', 'edit': 'pencil', 'book': 'book-open', 'bug': 'bug', 'beaker': 'flask-conical',
		'diff': 'git-compare-arrows', 'go-to-file': 'file-code-2', 'terminal': 'terminal', 'error': 'circle-x', 'warning': 'triangle-alert',
		'info': 'info', 'folder': 'folder', 'folder-opened': 'folder-open', 'new-file': 'file-plus-2', 'new-folder': 'folder-plus',
		'split-horizontal': 'columns-2', 'split-vertical': 'rows-2', 'layout': 'panels-top-left', 'filter': 'list-filter', 'save': 'save',
	};
	const iconDefinitions = Object.fromEntries(Object.entries(mapping).map(([id, name]) => {
		if (!info[name]) { throw new Error(`Missing Lucide icon: ${name}`); }
		return [id, { fontCharacter: String.fromCodePoint(parseInt(info[name].encodedCode.slice(1), 16)), fontId: 'lucide' }];
	}));
	await writeFile(path.join(icons, 'graphite-product-icon-theme.json'), JSON.stringify({ fonts: [{ id: 'lucide', src: [{ path: './lucide.woff2', format: 'woff2' }], weight: 'normal', style: 'normal' }], iconDefinitions }, null, '\t') + '\n');
	const fileTypes = { file: ['file', '#99a3bc', '#616b82'], folder: ['folder', '#b3a4e8', '#7962ae'], folderOpen: ['folder-open', '#c5b7f4', '#7962ae'], code: ['file-code-2', '#92b6f4', '#3869aa'], script: ['file-code', '#e1c484', '#896821'], data: ['braces', '#d8b894', '#92613b'], text: ['file-text', '#b7b0da', '#7661a4'], style: ['palette', '#c3a5e3', '#8956ad'], image: ['image', '#a4cbbb', '#38775c'], config: ['settings-2', '#a4aec4', '#616b82'] };
	const definitions = {};
	for (const [id, [name, dark, light]] of Object.entries(fileTypes)) {
		const svg = await readFile(path.join(source, `icons/${name}.svg`), 'utf8');
		for (const [suffix, color] of [['', dark], ['-light', light]]) {
			const filename = `${id}${suffix}.svg`;
			await writeFile(path.join(icons, filename), svg.replace('stroke="currentColor"', `stroke="${color}"`));
			definitions[id + suffix] = { iconPath: './' + filename };
		}
	}
	const associations = suffix => ({ file: 'file' + suffix, folder: 'folder' + suffix, folderExpanded: 'folderOpen' + suffix, rootFolder: 'folder' + suffix, rootFolderExpanded: 'folderOpen' + suffix,
		fileExtensions: Object.fromEntries(Object.entries({ ts: 'code', tsx: 'code', js: 'script', jsx: 'script', mjs: 'script', json: 'data', yaml: 'data', yml: 'data', md: 'text', txt: 'text', css: 'style', scss: 'style', html: 'code', py: 'code', rs: 'code', go: 'code', svg: 'image', png: 'image', jpg: 'image', toml: 'config', ini: 'config', bat: 'config', sh: 'config' }).map(([ext, id]) => [ext, id + suffix])),
		fileNames: { 'package.json': 'data' + suffix, 'tsconfig.json': 'config' + suffix, '.gitignore': 'config' + suffix, 'Dockerfile': 'config' + suffix },
	});
	await writeFile(path.join(icons, 'graphite-file-icon-theme.json'), JSON.stringify({ iconDefinitions: definitions, ...associations(''), light: associations('-light'), hidesExplorerArrows: false }, null, '\t') + '\n');
	await Promise.all([
		download('https://raw.githubusercontent.com/rsms/inter/v4.1/docs/font-files/InterVariable.woff2', path.join(fonts, 'InterVariable.woff2')),
		download('https://raw.githubusercontent.com/rsms/inter/v4.1/LICENSE.txt', path.join(fonts, 'LICENSE-Inter.txt')),
		download('https://raw.githubusercontent.com/rastikerdar/vazirmatn/v33.003/fonts/webfonts/Vazirmatn%5Bwght%5D.woff2', path.join(fonts, 'Vazirmatn.woff2')),
		download('https://raw.githubusercontent.com/rastikerdar/vazirmatn/v33.003/OFL.txt', path.join(fonts, 'LICENSE-Vazirmatn.txt')),
		download('https://raw.githubusercontent.com/JetBrains/JetBrainsMono/v2.304/fonts/webfonts/JetBrainsMono-Regular.woff2', path.join(fonts, 'JetBrainsMono.woff2')),
		download('https://raw.githubusercontent.com/JetBrains/JetBrainsMono/v2.304/OFL.txt', path.join(fonts, 'LICENSE-JetBrainsMono.txt')),
	]);
	console.log('Meri Code assets synchronized: Lucide 0.468.0, Inter 4.1, Vazirmatn 33.003, JetBrains Mono 2.304.');
} finally {
	await rm(temporary, { recursive: true, force: true });
}
