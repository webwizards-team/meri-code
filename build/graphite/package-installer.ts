/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Compiles the custom Meri Code WPF installer stub and appends a solid gzip-compressed payload.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

interface PayloadEntry {
	readonly kind: 0 | 1;
	readonly relPath: string;
	readonly fullPath?: string;
	readonly size?: number;
}

const root = path.resolve(import.meta.dirname, '../..');
const rawArgs = process.argv.slice(2);
const positional = rawArgs.filter(arg => !arg.startsWith('--'));
const flags = new Set(rawArgs.filter(arg => arg.startsWith('--')));
const stubOnly = flags.has('--stub-only');
const sourceDir = !stubOnly && positional[0] ? path.resolve(positional[0]) : undefined;
const outExe = stubOnly
	? (positional[0] ? path.resolve(positional[0]) : path.join(root, 'artifacts', 'dist', 'MeriCodeSetup-stub.exe'))
	: (positional[1] ? path.resolve(positional[1]) : path.join(root, 'artifacts', 'dist', 'MeriCodeSetup-x64.exe'));

const packageJSON = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version?: string };
const version = String(packageJSON.version || '1.149.0');
const numericVersion = version.replace(/-.*$/, '') + '.0';

const buildTemp = path.join(root, '.build', 'installer-build');
fs.rmSync(buildTemp, { recursive: true, force: true });
fs.mkdirSync(buildTemp, { recursive: true });

const asmInfoPath = path.join(buildTemp, 'AssemblyInfo.cs');
fs.writeFileSync(asmInfoPath, `
using System.Reflection;
[assembly: AssemblyTitle("Meri Code Setup")]
[assembly: AssemblyProduct("Meri Code")]
[assembly: AssemblyCompany("Meri Code")]
[assembly: AssemblyDescription("Meri Code Windows x64 Installer")]
[assembly: AssemblyVersion("${numericVersion}")]
[assembly: AssemblyFileVersion("${numericVersion}")]
[assembly: AssemblyInformationalVersion("${version}")]
`, 'utf8');

const manifestPath = path.join(buildTemp, 'app.manifest');
fs.writeFileSync(manifestPath, `<?xml version="1.0" encoding="utf-8"?>
<assembly manifestVersion="1.0" xmlns="urn:schemas-microsoft-com:asm.v1">
	<application xmlns="urn:schemas-microsoft-com:asm.v3">
		<windowsSettings>
			<longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
			<dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
		</windowsSettings>
	</application>
</assembly>
`, 'utf8');

