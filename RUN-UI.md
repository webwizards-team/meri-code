# راهنمای اجرای UI پروژه

## پیش‌نمایش سریع در مرورگر

این روش برای دیدن UI و کار روی ظاهر آن است و به ساخت افزونه‌های native ویندوز نیاز ندارد.

1. در PowerShell وارد پوشهٔ پروژه شو:

   ```powershell
   cd 'C:\Users\PC SHOP\Documents\Default Project'
   ```

2. از Node.js نسخهٔ `24.22.1` یا بالاتر در سری 24 استفاده کن؛ نسخهٔ دقیق پروژه در `.nvmrc` آمده است. اگر از Node موقت این محیط استفاده می‌کنی:

   ```powershell
   $nodeDir = "$env:LOCALAPPDATA\Temp\opencode\node-v24.22.1-win-x64\node-v24.22.1-win-x64"
   $env:PATH = "$nodeDir;$env:PATH"
   node --version
   ```

   اگر آن مسیر وجود ندارد، Node سازگار را با نسخه‌مدیر Node نصب و فعال کن. پیش از ادامه، مطمئن شو `node --version` نسخهٔ موردنیاز `.nvmrc` را نشان می‌دهد.

3. سرور پیش‌نمایش را اجرا کن:

   ```powershell
   corepack pnpm --dir build/rspack exec rspack serve --config rspack.serve-out.config.mts
   ```

4. آدرسی را که ترمینال زیر `Local` چاپ می‌کند باز کن؛ معمولاً `http://localhost:5123/` است. اگر آن پورت اشغال باشد، سرور پورت آزاد دیگری انتخاب می‌کند.

5. برای متوقف‌کردن پیش‌نمایش، در همان ترمینال `Ctrl+C` بزن.

این سرور UI وب را از سورس پروژه می‌سازد و تغییرات رابط را هنگام توسعه به‌روز می‌کند. دستور بالا عمداً مستقیم از Corepack استفاده می‌کند تا به وجود دستور جداگانهٔ `pnpm` در `PATH` وابسته نباشد.

## اجرای نسخهٔ کامل Electron

برای اجرای برنامهٔ دسکتاپ، علاوه بر Node سازگار، باید Visual Studio C++ Build Tools و Windows SDK نصب باشند؛ وابستگی‌های بومی VS Code بدون آن‌ها ساخته نمی‌شوند.

پس از نصب ابزارهای C++، در PowerShell از ریشهٔ پروژه اجرا کن:

```powershell
corepack enable pnpm
pnpm --version
pnpm install --frozen-lockfile
pnpm run compile
```

`pnpm --version` باید نسخهٔ قفل‌شدهٔ پروژه، یعنی `12.16.0`، را نشان دهد. بعد از نصب وابستگی‌ها و کامپایل، برنامه را از ریشهٔ پروژه اجرا کن:

```powershell
.\scripts\code.bat
```

اجرای عادی از `code.bat` بررسی‌های پیش‌راه‌اندازی را انجام می‌دهد. برای اجرای سریع‌تر دفعات بعد فقط وقتی خروجی‌های کامپایل‌شده و Electron از قبل آماده و به‌روز هستند، می‌توانی آن بررسی را رد کنی:

```powershell
$env:VSCODE_SKIP_PRELAUNCH = '1'
.\scripts\code.bat
```

اگر سورس یا وابستگی‌ها تغییر کرده‌اند، از اجرای سریع بالا استفاده نکن؛ ابتدا وابستگی‌ها یا خروجی‌های build را به‌روز کن و سپس برنامه را اجرا کن.
