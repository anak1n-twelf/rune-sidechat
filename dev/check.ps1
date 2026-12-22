<#
  Loads plugins in an isolated OpenCode Rune instance and prints what Rune logs about them.
  It never touches your normal Rune: its own data lives under a scratch RUNE_DIRS_ROOT.

  .\check.ps1                       # every plugin folder under rune-plugins
  .\check.ps1 -Only opencode-taskgraph -Seconds 15
  .\check.ps1 -Keep                 # leave the window open (prints its pid)
  .\check.ps1 -Only go-usage,sidechat,taskgraph -Root $env:TEMP\my-check   # official Rune is the default -Exe
#>
param(
  [string[]]$Only,
  [int]$Seconds = 30,
  [switch]$Keep,
  [string]$Exe = "$env:LOCALAPPDATA/Programs/OpenCode Rune/opencode-desktop.exe",
  [string]$Root = "$env:TEMP\rune-plugin-check"
)
$ErrorActionPreference = 'Stop'
$exe = $Exe
$pluginsRoot = Split-Path $PSScriptRoot -Parent

$dir = $pluginsRoot
if ($Only) {
  # A parent folder holding only the chosen plugins, as junctions.
  $dir = Join-Path $Root 'only'
  if (Test-Path $dir) { Get-ChildItem $dir | ForEach-Object { cmd /c rmdir "$($_.FullName)" | Out-Null } } else { New-Item -ItemType Directory -Force $dir | Out-Null }
  foreach ($id in $Only) { cmd /c mklink /J "$dir\$id" "$pluginsRoot\$id" | Out-Null }
}

New-Item -ItemType Directory -Force "$Root\dirs" | Out-Null
$log = Join-Path $Root 'rune.log'
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $exe
$psi.Arguments = "--plugin-dir `"$dir`" --plugins-eager --plugin-index"
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.EnvironmentVariables['RUNE_DIRS_ROOT'] = "$Root\dirs"
$p = [System.Diagnostics.Process]::Start($psi)
$out = $p.StandardOutput.ReadToEndAsync()
$err = $p.StandardError.ReadToEndAsync()

if ($Keep) { "pid $($p.Id) (log streams until it exits)"; return }
Start-Sleep -Seconds $Seconds
if (-not $p.HasExited) { $p.Kill() }
$p.WaitForExit(5000) | Out-Null
# The isolated instance's background service (opencode-cli serve --service) outlives the app and keeps the
# output pipe open, so stop every process that runs from this scratch root.
Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($Root, [StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
$text = $out.Result + "`n" + $err.Result
Set-Content -Path $log -Value $text -Encoding utf8
$text -split "`n" | Where-Object { $_ -match 'plugin|error|panic|warn' } | ForEach-Object { $_.TrimEnd() }
"--- full log: $log"