const fxDir = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319`;
const csc = path.join(fxDir, 'csc.exe');
const wpfDir = path.join(fxDir, 'WPF');
const iconPath = path.join(root, 'resources', 'win32', 'code.ico');
const stubExe = path.join(buildTemp, 'MeriCodeSetup-stub.exe');
const csPath = path.join(root, 'build', 'graphite', 'installer', 'MeriCodeSetup.cs');

execFileSync(csc, [
	'/nologo',
	'/optimize+',
	'/target:winexe',
	'/platform:x64',
	`/win32icon:${iconPath}`,
	`/win32manifest:${manifestPath}`,
	`/out:${stubExe}`,
	`/reference:${path.join(fxDir, 'Microsoft.CSharp.dll')}`,
	`/reference:${path.join(fxDir, 'System.Drawing.dll')}`,
	`/reference:${path.join(fxDir, 'System.IO.Compression.dll')}`,
	`/reference:${path.join(fxDir, 'System.Windows.Forms.dll')}`,
	`/reference:${path.join(fxDir, 'System.Xaml.dll')}`,
	`/reference:${path.join(wpfDir, 'PresentationCore.dll')}`,
	`/reference:${path.join(wpfDir, 'PresentationFramework.dll')}`,
	`/reference:${path.join(wpfDir, 'WindowsBase.dll')}`,
	csPath,
	asmInfoPath,
], { stdio: 'inherit' });

try {
	const require = createRequire(import.meta.url);
	const rcedit = require('rcedit') as (exe: string, opts: Record<string, unknown>, cb: (err?: Error) => void) => void;
	await new Promise<void>((resolve, reject) => rcedit(stubExe, {
		icon: iconPath,
		'file-version': version.replace(/-.*$/, ''),
		'product-version': version.replace(/-.*$/, ''),
		'version-string': {
			ProductName: 'Meri Code Setup',
			FileDescription: 'Meri Code Windows x64 Installer',
			InternalName: 'MeriCodeSetup',
			OriginalFilename: 'MeriCodeSetup-x64.exe',
			CompanyName: 'Meri Code',
		},
	}, err => err ? reject(err) : resolve()));
} catch (err) {
	console.warn('Warning updating installer metadata:', err instanceof Error ? err.message : err);
}

fs.mkdirSync(path.dirname(outExe), { recursive: true });
if (stubOnly) {
	fs.copyFileSync(stubExe, outExe);
	fs.rmSync(buildTemp, { recursive: true, force: true });
	console.log(`Built installer stub: ${outExe} (${fs.statSync(outExe).size} bytes)`);
	process.exit(0);
}

if (!sourceDir || !fs.existsSync(sourceDir)) {
	throw new Error(`Missing source staging directory for installer payload: ${sourceDir}`);
}

const entries: PayloadEntry[] = [];
let totalUncompressedBytes = 0n;
function walk(dir: string, relPrefix: string): void {
	const list = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	if (list.length === 0 && relPrefix) {
		entries.push({ kind: 1, relPath: relPrefix });
		return;
	}
	for (const entry of list) {
		const full = path.join(dir, entry.name);
		const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			walk(full, rel);
		} else if (entry.isFile()) {
			const size = fs.statSync(full).size;
			entries.push({ kind: 0, relPath: rel, fullPath: full, size });
			totalUncompressedBytes += BigInt(size);
		}
	}
}
walk(sourceDir, '');

const payloadPath = path.join(buildTemp, 'payload.mpak.gz');
await new Promise<void>((resolve, reject) => {
	const outStream = fs.createWriteStream(payloadPath);
	const gz = zlib.createGzip({ level: 6 });
	gz.on('error', reject);
	outStream.on('error', reject);
	outStream.on('finish', resolve);
	gz.pipe(outStream);

	const header = Buffer.alloc(20);
	header.write('MPAK', 0, 'ascii');
	header.writeInt32LE(1, 4);
	header.writeInt32LE(entries.length, 8);
	header.writeBigInt64LE(totalUncompressedBytes, 12);

	(async () => {
		const writeChunk = async (buf: Buffer): Promise<void> => {
			if (!gz.write(buf)) {
				await new Promise<void>(res => gz.once('drain', res));
			}
		};
		await writeChunk(header);

		for (const item of entries) {
			const pathBuf = Buffer.from(item.relPath, 'utf8');
			if (item.kind === 1) {
				const meta = Buffer.alloc(5 + pathBuf.length);
				meta.writeUInt8(1, 0);
				meta.writeInt32LE(pathBuf.length, 1);
				pathBuf.copy(meta, 5);
				await writeChunk(meta);
				continue;
			}
			const size = item.size ?? 0;
			const meta = Buffer.alloc(13 + pathBuf.length);
			meta.writeUInt8(0, 0);
			meta.writeInt32LE(pathBuf.length, 1);
			pathBuf.copy(meta, 5);
			meta.writeBigInt64LE(BigInt(size), 5 + pathBuf.length);
			await writeChunk(meta);

			await new Promise<void>((res, rej) => {
				const rs = fs.createReadStream(item.fullPath!, { highWaterMark: 262144 });
				rs.on('data', chunk => {
					if (!gz.write(chunk)) {
						rs.pause();
						gz.once('drain', () => rs.resume());
					}
				});
				rs.on('end', res);
				rs.on('error', rej);
			});
		}
		gz.end();
	})().catch(reject);
});

const stubSize = BigInt(fs.statSync(stubExe).size);
const payloadSize = BigInt(fs.statSync(payloadPath).size);
fs.copyFileSync(stubExe, outExe);

await new Promise<void>((resolve, reject) => {
	const appendStream = fs.createWriteStream(outExe, { flags: 'a' });
	const readPayload = fs.createReadStream(payloadPath, { highWaterMark: 1024 * 1024 });
	appendStream.on('error', reject);
	readPayload.on('error', reject);
	readPayload.on('end', () => {
		const trailer = Buffer.alloc(24);
		trailer.writeBigInt64LE(stubSize, 0);
		trailer.writeBigInt64LE(payloadSize, 8);
		trailer.write('MERIPKG1', 16, 'ascii');
		appendStream.end(trailer, resolve);
	});
	readPayload.pipe(appendStream, { end: false });
});

fs.rmSync(buildTemp, { recursive: true, force: true });
console.log(JSON.stringify({
	installer: outExe,
	entries: entries.length,
	uncompressedMB: Number(totalUncompressedBytes / (1024n * 1024n)),
	compressedMB: Number(payloadSize / (1024n * 1024n)),
	totalBytes: fs.statSync(outExe).size,
}));
