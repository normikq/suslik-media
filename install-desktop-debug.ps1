[CmdletBinding()]
param(
    [string]$QtDir = $env:QTDIR,
    [string]$SiteUrl = $env:site_url,
    [ValidateRange(1,128)][int]$Jobs = [Math]::Min(8,[Environment]::ProcessorCount),
    [switch]$NativeDebug,
    [switch]$BuildOnly,
    [switch]$NoShortcut,
    [switch]$Run
)

$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'desktop-qt'
$name = 'Suslik Debug Qt Local'
$install = Join-Path $env:LOCALAPPDATA "Programs\$name"
$exe = Join-Path $install 'SuslikMediaQt.exe'
$config = if ($NativeDebug) { 'Debug' } else { 'Release' }
$deployMode = if ($NativeDebug) { '--debug' } else { '--release' }

function Invoke-BuildTool([string]$Tool, [string[]]$Arguments) {
    & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool failed (exit $LASTEXITCODE)." }
}

function Import-MsvcEnvironment {
    $locator = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
    if (!(Test-Path -LiteralPath $locator)) { throw 'Install Visual Studio Build Tools with Desktop development with C++.' }
    $vs = & $locator -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$vs) { throw 'MSVC x64 tools not found. Install Desktop development with C++.' }
    $dev = Join-Path $vs 'Common7\Tools\VsDevCmd.bat'
    $vars = & $env:ComSpec /d /c "call `"$dev`" -arch=x64 -host_arch=x64 >nul && set"
    if ($LASTEXITCODE -ne 0) { throw 'VsDevCmd failed.' }
    foreach ($line in $vars) {
        if ($line -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2], 'Process') }
    }
}

if ($BuildOnly -and $Run) { throw 'Use -Run without -BuildOnly.' }
# A terminal opened before site_url was set may not have inherited it yet.
if (!$SiteUrl) { $SiteUrl = [Environment]::GetEnvironmentVariable('site_url', 'User') }
if (!$SiteUrl) { $SiteUrl = [Environment]::GetEnvironmentVariable('site_url', 'Machine') }
if (!$SiteUrl) { $SiteUrl = $env:SUSLIK_SITE }
if (!$SiteUrl -or $SiteUrl -match '[\s";]' -or ![Uri]::IsWellFormedUriString($SiteUrl,'Absolute') -or $SiteUrl -notmatch '^https?://') {
    throw 'Set site_url or pass -SiteUrl https://your-server'
}
if (!$QtDir) {
    $QtDir = Get-ChildItem 'C:\Qt\*\msvc*_64' -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Parent.Name -match '^6\.\d+\.\d+$' -and (Test-Path "$($_.FullName)\bin\windeployqt.exe") } |
        Sort-Object { [version]$_.Parent.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
}
if (!$QtDir -or !(Test-Path -LiteralPath "$QtDir\bin\windeployqt.exe")) { throw 'Pass -QtDir pointing to the Qt 6 MSVC x64 kit.' }
$QtDir = (Resolve-Path -LiteralPath $QtDir).Path
if ($NativeDebug -and !(Test-Path -LiteralPath "$QtDir\bin\Qt6Cored.dll")) { throw 'Qt debug DLLs are required for -NativeDebug.' }

# Use separate Ninja caches for each checkout, Qt kit and compiler language.
# The dependency prefix must match cl.exe during configuration and compilation.
# Force UTF-8 console output so localized MSVC /showIncludes matches Ninja's UTF-8 rules.ninja.
if (Test-Path -LiteralPath "$env:SystemRoot\System32\chcp.com") {
    & "$env:SystemRoot\System32\chcp.com" 65001 >$null 2>&1
}
$key = [Text.Encoding]::UTF8.GetBytes("$source|$QtDir|msvc-includes-v3|$env:VSLANG")
$id = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($key)).Replace('-','').Substring(0,12)
$build = Join-Path $env:LOCALAPPDATA "SuslikBuild\$id\$config"
Import-MsvcEnvironment
$env:PATH = "$QtDir\bin;$env:PATH"
$env:SITE_URL = $SiteUrl
$null = Get-Command cmake.exe,ninja.exe,cl.exe
Write-Host "Building Suslik Debug Qt ($config, SM_DIAG=ON) in $build"
$cmakeArgs = @(
    '-S',$source,'-B',$build,'-G','Ninja',"-DCMAKE_PREFIX_PATH=$QtDir",
    "-DCMAKE_PROJECT_INCLUDE:FILEPATH=$PSScriptRoot/scripts/msvc-ninja-includes.cmake",
    "-DCMAKE_BUILD_TYPE=$config",'-DSM_DIAG=ON','-DSM_BUILD_TESTS=OFF','-USM_SITE_URL'
)
$rulesFile = Join-Path $build 'CMakeFiles\rules.ninja'
for ($attempt = 1; $attempt -le 2; $attempt++) {
    Invoke-BuildTool 'cmake.exe' $cmakeArgs
    if (Test-Path -LiteralPath $rulesFile) { break }
    if ($attempt -eq 2) { throw "CMake finished without creating $rulesFile (check antivirus/indexer locking $build)." }
    Write-Warning "CMakeFiles\rules.ninja was not created on attempt $attempt; regenerating..."
    Start-Sleep -Milliseconds 300
}
Invoke-BuildTool 'cmake.exe' @('--build',$build,'--target','suslik_media','--parallel',"$Jobs")
$binary = Join-Path $build 'app\SuslikMediaQt.exe'
if ((Get-Item -LiteralPath $binary).VersionInfo.ProductName -ne 'Suslik Debug Qt') { throw 'Unexpected build product.' }
if ($BuildOnly) { Write-Host "Built: $binary"; return }

$marker = '.suslik-local-debug'
if (Test-Path -LiteralPath $install) {
    if (!(Test-Path -LiteralPath "$install\$marker") -or ((Get-Item -LiteralPath $install).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Refusing to replace an unmanaged folder: $install"
    }
    if (Get-Process -Name SuslikMediaQt -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) {
        throw "Close $name and run the script again."
    }
}

# Deploy beside the destination so a failed copy cannot damage the working build.
$stage = "$install.stage-$([guid]::NewGuid().ToString('N'))"
$backup = "$install.old-$([guid]::NewGuid().ToString('N'))"
$null = New-Item -ItemType Directory -Path "$stage\qml\Suslik" -Force
try {
    Copy-Item -LiteralPath $binary -Destination $stage
    if ($NativeDebug) { Copy-Item -Path "$build\app\*.pdb" -Destination $stage }
    Invoke-BuildTool "$QtDir\bin\windeployqt.exe" @($deployMode,'--qmldir',"$source\app\qml",'--no-translations','--no-compiler-runtime',"$stage\SuslikMediaQt.exe")
    Copy-Item -Path "$build\app\Suslik\qmldir","$build\app\Suslik\*.qmltypes","$source\app\qml\*.qml" -Destination "$stage\qml\Suslik"

    $mpv = Get-Content "$source\resources\libmpv.properties" -Encoding UTF8 | ConvertFrom-StringData
    foreach ($dir in @($env:SUSLIK_MPV_DIR,"$env:APPDATA\SuslikMediaQtDebug\mpv","$env:APPDATA\SuslikMediaQt\mpv",$install)) {
        if (!$dir) { continue }
        $dll = Join-Path $dir 'libmpv-2.dll'
        if ((Test-Path -LiteralPath $dll) -and (Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash -eq $mpv.dllSha256) {
            Copy-Item -LiteralPath $dll -Destination $stage
            break
        }
    }
    if (!(Test-Path "$stage\libmpv-2.dll")) { Write-Warning 'The app will download libmpv when needed.' }
    Set-Content -LiteralPath "$stage\$marker" -Value $config
    if (Test-Path -LiteralPath $install) { Move-Item -LiteralPath $install -Destination $backup }
    try { Move-Item -LiteralPath $stage -Destination $install }
    catch {
        if (Test-Path -LiteralPath $backup) { Move-Item -LiteralPath $backup -Destination $install }
        throw
    }
    if (Test-Path -LiteralPath "$backup\$marker") { Remove-Item -LiteralPath $backup -Recurse -Force }
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}

if (!$NoShortcut) {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) "$name.lnk"))
    $link.TargetPath = $exe
    $link.WorkingDirectory = $install
    $link.Save()
}
Write-Host "Installed: $exe"
if ($Run) { Start-Process -FilePath $exe -WorkingDirectory $install }
