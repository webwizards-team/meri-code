/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '../..');
const previewPngArg = process.argv[2];

// Grok-style asymmetric close-up 3D sculpted Meri dome inside an obsidian squircle (120x120 viewBox)
const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
	<defs>
		<clipPath id="meri-squircle-clip">
			<rect x="4" y="4" width="112" height="112" rx="27" ry="27"/>
		</clipPath>
		<linearGradient id="meri-slate-bg" x1="0.15" y1="0" x2="0.85" y2="1">
			<stop offset="0%" stop-color="#2C2C31"/>
			<stop offset="100%" stop-color="#131317"/>
		</linearGradient>
		<linearGradient id="meri-rim-glow" x1="0.15" y1="0.05" x2="0.95" y2="0.85">
			<stop offset="0%" stop-color="#F6F0FF"/>
			<stop offset="100%" stop-color="#A882F5"/>
		</linearGradient>
		<linearGradient id="meri-clay-dome" x1="0.28" y1="0.08" x2="0.84" y2="0.94">
			<stop offset="0%" stop-color="#DEC8FF"/>
			<stop offset="35%" stop-color="#A070F2"/>
			<stop offset="72%" stop-color="#6D3DC6"/>
			<stop offset="100%" stop-color="#421D82"/>
		</linearGradient>
		<radialGradient id="meri-cheek-shade" cx="0.82" cy="0.82" r="0.6">
			<stop offset="0%" stop-color="#160830" stop-opacity="0.27"/>
			<stop offset="100%" stop-color="#160830" stop-opacity="0"/>
		</radialGradient>
		<linearGradient id="meri-eye-dark" x1="0" y1="0" x2="1" y2="1">
			<stop offset="0%" stop-color="#24242B"/>
			<stop offset="100%" stop-color="#0B0B0F"/>
		</linearGradient>
		<linearGradient id="meri-squircle-border" x1="0" y1="0" x2="1" y2="1">
			<stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.55"/>
			<stop offset="100%" stop-color="#A78BFA" stop-opacity="0.26"/>
		</linearGradient>
	</defs>
	<rect x="4" y="4" width="112" height="112" rx="27" ry="27" fill="url(#meri-slate-bg)"/>
	<g clip-path="url(#meri-squircle-clip)">
		<circle cx="34" cy="94.5" r="79.5" fill="#000000" opacity="0.45"/>
		<circle cx="33.5" cy="95.7" r="80.6" fill="url(#meri-rim-glow)"/>
		<circle cx="33" cy="97" r="79.5" fill="url(#meri-clay-dome)"/>
		<circle cx="33" cy="97" r="79.5" fill="url(#meri-cheek-shade)"/>
		<g transform="translate(55.5, 65.5) rotate(-32)">
			<rect x="-6.9" y="-14.4" width="13.8" height="28.8" rx="6.9" ry="6.9" fill="url(#meri-eye-dark)" stroke="#FFFFFF" stroke-opacity="0.15" stroke-width="0.75"/>
		</g>
		<g transform="translate(78.5, 53.0) rotate(-30)">
			<rect x="-5.0" y="-11.4" width="10.0" height="22.8" rx="5.0" ry="5.0" fill="url(#meri-eye-dark)" stroke="#FFFFFF" stroke-opacity="0.15" stroke-width="0.75"/>
		</g>
	</g>
	<rect x="4" y="4" width="112" height="112" rx="27" ry="27" fill="none" stroke="url(#meri-squircle-border)" stroke-width="1.4"/>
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
		int[] sizes = new[] { 16, 24, 32, 48, 64, 128, 256 };
		var pngFrames = new List<byte[]>();

		foreach (int size in sizes) {
			var visual = new DrawingVisual();
			double s = size / 120.0;
			using (var dc = visual.RenderOpen()) {
				dc.PushTransform(new ScaleTransform(s, s));

				var squircleGeo = new RectangleGeometry(new Rect(4, 4, 112, 112), 27, 27);

				var bg = new LinearGradientBrush(
					(Color)ColorConverter.ConvertFromString("#2C2C31"),
					(Color)ColorConverter.ConvertFromString("#131317"),
					new Point(0.15, 0), new Point(0.85, 1));
				dc.DrawGeometry(bg, null, squircleGeo);

				dc.PushClip(squircleGeo);

				var shadowGeo = new EllipseGeometry(new Point(34.0, 94.5), 79.5, 79.5);
				dc.DrawGeometry(new SolidColorBrush(Color.FromArgb(115, 0, 0, 0)), null, shadowGeo);

				var rimGeo = new EllipseGeometry(new Point(33.5, 95.7), 80.6, 80.6);
				var rimBrush = new LinearGradientBrush(
					(Color)ColorConverter.ConvertFromString("#F6F0FF"),
					(Color)ColorConverter.ConvertFromString("#A882F5"),
					new Point(0.15, 0.05), new Point(0.95, 0.85));
				dc.DrawGeometry(rimBrush, null, rimGeo);

				var bodyGeo = new EllipseGeometry(new Point(33.0, 97.0), 79.5, 79.5);
				var clayGrad = new LinearGradientBrush();
				clayGrad.StartPoint = new Point(0.28, 0.08);
				clayGrad.EndPoint = new Point(0.84, 0.94);
				clayGrad.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#DEC8FF"), 0.0));
				clayGrad.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#A070F2"), 0.35));
				clayGrad.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#6D3DC6"), 0.72));
				clayGrad.GradientStops.Add(new GradientStop((Color)ColorConverter.ConvertFromString("#421D82"), 1.0));
				dc.DrawGeometry(clayGrad, null, bodyGeo);

				var cheekShade = new RadialGradientBrush {
					Center = new Point(0.82, 0.82),
					GradientOrigin = new Point(0.82, 0.82),
					RadiusX = 0.6, RadiusY = 0.6,
					GradientStops = new GradientStopCollection {
						new GradientStop(Color.FromArgb(68, 22, 8, 48), 0.0),
						new GradientStop(Color.FromArgb(0, 22, 8, 48), 1.0)
					}
				};
				dc.DrawGeometry(cheekShade, null, bodyGeo);

				var eyeGrad = new LinearGradientBrush(
					(Color)ColorConverter.ConvertFromString("#24242B"),
					(Color)ColorConverter.ConvertFromString("#0B0B0F"),
					new Point(0, 0), new Point(1, 1));
				var eyeBevelPen = new Pen(new SolidColorBrush(Color.FromArgb(38, 255, 255, 255)), 0.75);

				dc.PushTransform(new TranslateTransform(55.5, 65.5));
				dc.PushTransform(new RotateTransform(-32));
				dc.DrawRoundedRectangle(eyeGrad, eyeBevelPen, new Rect(-6.9, -14.4, 13.8, 28.8), 6.9, 6.9);
				dc.Pop();
				dc.Pop();

				dc.PushTransform(new TranslateTransform(78.5, 53.0));
				dc.PushTransform(new RotateTransform(-30));
				dc.DrawRoundedRectangle(eyeGrad, eyeBevelPen, new Rect(-5.0, -11.4, 10.0, 22.8), 5.0, 5.0);
				dc.Pop();
				dc.Pop();

				dc.Pop(); // pop squircle clip

				var borderPen = new Pen(new LinearGradientBrush(
					Color.FromArgb(140, 255, 255, 255),
					Color.FromArgb(65, 167, 139, 250),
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
