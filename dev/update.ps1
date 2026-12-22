<#
.SYNOPSIS
  Installs or updates the Side chat plugin from its GitHub releases.

.DESCRIPTION
  Rune does not update plugins; it only updates the app. This script downloads the latest release asset
  (sidechat-<version>.zip), backs up the installed folder, and replaces it. The dock's chat and its width live in the plugin data folder, outside the plugin folder, so they are never touched.

  It refuses to replace a junction (the development setup); update that checkout with git instead.

.PARAMETER PluginsDir
  The Rune plugins folder. Default: %APPDATA%\rune-opencode\plugins

.PARAMETER Repo
  GitHub repository. Default: anak1n-twelf/rune-sidechat

.PARAMETER Check
  Only print the installed and latest versions.

.PARAMETER Force
  Replace even when the installed version looks current, or when the target is a junction.

.EXAMPLE
  pwsh dev/update.ps1 -Check

.EXAMPLE
  pwsh dev/update.ps1
#>
param(
  [string]$PluginsDir = "$env:APPDATA\rune-opencode\plugins",
  [string]$Repo = "anak1n-twelf/rune-sidechat",
  [switch]$Check,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$target = Join-Path $PluginsDir "sidechat"
$headers = @{ "User-Agent" = "rune-sidechat-updater"; "Accept" = "application/vnd.github+json" }

function Get-InstalledVersion {
  $manifest = Join-Path $target "plugin.toml"
  if (-not (Test-Path $manifest)) { return $null }
  $m = Select-String -Path $manifest -Pattern '^\s*version\s*=\s*"([^"]+)"' | Select-Object -First 1
  if ($m) { return $m.Matches[0].Groups[1].Value }
  return "unknown"
}

Write-Host "Querying https://github.com/$Repo/releases/latest ..."
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers
$asset = $release.assets | Where-Object { $_.name -match '^sidechat-.*\.zip$' } | Select-Object -First 1
if (-not $asset) { throw "The latest release ($($release.tag_name)) has no sidechat-*.zip asset." }

$installed = Get-InstalledVersion
Write-Host "Installed: $(if ($installed) { $installed } else { 'none' })"
Write-Host "Latest:    $($release.tag_name)  ($($asset.name), $([math]::Round($asset.size / 1KB)) KB)"

if ($Check) { return }

if ($installed -eq $release.tag_name.TrimStart("v") -and -not $Force) {
  Write-Host "Already up to date. Use -Force to reinstall."
  return
}

if (Test-Path $target) {
  $item = Get-Item $target -Force
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and -not $Force) {
    throw "$target is a junction (development setup). Update that checkout with git, or pass -Force to replace the junction with a copy."
  }
}

$tmp = Join-Path $env:TEMP ("rune-sidechat-update-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force $tmp | Out-Null
$zip = Join-Path $tmp $asset.name
Write-Host "Downloading $($release.tag_name) ..."
Invoke-WebRequest -Uri $asset.browser_download_url -Headers @{ "User-Agent" = "rune-sidechat-updater" } -OutFile $zip
if ($asset.digest -and $asset.digest -match '^sha256:([0-9a-fA-F]{64})$') {
  $expected = $Matches[1].ToLowerInvariant()
  $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    throw "SHA-256 mismatch for $($asset.name): expected $expected, got $actual."
  }
  Write-Host "Verified SHA-256: $actual"
}
Expand-Archive -Path $zip -DestinationPath $tmp -Force

$staged = Join-Path $tmp "sidechat"
if (-not (Test-Path (Join-Path $staged "plugin.toml"))) { throw "The release does not contain sidechat/plugin.toml." }
if (-not (Test-Path (Join-Path $staged "init.js"))) { throw "The release does not contain sidechat/init.js." }

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backups = Join-Path (Split-Path $PluginsDir -Parent) "plugin-backups"
if (Test-Path $target) {
  New-Item -ItemType Directory -Force $backups | Out-Null
  $backup = Join-Path $backups ("sidechat-" + $stamp)
  Copy-Item $target $backup -Recurse -Force
  Write-Host "Backup: $backup"
  if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    Remove-Item $target -Recurse -Force
  } else {
    # Remove the junction itself, not its contents.
    cmd /c rmdir "$target" | Out-Null
  }
}

New-Item -ItemType Directory -Force $PluginsDir | Out-Null
Move-Item $staged $target
Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue

Write-Host ""
Write-Host "Installed $($release.tag_name) at $target"
Write-Host "Reload it in Rune: Settings > Extensions > Plugins > Side chat > Reload, or restart Rune."
Write-Host "The dock state in the plugin data folder was not touched."
