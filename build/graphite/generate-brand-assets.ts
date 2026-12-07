/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

interface CloudCircle {
	readonly cx: number;
	readonly cy: number;
	readonly r: number;
}

const root = path.resolve(import.meta.dirname, '../..');
const previewPngArg = process.argv[2];

function getCloudCircles(cx: number, cy: number, coreR: number, lobes: number, puffR: number, twist: number): CloudCircle[] {
	const circles: CloudCircle[] = [{ cx, cy, r: coreR }];
	const ringR = coreR * 0.86;
	for (let i = 0; i < lobes; i++) {
		const a = (i / lobes) * Math.PI * 2 + twist;
		circles.push({
			cx: +(cx + Math.cos(a) * ringR).toFixed(2),
			cy: +(cy + Math.sin(a) * ringR).toFixed(2),
			r: puffR,
		});
	}
	return circles;
}

const shadowCircles = getCloudCircles(39.6, 87.2, 61.1, 14, 16.2, -0.10);
const rimCircles = getCloudCircles(39.3, 88.4, 61.1, 14, 16.2, -0.10);
const bodyCircles = getCloudCircles(39.0, 90.0, 60.5, 14, 16.0, -0.10);

const toSvgCircles = (circles: readonly CloudCircle[]): string =>
	circles.map(c => `<circle cx="${c.cx}" cy="${c.cy}" r="${c.r}"/>`).join('');

// Grok-style close-up peek inside dark squircle, featuring Meri's puffy curls, round glasses, and smile
const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
	<defs>
		<clipPath id="meri-squircle-clip">
			<rect x="4" y="4" width="112" height="112" rx="27" ry="27"/>
		</clipPath>
		<linearGradient id="meri-slate-bg" x1="20" y1="4" x2="100" y2="116" gradientUnits="userSpaceOnUse">
			<stop offset="0%" stop-color="#2B2B31"/>
			<stop offset="100%" stop-color="#131317"/>
		</linearGradient>
		<linearGradient id="meri-rim-glow" x1="18" y1="22" x2="105" y2="110" gradientUnits="userSpaceOnUse">
			<stop offset="0%" stop-color="#F6EFFF"/>
			<stop offset="100%" stop-color="#B48DFC"/>
		</linearGradient>
		<linearGradient id="meri-clay-dome" x1="16" y1="26" x2="96" y2="114" gradientUnits="userSpaceOnUse">
			<stop offset="0%" stop-color="#DFCAFF"/>
			<stop offset="36%" stop-color="#A070F2"/>
			<stop offset="72%" stop-color="#7140C8"/>
			<stop offset="100%" stop-color="#451E87"/>
		</linearGradient>
		<linearGradient id="meri-lens-tint" x1="0" y1="0" x2="1" y2="1">
			<stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.25"/>
			<stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.08"/>
		</linearGradient>
		<linearGradient id="meri-squircle-border" x1="0" y1="0" x2="1" y2="1">
			<stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.55"/>
			<stop offset="100%" stop-color="#A78BFA" stop-opacity="0.28"/>
		</linearGradient>
	</defs>
	<rect x="4" y="4" width="112" height="112" rx="27" ry="27" fill="url(#meri-slate-bg)"/>
	<g clip-path="url(#meri-squircle-clip)">
		<g fill="#000000" opacity="0.45">${toSvgCircles(shadowCircles)}</g>
		<g fill="url(#meri-rim-glow)">${toSvgCircles(rimCircles)}</g>
		<g fill="url(#meri-clay-dome)">${toSvgCircles(bodyCircles)}</g>
		<g transform="translate(59, 66.5) rotate(-15)">
			<circle cx="-15.5" cy="-1.5" r="12.6" fill="url(#meri-lens-tint)"/>
			<circle cx="15.5" cy="-1.5" r="12.6" fill="url(#meri-lens-tint)"/>
			<rect x="-19.8" y="-8.8" width="8.6" height="15.8" rx="4.3" fill="#151822"/>
			<rect x="11.2" y="-8.8" width="8.6" height="15.8" rx="4.3" fill="#151822"/>
			<ellipse cx="-14.0" cy="-4.4" rx="1.35" ry="2.3" fill="#FFFFFF" opacity="0.55"/>
			<ellipse cx="17.0" cy="-4.4" rx="1.35" ry="2.3" fill="#FFFFFF" opacity="0.55"/>
			<path d="M -7.5 14.2 Q 0 20.6 7.5 14.2" fill="none" stroke="#151822" stroke-width="3.6" stroke-linecap="round"/>
			<circle cx="-15.5" cy="-1.5" r="12.6" fill="none" stroke="#1D212E" stroke-width="3.1"/>
			<circle cx="15.5" cy="-1.5" r="12.6" fill="none" stroke="#1D212E" stroke-width="3.1"/>
			<circle cx="-15.5" cy="-1.5" r="10.9" fill="none" stroke="#FFFFFF" stroke-width="0.75" opacity="0.3"/>
			<circle cx="15.5" cy="-1.5" r="10.9" fill="none" stroke="#FFFFFF" stroke-width="0.75" opacity="0.3"/>
			<path d="M -2.9 -2.2 Q 0 -5.6 2.9 -2.2" fill="none" stroke="#1D212E" stroke-width="3.0" stroke-linecap="round"/>
		</g>
	</g>
	<rect x="4" y="4" width="112" height="112" rx="27" ry="27" fill="none" stroke="url(#meri-squircle-border)" stroke-width="1.4"/>
