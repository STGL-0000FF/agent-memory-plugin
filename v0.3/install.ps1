# Installs (or updates) / uninstalls the memory OpenCode adapter in the config dir.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -ConfigDir "D:\some\opencode"
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall -PurgeData
#
# This file is intentionally ASCII-only: Windows PowerShell 5.1 parses .ps1 files
# using the ANSI code page unless they have a BOM, which corrupts non-ASCII text.
# All non-ASCII content (AGENTS.md, commands, memory README) is read and written
# explicitly as UTF-8 instead.
#
# Installed:
#   <ConfigDir>\plugins\memory\
#     index.ts                     entry (re-exports the OpenCode adapter; auto-discovered by OpenCode)
#     core\*.ts                    host-agnostic core (layout / ops / api / tools / storage / ...)
#     adapters\opencode\index.ts   OpenCode V2 adapter (9 tools + 3 session hooks)
#   <ConfigDir>\AGENTS.md                        memory policy, merged by markers
#   <ConfigDir>\commands\{remember,recall,memory}.md
#   <ConfigDir>\memory\                          memory store
#
# Install also removes legacy v0.2 root modules (types.ts, text.ts, storage.ts,
# search.ts, domain.ts, review.ts, source.ts) if they are left at the plugin root,
# the legacy plugin directory (<ConfigDir>\plugins\global-memory) and legacy
# AGENTS.md markers (<!-- global-memory:begin/end -->).
#
# Uninstall (-Uninstall) removes:
#   <ConfigDir>\plugins\memory\ (whole directory; plus legacy plugins\global-memory if present)
#   <ConfigDir>\commands\{remember,recall,memory}.md (only these three)
#   the <!-- memory:begin --> ... <!-- memory:end --> section in <ConfigDir>\AGENTS.md
# Memory data (<ConfigDir>\memory) is KEPT by default; pass -PurgeData to delete it too.
#
# The adapter imports the core with relative paths (../../core/*.ts), so the layout above
# must be kept as-is when copying the files.

