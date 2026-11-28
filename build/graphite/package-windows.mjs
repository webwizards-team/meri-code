/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Development-only portable package. Uses the current compiled application and an isolated data folder.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { getProductionDependencies } from '../lib/dependencies.ts';

const root = path.resolve(import.meta.dirname, '../..');
const destination = path.resolve(process.argv[2] || path.join(root, 'artifacts', 'Graphite-win32-x64'));
const bundle = path.join(root, '.build', 'graphite-packaged-out');
const runtime = path.join(root, '.build', 'electron');
const app = path.join(destination, 'resources', 'app');
const nativeSource = process.argv[3] ? path.resolve(process.argv[3]) : undefined;
if (process.platform !== 'win32' || process.arch !== 'x64') { throw new Error('This package script targets Windows x64.'); }
if (fs.existsSync(destination)) { throw new Error(`Output already exists: ${destination}. Choose a new output directory.`); }
for (const file of ['main.js', 'vs/workbench/workbench.desktop.main.js', 'vs/workbench/workbench.desktop.main.css', 'vs/code/electron-browser/workbench/workbench.html']) {
	if (!fs.existsSync(path.join(bundle, file))) { throw new Error(`Missing bundle: ${file}. Build the desktop bundle first.`); }
}
const packageJSON = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const electronVersion = fs.readFileSync(path.join(runtime, 'version'), 'utf8').trim().replace(/^v/, '');
if (electronVersion !== packageJSON.nativeBuild.target) { throw new Error(`Electron ${electronVersion} does not match ${packageJSON.nativeBuild.target}.`); }
fs.mkdirSync(destination, { recursive: true });
await fs.promises.cp(runtime, destination, { recursive: true, filter: source => path.basename(source) !== 'default_app.asar' });
await fs.promises.rename(path.join(destination, 'Code - OSS.exe'), path.join(destination, 'Graphite.exe'));
fs.mkdirSync(app, { recursive: true });
await fs.promises.cp(bundle, path.join(app, 'out'), { recursive: true, filter: source => !source.endsWith('.map') && !source.endsWith('nls.metadata.json') });
const product = {
	...JSON.parse(fs.readFileSync(path.join(root, 'product.json'), 'utf8')),
	nameShort: 'Graphite', nameLong: 'Graphite Test', applicationName: 'graphite',
	dataFolderName: '.graphite-test', sharedDataFolderName: '.graphite-test-shared',
	win32MutexName: 'graphite-test', win32AppUserModelId: 'Graphite.Test', urlProtocol: 'graphite-test',
	version: packageJSON.version, date: new Date().toISOString(),
	commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
};
await fs.promises.writeFile(path.join(app, 'product.json'), JSON.stringify(product, null, '\t'));
await fs.promises.writeFile(path.join(app, 'package.json'), JSON.stringify({ ...packageJSON, name: 'Graphite', scripts: undefined, devDependencies: undefined }, null, '\t'));
for (const file of ['LICENSE.txt', 'ThirdPartyNotices.txt']) { await fs.promises.copyFile(path.join(root, file), path.join(app, file)); }
await fs.promises.cp(path.join(root, 'resources'), path.join(app, 'resources'), { recursive: true });
await fs.promises.cp(path.join(root, 'src', 'vs', 'workbench', 'contrib', 'modernUI', 'browser', 'media', 'fonts'), path.join(app, 'resources', 'graphite-fonts'), { recursive: true });

const excludedExtensions = new Set(['vscode-api-tests', 'vscode-colorize-tests', 'vscode-colorize-perf-tests', 'vscode-test-resolver']);
const extensions = fs.readdirSync(path.join(root, 'extensions'), { withFileTypes: true }).filter(entry => entry.isDirectory() && !excludedExtensions.has(entry.name) && fs.existsSync(path.join(root, 'extensions', entry.name, 'package.json'))).map(entry => path.join(root, 'extensions', entry.name));
const dependencies = new Map();
for (const directory of [root, path.join(root, 'extensions'), ...extensions]) {
	const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
	if (!Object.keys(manifest.dependencies || {}).length && !Object.keys(manifest.optionalDependencies || {}).length) { continue; }
	for (const dependency of getProductionDependencies(directory)) { dependencies.set(dependency.folder, dependency); }
}