</svg>
`;

const svgPath = path.join(root, 'src', 'vs', 'workbench', 'browser', 'media', 'code-icon.svg');
fs.writeFileSync(svgPath, svgContent, 'utf8');
console.log(`Wrote ${svgPath}`);

function toCombinedGeoCSharp(varName: string, circles: readonly CloudCircle[]): string {
	const lines = [`var ${varName} = new GeometryGroup { FillRule = FillRule.Nonzero };`];
	for (const c of circles) {
		lines.push(`${varName}.Children.Add(new EllipseGeometry(new Point(${c.cx}, ${c.cy}), ${c.r}, ${c.r}));`);
	}
	return lines.join('\n\t\t\t\t');
}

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
		int[] sizes = new[] { 16, 24, 32, 48, 64, 128, 256 };
		var pngFrames = new List<byte[]>();

		foreach (int size in sizes) {
			var visual = new DrawingVisual();
			double s = size / 120.0;
			using (var dc = visual.RenderOpen()) {
				dc.PushTransform(new ScaleTransform(s, s));

				var squircleGeo = new RectangleGeometry(new Rect(4, 4, 112, 112), 27, 27);

				var bg = new LinearGradientBrush(
					(Color)ColorConverter.ConvertFromString("#2B2B31"),
					(Color)ColorConverter.ConvertFromString("#131317"),
					new Point(0.15, 0), new Point(0.85, 1));
				dc.DrawGeometry(bg, null, squircleGeo);

				dc.PushClip(squircleGeo);

				${toCombinedGeoCSharp('shadowGeo', shadowCircles)}
				dc.DrawGeometry(new SolidColorBrush(Color.FromArgb(115, 0, 0, 0)), null, shadowGeo);

				${toCombinedGeoCSharp('rimGeo', rimCircles)}
				var rimBrush = new LinearGradientBrush(
					(Color)ColorConverter.ConvertFromString("#F6EFFF"),
					(Color)ColorConverter.ConvertFromString("#B48DFC"),
					new Point(0.15, 0.05), new Point(0.92, 0.88));
				dc.DrawGeometry(rimBrush, null, rimGeo);

				${toCombinedGeoCSharp('bodyGeo', bodyCircles)}
				var clayGrad = new LinearGradientBrush();
				clayGrad.StartPoint = new Point(0.25, 0.08);
				clayGrad.EndPoint = new Point(0.85, 0.94);
				clayGrad.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#DFCAFF"), 0.0));
				clayGrad.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#A070F2"), 0.36));
				clayGrad.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#7140C8"), 0.72));
				clayGrad.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#451E87"), 1.0));
				dc.DrawGeometry(clayGrad, null, bodyGeo);

				var cheekShade = new RadialGradientBrush {
					Center = new Point(0.85, 0.85),
					GradientOrigin = new Point(0.85, 0.85),
					RadiusX = 0.65, RadiusY = 0.65,
					GradientStops = new GradientStopCollection {
						new GradientStop(Color.FromArgb(65, 20, 6, 46), 0.0),
						new GradientStop(Color.FromArgb(0, 20, 6, 46), 1.0)
					}
				};
				dc.DrawGeometry(cheekShade, null, bodyGeo);

				dc.PushTransform(new TranslateTransform(59, 66.5));
				dc.PushTransform(new RotateTransform(-15));

				var ink = new SolidColorBrush((Color)ColorConverter.ConvertFromString("#151822"));
				var frameBrush = new SolidColorBrush((Color)ColorConverter.ConvertFromString("#1D212E"));
				var lensGrad = new LinearGradientBrush(
					Color.FromArgb(65, 255, 255, 255),
					Color.FromArgb(20, 255, 255, 255),
					new Point(0, 0), new Point(1, 1));

				dc.DrawEllipse(lensGrad, null, new Point(-15.5, -1.5), 12.6, 12.6);
				dc.DrawEllipse(lensGrad, null, new Point(15.5, -1.5), 12.6, 12.6);

				dc.DrawRoundedRectangle(ink, null, new Rect(-19.8, -8.8, 8.6, 15.8), 4.3, 4.3);
				dc.DrawRoundedRectangle(ink, null, new Rect(11.2, -8.8, 8.6, 15.8), 4.3, 4.3);

				var shine = new SolidColorBrush(Color.FromArgb(140, 255, 255, 255));
				dc.DrawEllipse(shine, null, new Point(-14.0, -4.4), 1.35, 2.3);
				dc.DrawEllipse(shine, null, new Point(17.0, -4.4), 1.35, 2.3);

				var smilePen = new Pen(ink, 3.6) { StartLineCap = PenLineCap.Round, EndLineCap = PenLineCap.Round };
				dc.DrawGeometry(null, smilePen, Geometry.Parse("M -7.5 14.2 Q 0 20.6 7.5 14.2"));

				var glassPen = new Pen(frameBrush, 3.1);
				dc.DrawEllipse(null, glassPen, new Point(-15.5, -1.5), 12.6, 12.6);
				dc.DrawEllipse(null, glassPen, new Point(15.5, -1.5), 12.6, 12.6);

				var innerGlassPen = new Pen(new SolidColorBrush(Color.FromArgb(75, 255, 255, 255)), 0.75);
				dc.DrawEllipse(null, innerGlassPen, new Point(-15.5, -1.5), 10.9, 10.9);
				dc.DrawEllipse(null, innerGlassPen, new Point(15.5, -1.5), 10.9, 10.9);

				var bridgePen = new Pen(frameBrush, 3.0) { StartLineCap = PenLineCap.Round, EndLineCap = PenLineCap.Round };
				dc.DrawGeometry(null, bridgePen, Geometry.Parse("M -2.9 -2.2 Q 0 -5.6 2.9 -2.2"));

				dc.Pop();
				dc.Pop();
				dc.Pop(); // pop squircle clip

				var borderPen = new Pen(new LinearGradientBrush(
					Color.FromArgb(145, 255, 255, 255),
					Color.FromArgb(70, 167, 139, 250),
					new Point(0, 0), new Point(1, 1)), 1.4);
				dc.DrawGeometry(null, borderPen, squircleGeo);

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