param(
  [string]$ConfigDir,
  [switch]$Uninstall,
  [switch]$PurgeData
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

function Remove-MarkerSection([string]$Text, [string]$BeginMarker, [string]$EndMarker) {
  $startAt = $Text.IndexOf($BeginMarker)
  if ($startAt -lt 0) { return $Text }
  $endAt = $Text.IndexOf($EndMarker, $startAt)
  if ($endAt -ge 0) {
    $endAt = $endAt + $EndMarker.Length
  } else {
    $endAt = $Text.Length
  }
  $remaining = $Text.Substring(0, $startAt) + $Text.Substring($endAt)
  if ($remaining.Trim().Length -eq 0) { return "" }
  return $remaining.TrimEnd() + "`r`n"
}

$pluginTarget = Join-Path $ConfigDir "plugins\memory"
$legacyPluginTarget = Join-Path $ConfigDir "plugins\global-memory"
$commandTarget = Join-Path $ConfigDir "commands"
$agentsPath = Join-Path $ConfigDir "AGENTS.md"
$memoryRoot = Join-Path $ConfigDir "memory"
$markerBegin = "<!-- memory:begin -->"
$markerEnd = "<!-- memory:end -->"
$legacyMarkerBegin = "<!-- global-memory:begin -->"
$legacyMarkerEnd = "<!-- global-memory:end -->"

Write-Host "config dir: $ConfigDir"

# ------------------------------------------------------------------ uninstall

if ($Uninstall) {
  Write-Host "Uninstalling memory ..."

  # 1. plugin directory
  if (Test-Path -LiteralPath $pluginTarget) {
    Remove-Item -LiteralPath $pluginTarget -Recurse -Force
    Write-Host "  [ok] removed plugin  -> $pluginTarget"
  } else {
    Write-Host "  [skip] plugin not found: $pluginTarget"
  }
  if (Test-Path -LiteralPath $legacyPluginTarget) {
    Remove-Item -LiteralPath $legacyPluginTarget -Recurse -Force
    Write-Host "  [ok] removed legacy plugin -> $legacyPluginTarget"
  }
  # remove the plugins directory if it is now empty (only if empty - user files are never touched)
  $pluginsDir = Join-Path $ConfigDir "plugins"
  if ((Test-Path -LiteralPath $pluginsDir) -and (@(Get-ChildItem -LiteralPath $pluginsDir -Force).Count -eq 0)) {
    Remove-Item -LiteralPath $pluginsDir -Force
    Write-Host "  [ok] removed empty dir -> $pluginsDir"
  }

  # 2. commands (only the three files we install)
  $commandNames = @("remember.md", "recall.md", "memory.md")
  $removedCommands = @()
  foreach ($name in $commandNames) {
    $commandPath = Join-Path $commandTarget $name
    if (Test-Path -LiteralPath $commandPath) {
      Remove-Item -LiteralPath $commandPath -Force
      $removedCommands += $name
    }
  }
  if ($removedCommands.Count -gt 0) {
    Write-Host ("  [ok] removed commands: " + ($removedCommands -join ", "))
  } else {
    Write-Host "  [skip] no memory commands found in $commandTarget"
  }
  if ((Test-Path -LiteralPath $commandTarget) -and (@(Get-ChildItem -LiteralPath $commandTarget -Force).Count -eq 0)) {
    Remove-Item -LiteralPath $commandTarget -Force
    Write-Host "  [ok] removed empty dir -> $commandTarget"
  }

  # 3. AGENTS.md marker section (current + legacy markers; other content kept)
  if (Test-Path -LiteralPath $agentsPath) {
    $current = Read-Utf8 $agentsPath
    $updated = Remove-MarkerSection $current $markerBegin $markerEnd
    $updated = Remove-MarkerSection $updated $legacyMarkerBegin $legacyMarkerEnd
    if ($updated -ne $current) {
      if ($updated.Trim().Length -eq 0) {
        # the file only held our section - delete it to leave no residue
        Remove-Item -LiteralPath $agentsPath -Force
        Write-Host "  [ok] removed memory section from AGENTS.md (empty file deleted)"
      } else {
        Write-Utf8NoBom $agentsPath $updated
        Write-Host "  [ok] removed memory section from AGENTS.md"
      }
    } else {
      Write-Host "  [skip] no memory section markers in AGENTS.md"
    }
  } else {
    Write-Host "  [skip] AGENTS.md not found: $agentsPath"
  }

  # 4. memory data: kept by default, deleted only with -PurgeData
  if ($PurgeData) {
    if (Test-Path -LiteralPath $memoryRoot) {
      Remove-Item -LiteralPath $memoryRoot -Recurse -Force
      Write-Host "  [ok] purged memory data -> $memoryRoot"
    } else {
      Write-Host "  [skip] memory data not found: $memoryRoot"
    }
  } else {
    Write-Host "  [keep] memory data kept at: $memoryRoot"
    Write-Host "         (re-run with -Uninstall -PurgeData to delete it)"
  }

  Write-Host ""
  Write-Host "Uninstall done. Restart the OpenCode service:"
  Write-Host "  opencode service restart"
  exit 0
}

if ($PurgeData) {
  Write-Host "Note: -PurgeData only takes effect together with -Uninstall; nothing purged."
}

# ------------------------------------------------------------------ install

# 1. plugin (entry + core + OpenCode adapter)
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

# 1a. remove the legacy plugin directory (plugins\global-memory) if present
if (Test-Path -LiteralPath $legacyPluginTarget) {
  Remove-Item -LiteralPath $legacyPluginTarget -Recurse -Force
  Write-Host "  [ok] removed legacy plugin -> $legacyPluginTarget"
}

# 1b. remove legacy v0.2 root modules left at the plugin root
#     (only these exact file names; core\ and adapters\ are untouched)
$legacyRootModules = @("types.ts", "text.ts", "storage.ts", "search.ts", "domain.ts", "review.ts", "source.ts")
$removedLegacy = @()
foreach ($name in $legacyRootModules) {
  $legacyPath = Join-Path $pluginTarget $name
  if (Test-Path -LiteralPath $legacyPath) {
    Remove-Item -LiteralPath $legacyPath -Force
    $removedLegacy += $name
  }
}
if ($removedLegacy.Count -gt 0) {
  Write-Host ("  [ok] removed legacy v0.2 root modules: " + ($removedLegacy -join ", "))
} else {
  Write-Host "  [ok] no legacy v0.2 root modules to clean"
}

# 2. global AGENTS.md (merge by markers, keep unrelated user content)
$policy = (Read-Utf8 (Join-Path $source "instructions\AGENTS.md")).TrimEnd()

New-Item -ItemType Directory -Force -Path $ConfigDir | Out-Null

if (Test-Path -LiteralPath $agentsPath) {
  $current = Read-Utf8 $agentsPath
  $migrated = $false
  $stripped = Remove-MarkerSection $current $legacyMarkerBegin $legacyMarkerEnd
  if ($stripped -ne $current) {
    $current = $stripped
    $migrated = $true
  }
  $startAt = $current.IndexOf($markerBegin)
  if ($startAt -ge 0) {
    $endAt = $current.IndexOf($markerEnd, $startAt)
    if ($endAt -ge 0) {
      $endAt = $endAt + $markerEnd.Length
    } else {
      $endAt = $current.Length
    }
    $updated = $current.Substring(0, $startAt) + $policy + $current.Substring($endAt)
    Write-Host "  [ok] AGENTS.md section updated"
  } elseif ($current.Trim().Length -eq 0) {
    $updated = $policy + "`r`n"
    Write-Host "  [ok] AGENTS.md created"
  } else {
    $updated = $current.TrimEnd() + "`r`n`r`n" + $policy + "`r`n"
    Write-Host "  [ok] AGENTS.md section appended (existing content kept)"
  }
  Write-Utf8NoBom $agentsPath $updated
  if ($migrated) {
    Write-Host "  [ok] removed legacy AGENTS.md section (migrated)"
  }
} else {
  Write-Utf8NoBom $agentsPath ($policy + "`r`n")
  Write-Host "  [ok] AGENTS.md created"
}

# 3. global slash commands
New-Item -ItemType Directory -Force -Path $commandTarget | Out-Null
Copy-Item -Path (Join-Path $source "commands\*.md") -Destination $commandTarget -Force
Write-Host "  [ok] commands -> $commandTarget (/remember /recall /memory)"

# 4. memory store
New-Item -ItemType Directory -Force -Path (Join-Path $memoryRoot "entries") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $memoryRoot "archive") | Out-Null
$memoryReadme = Join-Path $memoryRoot "README.md"
if (-not (Test-Path -LiteralPath $memoryReadme)) {
  Copy-Item -Path (Join-Path $source "memory-template\README.md") -Destination $memoryReadme -Force
}
Write-Host "  [ok] memory  -> $memoryRoot"

# 5. global skills
$skillSource = Join-Path $source "skills"
if (Test-Path -LiteralPath $skillSource) {
  $skillTarget = Join-Path $ConfigDir "skills"
  New-Item -ItemType Directory -Force -Path $skillTarget | Out-Null
  Copy-Item -Path (Join-Path $skillSource "*") -Destination $skillTarget -Recurse -Force
  Write-Host "  [ok] skills  -> $skillTarget"
}

Write-Host ""
Write-Host "Done. Restart the OpenCode service so the new tools are picked up:"
Write-Host "  opencode service restart"
