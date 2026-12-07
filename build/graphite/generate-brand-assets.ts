/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '../..');
const previewPngArg = process.argv[2];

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

// Centered inside a 120x120 viewBox inside a rounded obsidian-violet squircle badge
const curlyPath = buildCurlyPath(60, 60, 35.5, 16, 7.6, 0);

const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
	<defs>
		<linearGradient id="meri-badge-bg" x1="0" y1="0" x2="1" y2="1">
			<stop offset="0%" stop-color="#241942"/>
			<stop offset="55%" stop-color="#151026"/>
			<stop offset="100%" stop-color="#0D0A18"/>
		</linearGradient>
		<linearGradient id="meri-badge-ring" x1="0" y1="0" x2="1" y2="1">
			<stop offset="0%" stop-color="#C4A8FF" stop-opacity="0.72"/>
			<stop offset="100%" stop-color="#6F47BD" stop-opacity="0.35"/>
		</linearGradient>
		<linearGradient id="meri-body" x1="0.88" y1="0.1" x2="0.12" y2="0.92">
			<stop offset="0%" stop-color="#C3A3FF"/>
			<stop offset="48%" stop-color="#8B5FD6"/>
			<stop offset="100%" stop-color="#4F2E94"/>
		</linearGradient>
		<linearGradient id="meri-lens" x1="0" y1="0" x2="1" y2="1">
			<stop offset="0%" stop-color="#ffffff" stop-opacity="0.28"/>
			<stop offset="55%" stop-color="#ffffff" stop-opacity="0.04"/>
			<stop offset="100%" stop-color="#ffffff" stop-opacity="0.16"/>
		</linearGradient>
	</defs>
	<rect x="4" y="4" width="112" height="112" rx="28" fill="url(#meri-badge-bg)" stroke="url(#meri-badge-ring)" stroke-width="2.5"/>
	<path d="${curlyPath}" fill="url(#meri-body)"/>
	<g transform="translate(60, 58.5) scale(0.88)">
		<rect x="-17.35" y="-6.8" width="7.2" height="13.6" rx="3.6" fill="#171B24"/>
		<rect x="10.15" y="-6.8" width="7.2" height="13.6" rx="3.6" fill="#171B24"/>
		<ellipse cx="-12.6" cy="-3" rx="1.2" ry="2.1" fill="#ffffff" opacity="0.52" transform="rotate(-14 -12.6 -3)"/>
		<ellipse cx="14.9" cy="-3" rx="1.2" ry="2.1" fill="#ffffff" opacity="0.52" transform="rotate(-14 14.9 -3)"/>
		<path d="M -6.5 12.5 Q 0 18.2 6.5 12.5" fill="none" stroke="#171B24" stroke-width="3.3" stroke-linecap="round"/>
		<circle cx="-13.75" cy="-1.2" r="11" fill="url(#meri-lens)" stroke="#222835" stroke-width="2.55"/>
		<circle cx="13.75" cy="-1.2" r="11" fill="url(#meri-lens)" stroke="#222835" stroke-width="2.55"/>
		<path d="M -2.75 -1.8 Q 0 -4.8 2.75 -1.8" fill="none" stroke="#222835" stroke-width="2.5" stroke-linecap="round"/>
	</g>
</svg>
`;

const svgPath = path.join(root, 'src', 'vs', 'workbench', 'browser', 'media', 'code-icon.svg');
fs.writeFileSync(svgPath, svgContent, 'utf8');
console.log(`Wrote ${svgPath}`);

const tempDir = path.join(root, '.build', 'icon-gen');
fs.rmSync(tempDir, { recursive: true, force: true });
fs.mkdirSync(tempDir, { recursive: true });

const csSource = `
using System;
using System.Collections.Generic;
using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

