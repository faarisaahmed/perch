# Builds Roost-Setup.exe, the installer people download, from the two folders scripts/package.ps1 staged (one per
# processor), with Inno Setup 6.3 or later (installed with Chocolatey when it isn't there).
#   pwsh scripts/make-installer.ps1 -X64Dir dist/stage-x64/Roost -Arm64Dir dist/stage-arm64/Roost
# Output: dist/Roost-Setup.exe and its .sha256. The name is the same in every release, so the website's download
# button needs no version.
param(
  [Parameter(Mandatory)] [string] $X64Dir,
  [Parameter(Mandatory)] [string] $Arm64Dir,
  [string] $OutDir
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content "$root/host/package.json" -Raw | ConvertFrom-Json).version
if (-not $OutDir) { $OutDir = Join-Path $root 'dist' }
foreach ($d in $X64Dir, $Arm64Dir) {
  if (-not (Test-Path (Join-Path $d 'roost.exe'))) { throw "$d has no roost.exe (run scripts/package.ps1 first)" }
  $inside = (Get-Content (Join-Path $d 'VERSION') -Raw).Trim()
  if ($inside -ne $version) { throw "$d holds Roost $inside, not $version" }
}

function Find-Iscc {
  $cmd = Get-Command iscc -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($p in "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:ProgramFiles\Inno Setup 6\ISCC.exe",
                 "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe") {
    if ($p -and (Test-Path $p)) { return $p }
  }
  return $null
}
$iscc = Find-Iscc
# 6.3 is the first with the "x64compatible" and "arm64" architecture names roost.iss uses.
function Get-IsccVersion([string]$Path) {
  $text = [string](Get-Item $Path).VersionInfo.FileVersion
  if ($text -match '(\d+)\.(\d+)') { return [version]"$($Matches[1]).$($Matches[2])" }
  return [version]'0.0'
}
if ($iscc -and (Get-IsccVersion $iscc) -lt [version]'6.3') { $iscc = $null }
if (-not $iscc) {
  choco upgrade innosetup --no-progress -y | Out-Null   # installs it, or brings an older copy up to date
  $iscc = Find-Iscc
  if (-not $iscc) { throw "couldn't find Inno Setup's ISCC.exe after installing it" }
}
Write-Host "Inno Setup: $iscc ($(Get-IsccVersion $iscc))"

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$x64 = (Resolve-Path $X64Dir).Path
$arm = (Resolve-Path $Arm64Dir).Path
$out = (Resolve-Path $OutDir).Path
& $iscc /Q "/DAppVersion=$version" "/DX64Dir=$x64" "/DArm64Dir=$arm" "/DOutDir=$out" (Join-Path $root 'installer/roost.iss')
if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed ($LASTEXITCODE)" }
$exe = Join-Path $out 'Roost-Setup.exe'
$hash = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()
Set-Content -Path "$exe.sha256" -Value "$hash  Roost-Setup.exe" -NoNewline -Encoding ascii
Write-Host "Built $exe ($hash, $([math]::Round((Get-Item $exe).Length / 1MB, 1)) MB)"
