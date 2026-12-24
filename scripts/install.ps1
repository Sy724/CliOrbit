# CliOrbit Windows x64 installer / updater (no Rust or Node required)
#
# Usage:
#   irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1))) -Check
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1))) -Portable -InstallDir "$env:LOCALAPPDATA\CliOrbit"
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/Sy724/CliOrbit/main/scripts/install.ps1))) -Uninstall

param(
    [switch]$Check,
    [switch]$Uninstall,
    [switch]$Portable,
    [switch]$NoLaunch,
    [string]$InstallDir = "",
    [string]$RepoSlug = "Sy724/CliOrbit",
    [string]$ReleaseTag = "latest"
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Write-Info($msg) { Write-Host "[CliOrbit] $msg" -ForegroundColor Cyan }
function Write-Ok($msg)   { Write-Host "[CliOrbit] $msg" -ForegroundColor Green }
function Write-Warn($msg) { Write-Host "[CliOrbit] $msg" -ForegroundColor Yellow }
function Write-Err($msg)  { Write-Host "[CliOrbit] $msg" -ForegroundColor Red }

if (-not [Environment]::Is64BitOperatingSystem) {
    Write-Err "CliOrbit requires 64-bit Windows (x64)."
    exit 1
}

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $InstallDir = Join-Path $env:LOCALAPPDATA "CliOrbit"
}

if ($Uninstall) {
    Write-Info "Stopping running CliOrbit processes..."
    Get-Process -Name "CliOrbit", "cli-orbit" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500

    $Uninstaller = Join-Path $InstallDir "uninstall.exe"
    if (Test-Path -LiteralPath $Uninstaller) {
        Write-Info "Running uninstaller: $Uninstaller"
        Start-Process -FilePath $Uninstaller -ArgumentList "/S" -Wait | Out-Null
    } elseif (Test-Path -LiteralPath $InstallDir) {
        Write-Info "Removing directory: $InstallDir"
        Remove-Item -LiteralPath $InstallDir -Recurse -Force
    } else {
        Write-Warn "CliOrbit installation not found at $InstallDir"
    }

    Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "CliOrbit" -ErrorAction SilentlyContinue
    Write-Ok "Uninstall completed."
    exit 0
}

$ManifestUrl = "https://github.com/$RepoSlug/releases/download/$ReleaseTag/latest.json"
Write-Info "Fetching release manifest: $ManifestUrl"
$Manifest = Invoke-RestMethod -Uri $ManifestUrl -Headers @{ "User-Agent" = "CliOrbit-Installer" }

$AssetKey = if ($Portable) { "windows-x64-portable" } else { "windows-x64" }
$AssetProp = $Manifest.assets.PSObject.Properties[$AssetKey]
if (-not $AssetProp -or -not $AssetProp.Value) {
    Write-Err "Release manifest does not contain asset '$AssetKey'."
    exit 1
}
$Asset = $AssetProp.Value

$Version = $Manifest.version
$ShortCommit = if ($Manifest.shortCommit) { $Manifest.shortCommit } else { $Manifest.commit.Substring(0, 7) }
Write-Info "Latest release: v$Version ($ShortCommit) [$AssetKey]"

if ($Check) {
    $MetaPath = Join-Path $InstallDir "install-meta.json"
    if (Test-Path -LiteralPath $MetaPath) {
        $Local = Get-Content -LiteralPath $MetaPath -Raw | ConvertFrom-Json
        Write-Host "Installed: v$($Local.version) ($($Local.shortCommit)) at $InstallDir"
        if ($Local.commit -eq $Manifest.commit) {
            Write-Ok "Already up to date."
        } else {
            Write-Info "Update available: v$Version ($ShortCommit)"
        }
    } else {
        Write-Host "CliOrbit is not currently installed at $InstallDir"
    }
    exit 0
}

$TempDir = Join-Path $env:TEMP "cliorbit-install-$PID-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
New-Item -ItemType Directory -Path $TempDir -Force | Out-Null

try {
    $DownloadPath = Join-Path $TempDir $Asset.name
    Write-Info "Downloading $($Asset.name)..."
    Invoke-WebRequest -Uri $Asset.url -OutFile $DownloadPath -UseBasicParsing

    if ($Asset.sha256) {
        Write-Info "Verifying SHA-256 checksum..."
        $Actual = (Get-FileHash -LiteralPath $DownloadPath -Algorithm SHA256).Hash.ToLower()
        $Expected = $Asset.sha256.ToLower()
        if ($Actual -ne $Expected) {
            throw "SHA-256 mismatch!`nExpected: $Expected`nActual:   $Actual"
        }
        Write-Ok "SHA-256 verified."
    }

    Write-Info "Stopping any running CliOrbit instance..."
    Get-Process -Name "CliOrbit", "cli-orbit" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500

    $Meta = @{
        installMode = if ($Portable) { "portable" } else { "nsis" }
        repo        = "https://github.com/$RepoSlug.git"
        branch      = if ($Manifest.branch) { $Manifest.branch } else { "main" }
        releaseTag  = $ReleaseTag
        version     = $Version
        commit      = $Manifest.commit
        shortCommit = $ShortCommit
        installDir  = $InstallDir
        installedAt = (Get-Date).ToUniversalTime().ToString("o")
    } | ConvertTo-Json -Depth 4

    if ($Portable) {
        $ExtractDir = Join-Path $TempDir "extract"
        New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null
        Expand-Archive -LiteralPath $DownloadPath -DestinationPath $ExtractDir -Force
        if (-not (Test-Path -LiteralPath $InstallDir)) {
            New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
        }
        Copy-Item -Path (Join-Path $ExtractDir "*") -Destination $InstallDir -Recurse -Force
        Set-Content -LiteralPath (Join-Path $InstallDir "install-meta.json") -Value $Meta -Encoding UTF8
        $ExePath = Join-Path $InstallDir "CliOrbit.exe"
    } else {
        Write-Info "Running NSIS installer silently..."
        Start-Process -FilePath $DownloadPath -ArgumentList "/S" -Wait | Out-Null
        $ExePath = Join-Path $InstallDir "CliOrbit.exe"
        $ExeDir = Split-Path -Parent $ExePath
        if (Test-Path -LiteralPath $ExeDir) {
            Set-Content -LiteralPath (Join-Path $ExeDir "install-meta.json") -Value $Meta -Encoding UTF8 -ErrorAction SilentlyContinue
        }
    }

    Write-Ok "CliOrbit v$Version ($ShortCommit) installed successfully."
    if (-not $NoLaunch -and (Test-Path -LiteralPath $ExePath)) {
        Write-Info "Launching CliOrbit..."
        Start-Process -FilePath $ExePath | Out-Null
    }
}
finally {
    if (Test-Path -LiteralPath $TempDir) {
        Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
