/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// A real web workbench with a disposable workspace. No user settings or files are changed.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { createModelProxy } from './modelProxy.mjs';
import { createAIApplicationBridge } from '../../build/graphite/aiApplicationBridge.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const port = Number(process.env.GRAPHITE_PREVIEW_PORT || 9847);
const origin = `http://127.0.0.1:${port}`;
const css = fs.readdirSync(path.join(root, 'out'), { recursive: true }).filter(name => String(name).endsWith('.css')).map(name => String(name).replaceAll('\\', '/'));
const imports = Object.fromEntries(css.map(name => {
	const url = `${origin}/out/${name}`;
	return [url, 'data:application/javascript;base64,' + Buffer.from(`globalThis._VSCODE_CSS_LOAD(${JSON.stringify(url)});`).toString('base64')];
}));
const extensions = ['theme-graphite', 'theme-defaults', 'typescript-basics', 'json', 'markdown-basics'].map(name => ({ scheme: 'http', authority: `127.0.0.1:${port}`, path: '/extensions/' + name }));
const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Graphite Preview</title>
<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#14161d}</style><style id="modules"></style>
<script>globalThis._VSCODE_FILE_ROOT=${JSON.stringify(origin + '/out')};globalThis._VSCODE_CSS_LOAD=url=>{const sheet=document.getElementById('modules').sheet;sheet.insertRule('@import url('+url+');',sheet.cssRules.length);};</script>
<script type="importmap">${JSON.stringify({ imports })}</script></head><body><script type="module">
import {create,commands,URI} from '/out/vs/workbench/workbench.web.main.internal.js';
import '/out/vs/workbench/contrib/aiChat/test/browser/fixtures/graphitePreview.js';
globalThis.graphiteCommands=commands;
create(document.body,{
	productConfiguration:{nameShort:'Graphite',nameLong:'Graphite Preview',enableTelemetry:false},
	additionalBuiltinExtensions:${JSON.stringify(extensions)},
	enableWorkspaceTrust:false,
	configurationDefaults:{'workbench.commandCenter':true,'window.menuBarVisibility':'compact','telemetry.telemetryLevel':'off','security.workspace.trust.enabled':false,'editor.minimap.enabled':false,'aiChat.proxyUrl':${JSON.stringify(origin + '/ai-chat/proxy')}},
	workspaceProvider:{workspace:{folderUri:URI.parse('graphite-preview:/workspace')},open:async()=>false},
});</script></body></html>`;

const types = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.html': 'text/html', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.wasm': 'application/wasm' };
const modelProxy = createModelProxy(origin);
const applicationBridge = createAIApplicationBridge(origin);
const server = http.createServer((request, response) => {
	const url = new URL(request.url, origin);
	if (url.pathname === '/ai-chat/proxy') { void modelProxy(request, response); return; }
	if (url.pathname.startsWith('/ai-chat/apps/')) { void applicationBridge(request, response); return; }
	if (url.pathname === '/') { response.writeHead(200, { 'Content-Type': 'text/html' }); response.end(html); return; }
	const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
	const relative = path.relative(root, file);
	const category = relative.split(path.sep)[0];
	if (!file.startsWith(root + path.sep) || !['out', 'extensions', 'node_modules', 'resources'].includes(category) || relative.split(path.sep).some(segment => segment.startsWith('.')) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { response.writeHead(404); response.end(); return; }
	response.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Access-Control-Allow-Origin': '*' });
	fs.createReadStream(file).pipe(response);
});
server.listen(port, '127.0.0.1');
await once(server, 'listening');
console.log(`Graphite workbench preview: ${origin}`);
