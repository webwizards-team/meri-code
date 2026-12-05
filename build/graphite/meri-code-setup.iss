; Standalone Windows Installer for Meri Code
; Built against packaged x64 directory using ISCC.exe (innosetup package)

[Setup]
AppId={{CC6B787D-37A0-49E8-AE24-8559A032BE0C}
AppName=Meri Code
AppVersion={#Version}
AppVerName=Meri Code {#Version}
AppPublisher=Meri Code
AppPublisherURL=https://github.com/webwizards-team/meri-code
AppSupportURL=https://github.com/webwizards-team/meri-code/issues
DefaultDirName={localappdata}\Programs\Meri Code
DefaultGroupName=Meri Code
AllowNoIcons=yes
LicenseFile={#RepoDir}\LICENSE.txt
OutputDir={#OutputDir}
OutputBaseFilename=MeriCodeSetup-x64
SetupIconFile={#RepoDir}\resources\win32\code.ico
UninstallDisplayIcon={app}\Meri Code.exe
Compression=lzma2/normal
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
WizardStyle=modern
CloseApplications=force
AppMutex=mericode

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Meri Code"; Filename: "{app}\Meri Code.exe"; IconFilename: "{#RepoDir}\resources\win32\code.ico"
Name: "{autodesktop}\Meri Code"; Filename: "{app}\Meri Code.exe"; IconFilename: "{#RepoDir}\resources\win32\code.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\Meri Code.exe"; Description: "{cm:LaunchProgram,Meri Code}"; Flags: nowait postinstall skipifsilent