class IconGen {
	[STAThread]
	static void Main(string[] args) {
		string icoPath = args[0];
		string previewPngPath = args.Length > 1 ? args[1] : null;
		string curlyData = ${JSON.stringify(curlyPath)};
		int[] sizes = new[] { 16, 24, 32, 48, 64, 128, 256 };
		var pngFrames = new List<byte[]>();

		foreach (int size in sizes) {
			var visual = new DrawingVisual();
			double s = size / 120.0;
			using (var dc = visual.RenderOpen()) {
				dc.PushTransform(new ScaleTransform(s, s));

				var bgBrush = new LinearGradientBrush(
					(Color)ColorConverter.ConvertFromString("#241942"),
					(Color)ColorConverter.ConvertFromString("#0D0A18"),
					new Point(0, 0), new Point(1, 1));
				var ringBrush = new LinearGradientBrush(
					Color.FromArgb(190, 196, 168, 255),
					Color.FromArgb(95, 111, 71, 189),
					new Point(0, 0), new Point(1, 1));
				dc.DrawRoundedRectangle(bgBrush, new Pen(ringBrush, 2.5), new Rect(4, 4, 112, 112), 28, 28);

				var bodyBrush = new LinearGradientBrush();
				bodyBrush.StartPoint = new Point(0.88, 0.1);
				bodyBrush.EndPoint = new Point(0.12, 0.92);
				bodyBrush.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#C3A3FF"), 0.0));
				bodyBrush.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#8B5FD6"), 0.48));
				bodyBrush.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#4F2E94"), 1.0));
				dc.DrawGeometry(bodyBrush, null, Geometry.Parse(curlyData));

				dc.PushTransform(new TranslateTransform(60, 58.5));
				dc.PushTransform(new ScaleTransform(0.88, 0.88));

				var ink = new SolidColorBrush((Color)ColorConverter.ConvertFromString("#171B24"));
				var frameBrush = new SolidColorBrush((Color)ColorConverter.ConvertFromString("#222835"));
				var lensBrush = new LinearGradientBrush(
					Color.FromArgb(72, 255, 255, 255),
					Color.FromArgb(40, 255, 255, 255),
					new Point(0, 0), new Point(1, 1));

				dc.DrawRoundedRectangle(ink, null, new Rect(-17.35, -6.8, 7.2, 13.6), 3.6, 3.6);
				dc.DrawRoundedRectangle(ink, null, new Rect(10.15, -6.8, 7.2, 13.6), 3.6, 3.6);

				var whiteHl = new SolidColorBrush(Color.FromArgb(135, 255, 255, 255));
				dc.DrawEllipse(whiteHl, null, new Point(-12.6, -3), 1.3, 2.1);
				dc.DrawEllipse(whiteHl, null, new Point(14.9, -3), 1.3, 2.1);

				var smilePen = new Pen(ink, 3.3) { StartLineCap = PenLineCap.Round, EndLineCap = PenLineCap.Round };
				dc.DrawGeometry(null, smilePen, Geometry.Parse("M -6.5 12.5 Q 0 18.2 6.5 12.5"));

				var glassesPen = new Pen(frameBrush, 2.55);
				dc.DrawEllipse(lensBrush, glassesPen, new Point(-13.75, -1.2), 11, 11);
				dc.DrawEllipse(lensBrush, glassesPen, new Point(13.75, -1.2), 11, 11);

				var bridgePen = new Pen(frameBrush, 2.5) { StartLineCap = PenLineCap.Round, EndLineCap = PenLineCap.Round };
				dc.DrawGeometry(null, bridgePen, Geometry.Parse("M -2.75 -1.8 Q 0 -4.8 2.75 -1.8"));

				dc.Pop();
				dc.Pop();
				dc.Pop();
			}

			var rtb = new RenderTargetBitmap(size, size, 96, 96, PixelFormats.Pbgra32);
			rtb.Render(visual);
			var encoder = new PngBitmapEncoder();
			encoder.Frames.Add(BitmapFrame.Create(rtb));
			using (var ms = new MemoryStream()) {
				encoder.Save(ms);
				byte[] bytes = ms.ToArray();
				pngFrames.Add(bytes);
				if (size == 256 && !string.IsNullOrEmpty(previewPngPath)) {
					Directory.CreateDirectory(Path.GetDirectoryName(previewPngPath));
					File.WriteAllBytes(previewPngPath, bytes);
				}
			}
		}

		using (var fs = File.Create(icoPath))
		using (var bw = new BinaryWriter(fs)) {
			bw.Write((ushort)0);
			bw.Write((ushort)1);
			bw.Write((ushort)sizes.Length);
			int offset = 6 + 16 * sizes.Length;
			for (int i = 0; i < sizes.Length; i++) {
				int sz = sizes[i];
				bw.Write((byte)(sz >= 256 ? 0 : sz));
				bw.Write((byte)(sz >= 256 ? 0 : sz));
				bw.Write((byte)0);
				bw.Write((byte)0);
				bw.Write((ushort)1);
				bw.Write((ushort)32);
				bw.Write((uint)pngFrames[i].Length);
				bw.Write((uint)offset);
				offset += pngFrames[i].Length;
			}
			foreach (var frame in pngFrames) {
				bw.Write(frame);
			}
		}
	}
}
`;

const csFile = path.join(tempDir, 'IconGen.cs');
const exeFile = path.join(tempDir, 'IconGen.exe');
fs.writeFileSync(csFile, csSource, 'utf8');

const fxDir = String.raw`C:\Windows\Microsoft.NET\Framework64\v4.0.30319`;
const csc = path.join(fxDir, 'csc.exe');
const wpfDir = path.join(fxDir, 'WPF');

execFileSync(csc, [
	'/nologo',
	'/target:exe',
	'/platform:x64',
	`/out:${exeFile}`,
	`/reference:${path.join(fxDir, 'System.Xaml.dll')}`,
	`/reference:${path.join(wpfDir, 'PresentationCore.dll')}`,
	`/reference:${path.join(wpfDir, 'PresentationFramework.dll')}`,
	`/reference:${path.join(wpfDir, 'WindowsBase.dll')}`,
	csFile,
], { stdio: 'inherit' });

const icoPath = path.join(root, 'resources', 'win32', 'code.ico');
const icoArgs = [icoPath];
if (previewPngArg) {
	icoArgs.push(path.resolve(previewPngArg));
}
execFileSync(exeFile, icoArgs, { stdio: 'inherit' });
fs.rmSync(tempDir, { recursive: true, force: true });
console.log(`Wrote ${icoPath} (${fs.statSync(icoPath).size} bytes)`);
