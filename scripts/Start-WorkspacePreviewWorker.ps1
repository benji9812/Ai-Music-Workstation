#Requires -Version 7.0
[CmdletBinding(DefaultParameterSetName = 'Run')]
param(
    [Parameter(ParameterSetName = 'Run')]
    [ValidateRange(1, 24)][int]$Hours = 12,
    [Parameter(ParameterSetName = 'Run')][switch]$Foreground,
    [Parameter(Mandatory, ParameterSetName = 'DryRun')][switch]$DryRun,
    [Parameter(Mandatory, ParameterSetName = 'Status')][switch]$Status,
    [Parameter(Mandatory, ParameterSetName = 'Stop')][switch]$Stop,
    [string]$PythonPath
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$python = if ($PythonPath) { (Resolve-Path -LiteralPath $PythonPath).Path } else { Join-Path $root 'PythonEngine/venv/Scripts/python.exe' }
$worker = Join-Path $root 'infra/compute/workspace-preview/supervisor.py'
if (-not (Test-Path -LiteralPath $python -PathType Leaf)) { throw 'Create the PythonEngine venv first.' }

if ($DryRun -or $Status -or $Stop) {
    $action = if ($DryRun) { '--dry-run' } elseif ($Status) { '--status' } else { '--stop' }
    & $python -B $worker $action
    if ($LASTEXITCODE -ne 0) { throw 'Preview worker command failed.' }
    return
}

if ($env:AIMW_PREVIEW_WORKER_TOKEN -cnotmatch '^[0-9a-fA-F]{64}$') {
    throw 'Set the isolated Preview worker token in this process environment through secure provisioning.'
}
if ($Foreground) {
    & $python -B $worker --hours $Hours
    if ($LASTEXITCODE -notin 0,130) { throw 'Preview worker stopped. Check local configuration.' }
    return
}

# Child inherits the Preview token through environment, not arguments, files or logs.
# Start-Process creates no task, login hook, persistence or admin registration.
Start-Process -FilePath $python -ArgumentList "-B `"$worker`" --hours $Hours" -WorkingDirectory $root -WindowStyle Hidden
Write-Host 'Preview worker launch requested. Use -Status to confirm it is running.'
