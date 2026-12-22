# Installs (or updates) the global-memory OpenCode adapter into the global config directory.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -ConfigDir "D:\some\opencode"
#
# This file is intentionally ASCII-only: Windows PowerShell 5.1 parses .ps1 files
# using the ANSI code page unless they have a BOM, which corrupts non-ASCII text.
# All non-ASCII content (AGENTS.md, commands, memory README) is read and written
# explicitly as UTF-8 instead.
#
# Installed:
#   <ConfigDir>\plugins\global-memory\
#     index.ts                     entry (re-exports the OpenCode adapter; auto-discovered by OpenCode)
#     core\*.ts                    host-agnostic core (layout / ops / api / tools / storage / ...)
#     adapters\opencode\index.ts   OpenCode V2 adapter (9 tools + 3 session hooks)
#   <ConfigDir>\AGENTS.md                        memory policy, merged by markers
#   <ConfigDir>\commands\{remember,recall,memory}.md
#   <ConfigDir>\memory\                          memory store
#
# The adapter imports the core with relative paths (../../core/*.ts), so the layout above
# must be kept as-is when copying the files.

param(
  [string]$ConfigDir
)

$ErrorActionPreference = "Stop"

if (-not $ConfigDir) {
  if ($env:XDG_CONFIG_HOME -and $env:XDG_CONFIG_HOME.Trim()) {
    $ConfigDir = Join-Path $env:XDG_CONFIG_HOME "opencode"
  } else {
    $ConfigDir = Join-Path $HOME ".config\opencode"
  }
}

$source = $PSScriptRoot
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Read-Utf8([string]$Path) {
  return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, $utf8NoBom)
}

Write-Host "config dir: $ConfigDir"

# 1. plugin (entry + core + OpenCode adapter)
$pluginTarget = Join-Path $ConfigDir "plugins\global-memory"
$pluginCore = Join-Path $pluginTarget "core"
$pluginAdapter = Join-Path $pluginTarget "adapters\opencode"
New-Item -ItemType Directory -Force -Path $pluginCore | Out-Null
New-Item -ItemType Directory -Force -Path $pluginAdapter | Out-Null
Copy-Item -Path (Join-Path $source "core\*.ts") -Destination $pluginCore -Force
Copy-Item -Path (Join-Path $source "adapters\opencode\index.ts") -Destination (Join-Path $pluginAdapter "index.ts") -Force
# Entry: re-export the OpenCode adapter (OpenCode auto-discovers <plugin>\index.ts)
$entryText = "export { default } from ""./adapters/opencode/index.ts""" + "`n"
Write-Utf8NoBom (Join-Path $pluginTarget "index.ts") $entryText
Write-Host "  [ok] plugin  -> $pluginTarget (core + adapters\opencode + index.ts)"

# 2. global AGENTS.md (merge by markers, keep unrelated user content)
$policy = (Read-Utf8 (Join-Path $source "instructions\AGENTS.md")).TrimEnd()
$agentsPath = Join-Path $ConfigDir "AGENTS.md"
$begin = "<!-- global-memory:begin -->"
$end = "<!-- global-memory:end -->"

New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

if (Test-Path $agentsPath) {
  $current = Read-Utf8 $agentsPath
  $startAt = $current.IndexOf($begin)
  if ($startAt -ge 0) {
    $endAt = $current.IndexOf($end, $startAt)
    if ($endAt -ge 0) {
      $endAt = $endAt + $end.Length
    } else {
      $endAt = $current.Length
    }
    $updated = $current.Substring(0, $startAt) + $policy + $current.Substring($endAt)
    Write-Host "  [ok] AGENTS.md section updated"
  } else {
    $updated = $current.TrimEnd() + "`r`n`r`n" + $policy + "`r`n"
    Write-Host "  [ok] AGENTS.md section appended (existing content kept)"
  }
  Write-Utf8NoBom $agentsPath $updated
} else {
  Write-Utf8NoBom $agentsPath ($policy + "`r`n")
  Write-Host "  [ok] AGENTS.md created"
}

# 3. global slash commands
$commandTarget = Join-Path $ConfigDir "commands"
New-Item -ItemType Directory -Force -Path $commandTarget | Out-Null
Copy-Item -Path (Join-Path $source "commands\*.md") -Destination $commandTarget -Force
Write-Host "  [ok] commands -> $commandTarget (/remember /recall /memory)"

# 4. memory store
$memoryRoot = Join-Path $ConfigDir "memory"
New-Item -ItemType Directory -Force -Path (Join-Path $memoryRoot "entries") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $memoryRoot "archive") | Out-Null
$memoryReadme = Join-Path $memoryRoot "README.md"
if (-not (Test-Path $memoryReadme)) {
  Copy-Item -Path (Join-Path $source "memory-template\README.md") -Destination $memoryReadme -Force
}
Write-Host "  [ok] memory  -> $memoryRoot"

# 5. global skills
$skillSource = Join-Path $source "skills"
if (Test-Path $skillSource) {
  $skillTarget = Join-Path $ConfigDir "skills"
  New-Item -ItemType Directory -Force -Path $skillTarget | Out-Null
  Copy-Item -Path (Join-Path $skillSource "*") -Destination $skillTarget -Recurse -Force
  Write-Host "  [ok] skills  -> $skillTarget"
}

Write-Host ""
Write-Host "Done. Restart the OpenCode service so the new tools are picked up:"
Write-Host "  opencode service restart"