console.log(`Packaging ${extensions.length} built-in extensions and ${dependencies.size} production dependencies.`);
const ignoredDirectories = new Set(['node_modules', '.git', '.github', '.vscode', 'test', 'tests', 'src', 'test-workspace', 'dist-sourcemaps', 'test-workspace2', 'test-workspace3', 'test-workspace4']);
for (const extension of extensions) {
	const manifest = JSON.parse(fs.readFileSync(path.join(extension, 'package.json'), 'utf8'));
	if (manifest.main && !fs.existsSync(path.join(extension, manifest.main)) && !fs.existsSync(path.join(extension, manifest.main + '.js'))) { throw new Error(`Built-in extension is not compiled: ${extension}`); }
	await fs.promises.cp(extension, path.join(app, 'extensions', path.basename(extension)), {
		recursive: true, dereference: true,
		filter: source => source === extension || !path.relative(extension, source).split(path.sep).some(segment => ignoredDirectories.has(segment)) && !/\.(map|tsbuildinfo)$/.test(source),
	});
}

let copied = 0;
for (const dependency of dependencies.values()) {
	const target = path.join(app, path.relative(root, dependency.folder));
	const packageName = JSON.parse(fs.readFileSync(path.join(dependency.source, 'package.json'), 'utf8')).name;
	if (packageName === 'cpu-features') { continue; }
	await fs.promises.cp(dependency.source, target, {
		recursive: true, dereference: true,
		filter: source => {
			const relative = path.relative(dependency.source, source).replaceAll('\\', '/');
			if (!relative) { return true; }
			if (relative.split('/').some(segment => ['node_modules', '.git', '.github', 'test', 'tests', 'examples', 'example'].includes(segment))) { return false; }
			if (/\.(map|tsbuildinfo|cc|cpp|h|gyp|pdb|obj)$/.test(relative)) { return false; }
			if (/\.(ts|mts|cts)$/.test(relative) && !/\.d\.(ts|mts|cts)$/.test(relative)) { return false; }
			if (/(?:^|\/)(?:darwin|linux)(?:[-/]|$)|prebuilds\/win32-(?:arm64|ia32)/.test(relative)) { return false; }
			return true;
		},
	});
	copied++;
	if (copied % 100 === 0) { console.log(`Copied ${copied}/${dependencies.size} dependencies.`); }
}

const nativeCopies = [];
if (nativeSource) {
	const sourceModules = path.join(nativeSource, 'resources', 'app', 'node_modules');
	const asarFile = path.join(nativeSource, 'resources', 'app', 'node_modules.asar');
	const require = createRequire(import.meta.url);
	const asar = require('asar');
	for (const relative of fs.readdirSync(sourceModules, { recursive: true }).filter(name => name.endsWith('.node') || name.endsWith('.dll'))) {
		const parts = relative.split(path.sep);
		const packageName = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
		const sourceManifestPath = packageName + '/package.json';
		const sourceManifest = fs.existsSync(path.join(sourceModules, sourceManifestPath))
			? JSON.parse(fs.readFileSync(path.join(sourceModules, sourceManifestPath), 'utf8'))
			: JSON.parse(asar.extractFile(asarFile, sourceManifestPath).toString('utf8'));
		const targetManifestFile = path.join(app, 'node_modules', sourceManifestPath);
		if (!fs.existsSync(targetManifestFile)) { continue; }
		const targetManifest = JSON.parse(fs.readFileSync(targetManifestFile, 'utf8'));
		if (sourceManifest.version !== targetManifest.version) { console.log(`Native version mismatch: ${packageName} ${sourceManifest.version} != ${targetManifest.version}`); continue; }
		const target = path.join(app, 'node_modules', relative);
		await fs.promises.mkdir(path.dirname(target), { recursive: true });
		await fs.promises.copyFile(path.join(sourceModules, relative), target);
		nativeCopies.push({ package: packageName, version: sourceManifest.version, file: relative.replaceAll('\\', '/') });
	}
}

const data = path.join(destination, 'data');
await fs.promises.mkdir(path.join(data, 'user-data', 'User'), { recursive: true });
await fs.promises.mkdir(path.join(data, 'extensions'), { recursive: true });
await fs.promises.writeFile(path.join(data, 'user-data', 'User', 'settings.json'), JSON.stringify({ 'telemetry.telemetryLevel': 'off' }, null, '\t'));
await fs.promises.writeFile(path.join(destination, 'BUILD-INFO.json'), JSON.stringify({ version: packageJSON.version, electron: electronVersion, built: product.date, commit: product.commit, nativeSource: nativeSource ? 'VS Code 1.149.0-insider d7885d3da4a36d9ce6e51a1ee2d4710883450396 (matching package versions only)' : 'local', nativeCopies }, null, '\t'));
console.log(JSON.stringify({ executable: path.join(destination, 'Graphite.exe'), dependencies: copied, nativeCopies: nativeCopies.length }));
