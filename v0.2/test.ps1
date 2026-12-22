# global-memory plugin - regression tests
# Usage: powershell -ExecutionPolicy Bypass -File .\test.ps1
# Runs the Node built-in test suite (zero third-party deps, fixture temp-dir only).
$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot

$testsDir = Join-Path $PSScriptRoot "tests"
$files = @(Get-ChildItem -LiteralPath $testsDir -Filter "*.test.ts" -File | Sort-Object Name | ForEach-Object { $_.FullName })
if ($files.Count -eq 0) {
  Write-Error "No *.test.ts files found under $testsDir"
  exit 1
}

& node --test @files
exit $LASTEXITCODE
