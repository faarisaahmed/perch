; Roost-Setup.exe: the installer people download from the website. One file for both kinds of PC: it puts the x64
; or the ARM64 build in place, whichever this PC needs. Built with Inno Setup 6.3 or later by
; scripts/make-installer.ps1 (which passes the version and the two staged folders from scripts/package.ps1).
;
; It does what install.ps1 does, as a normal Windows installer:
;   - installs just for you, in %LOCALAPPDATA%\Programs\Roost, and never asks for administrator rights;
;   - makes Roost start with Windows (the HKCU Run key), unless "Control admin apps" is on (Roost's own scheduled
;     task \Roost\Roost starts it then), and on a reinstall only if it was set to before;
;   - closes a running Roost first, adds Roost to the Start menu and to Settings > Apps, and starts it at the end.
; Updates afterwards are Roost's own: its Update runs the install.ps1 inside the install folder, as for any install.
; Uninstalling from Settings > Apps removes the app and asks before deleting your settings and pairings
; (%LOCALAPPDATA%\Roost), as uninstall.ps1 does.
;
; The uninstaller's own files live beside the install folder, not in it, because an update replaces that folder.
; Not signed yet: see docs/installers.md for what Windows shows the first time, and how signing would change it.

#ifndef AppVersion
  #error Pass /DAppVersion=<version>
#endif
#ifndef X64Dir
  #error Pass /DX64Dir=<staged x64 folder>
#endif
#ifndef Arm64Dir
  #error Pass /DArm64Dir=<staged ARM64 folder>
#endif
#ifndef OutDir
  #define OutDir "."
#endif

[Setup]
AppId=Roost
AppName=Roost
AppVersion={#AppVersion}
AppVerName=Roost {#AppVersion}
AppPublisher=Roost
AppPublisherURL=https://just-rice.github.io/perch/windows/
AppSupportURL=https://github.com/Just-Rice/perch/issues
AppUpdatesURL=https://github.com/Just-Rice/perch/releases
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Roost
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
UninstallFilesDir={localappdata}\Programs\Roost Uninstall
UninstallDisplayName=Roost
UninstallDisplayIcon={app}\roost.exe
ArchitecturesAllowed=x64compatible or arm64
ArchitecturesInstallIn64BitMode=x64compatible or arm64
MinVersion=10.0.18362
CloseApplications=force
RestartApplications=no
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
OutputDir={#OutDir}
OutputBaseFilename=Roost-Setup

[Messages]
WelcomeLabel2=This installs Roost {#AppVersion} just for you. It doesn't need administrator rights.%n%nRoost lets you see and use this PC from a browser on your phone, tablet or another computer.

[InstallDelete]
; What an earlier version left: the host and Node.js are replaced whole, so no old file is left behind in them.
Type: filesandordirs; Name: "{app}\host"
Type: filesandordirs; Name: "{app}\node"

[Files]
Source: "{#X64Dir}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion; Check: not IsArm64
Source: "{#Arm64Dir}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion; Check: IsArm64

[Icons]
Name: "{userprograms}\Roost"; Filename: "{app}\roost.exe"; WorkingDir: "{app}"

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Roost"; \
  ValueData: """{app}\roost.exe"" --startup"; Flags: uninsdeletevalue; Check: WantRunKey

[Run]
Filename: "{app}\roost.exe"; WorkingDir: "{app}"; Description: "Start Roost"; \
  Flags: nowait postinstall skipifsilent; Check: not HasAdminTask
Filename: "{sys}\schtasks.exe"; Parameters: "/Run /TN ""\Roost\Roost"""; Description: "Start Roost"; \
  Flags: nowait postinstall skipifsilent runhidden; Check: HasAdminTask

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM roost.exe"; Flags: runhidden; RunOnceId: "StopRoost"

[UninstallDelete]
; Everything in the install folder, including files an update added since this installer ran.
Type: filesandordirs; Name: "{app}"

[Code]
const
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';

var
  WasInstalled, HadRunValue, TaskChecked, TaskExists: Boolean;

{ "Control admin apps" is on: Roost's scheduled task starts it, as administrator. }
function HasAdminTask: Boolean;
var
  Code: Integer;
begin
  if not TaskChecked then
  begin
    TaskExists := Exec(ExpandConstant('{sys}\schtasks.exe'), '/Query /TN "\Roost\Roost"', '', SW_HIDE,
      ewWaitUntilTerminated, Code) and (Code = 0);
    TaskChecked := True;
  end;
  Result := TaskExists;
end;

{ Start with Windows on a first install; on a reinstall only if it did before, so turning it off in Roost sticks.
  Never beside the scheduled task, which would start a second, unelevated copy. }
function WantRunKey: Boolean;
begin
  Result := (not HasAdminTask) and ((not WasInstalled) or HadRunValue);
end;

function InitializeSetup: Boolean;
begin
  WasInstalled := FileExists(ExpandConstant('{localappdata}\Programs\Roost\roost.exe'));
  HadRunValue := RegValueExists(HKEY_CURRENT_USER, RunKey, 'Roost');
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Code: Integer;
  Data: String;
begin
  { The lock screen helper (Setup's "Unlock this PC from your devices") is a Windows service in Program Files: only an
    administrator can remove it, and roost.exe, which is still there now, knows how. }
  if (CurUninstallStep = usUninstall) and RegKeyExists(HKEY_LOCAL_MACHINE, 'SYSTEM\CurrentControlSet\Services\RoostLockScreen') then
    if not (ShellExec('runas', ExpandConstant('{app}\roost.exe'), '--lock-screen remove', '', SW_HIDE,
        ewWaitUntilTerminated, Code) and (Code = 0)) and (not UninstallSilent) then
      MsgBox('Roost''s lock screen helper is still on this PC, because Windows needs an administrator to remove it.' + #13#10#13#10 +
        'To remove it, open PowerShell with "Run as administrator" and run:' + #13#10#13#10 +
        'sc.exe stop RoostLockScreen; sc.exe delete RoostLockScreen; Start-Sleep 2; Remove-Item -Recurse "$env:ProgramFiles\Roost"', mbError, MB_OK);
  if CurUninstallStep = usPostUninstall then
  begin
    { The task of "Control admin apps": Windows may only let an administrator remove it, so a failure is left. }
    Exec(ExpandConstant('{sys}\schtasks.exe'), '/Delete /TN "\Roost\Roost" /F', '', SW_HIDE, ewWaitUntilTerminated, Code);
    Data := ExpandConstant('{localappdata}\Roost');
    if DirExists(Data) and (not UninstallSilent) then
      if MsgBox('Also delete Roost''s settings, pairings and log (' + Data + ')?' + #13#10#13#10 +
          'Keep them and a later install of Roost picks up where this one left off.',
          mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
        DelTree(Data, True, True, True);
  end;
end;
