#Requires -Version 7.0
[CmdletBinding()]
param(
    [switch]$EngineOnly,
    [switch]$Cpu,
    [switch]$Smoke,
    [switch]$OpenBrowser,
    [switch]$Stop,
    [switch]$UseExistingSupabase,
    [switch]$CheckDatabase,
    [string]$RuntimeRoot = (Join-Path $env:LOCALAPPDATA 'AiMusicWorkstation')
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$runtimePath = [System.IO.Path]::GetFullPath($RuntimeRoot)
$instancePath = Join-Path $runtimePath 'local-instance.json'
$stopPath = Join-Path $runtimePath 'stop-local.request'
function Get-WorkstationInstance {
    if (-not (Test-Path -LiteralPath $instancePath)) { return }
    try {
        $instance = Get-Content -LiteralPath $instancePath -Raw | ConvertFrom-Json
        $supervisor = Get-Process -Id $instance.pid -ErrorAction Stop
        if ($supervisor.StartTime.ToUniversalTime().Ticks.ToString() -eq $instance.startedUtc -and
            $instance.marker -match '^[a-f0-9]{32}$') { return $instance }
    } catch { }
}
$active = Get-WorkstationInstance
if ($Stop) {
    if ($active) {
        Set-Content -LiteralPath $stopPath -Value $active.marker -NoNewline
        Write-Host 'Local Workstation stopping.'
    } else { Write-Host 'No running Workstation was found.' }
    return
}
if ($active) {
    if ($OpenBrowser -and $active.web) { Start-Process 'http://127.0.0.1:5173/' }
    Write-Host 'Local Workstation is already running.'
    return
}
$engineDir = Join-Path $root 'PythonEngine'
$apiDir = Join-Path $root 'AiMusicWorkstation.Api'
$webDir = Join-Path $root 'AiMusicWorkstation.Web'
$python = Join-Path $engineDir 'venv/Scripts/python.exe'
if (-not (Test-Path -LiteralPath $python)) { throw 'Create the PythonEngine venv first.' }
if ($EngineOnly -and ($UseExistingSupabase -or $CheckDatabase)) {
    throw 'Database options are only available for the full local app.'
}
$previewUrl = 'https://oogttovmbltsdoysfqun.supabase.co'
if ($UseExistingSupabase) {
    $profilePath = Join-Path $env:LOCALAPPDATA 'AiMusicWorkstation/supabase-local.json'
    if (-not (Test-Path -LiteralPath $profilePath)) { throw 'Local Supabase profile not found.' }
    $profile = Get-Content -LiteralPath $profilePath -Raw | ConvertFrom-Json
    if ($profile.url -notmatch '^https://[a-z0-9]+\.supabase\.co/?$' -or
        $profile.key -notmatch '^(sb_publishable_|eyJ)') { throw 'Invalid project URL or public frontend key.' }
    if ($profile.url.TrimEnd('/') -cne $previewUrl) { throw 'Only the isolated Preview profile may be used locally.' }
    $env:VITE_SUPABASE_URL = $previewUrl
    $env:VITE_SUPABASE_ANON_KEY = $profile.key
    $env:Supabase__AuthAuthority = $env:VITE_SUPABASE_URL + '/auth/v1'
    if (-not $env:ConnectionStrings__DefaultConnection) {
        $manifest = [xml](Get-Content -LiteralPath (Join-Path $apiDir 'AiMusicWorkstation.Api.csproj') -Raw)
        $secretId = @($manifest.Project.PropertyGroup.UserSecretsId | Where-Object { $_ })[0]
        if (-not $secretId) { throw 'The gateway has no local .NET User Secrets profile.' }
        $secretPath = Join-Path $env:APPDATA "Microsoft/UserSecrets/$secretId/secrets.json"
        if (-not (Test-Path -LiteralPath $secretPath)) { throw 'No existing local database connection in .NET User Secrets.' }
        $secrets = Get-Content -LiteralPath $secretPath -Raw | ConvertFrom-Json -AsHashtable
        $env:ConnectionStrings__DefaultConnection = $secrets['ConnectionStrings:DefaultConnection']
        Remove-Variable secrets
    }
}
if (-not $EngineOnly) {
    $required = @('ConnectionStrings__DefaultConnection', 'Supabase__AuthAuthority', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY')
    $missing = @($required | Where-Object { -not [Environment]::GetEnvironmentVariable($_) })
    if ($missing.Count) { throw ('Set local/test configuration in this shell first: ' + ($missing -join ', ')) }
    if ($env:VITE_SUPABASE_URL.TrimEnd('/') -cne $previewUrl) { throw 'Only the isolated Preview project may be used locally.' }
    $env:VITE_SUPABASE_URL = $previewUrl
    $authUrl = $env:Supabase__AuthAuthority.TrimEnd('/')
    $expectedAuth = $env:VITE_SUPABASE_URL.TrimEnd('/') + '/auth/v1'
    if ($authUrl -ne $expectedAuth) { throw 'The frontend and gateway must use the same test Supabase project.' }
    $node = (Get-Command node.exe).Source
    $dotnet = (Get-Command dotnet.exe).Source
    $vite = Join-Path $webDir 'node_modules/vite/bin/vite.js'
    if (-not (Test-Path -LiteralPath $vite)) { throw 'Run npm ci in AiMusicWorkstation.Web first.' }
}
$ports = if ($EngineOnly) { @(8000) } else { @(8000, 5082, 5173) }
foreach ($port in $ports) {
    $test = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
    try { $test.Start() } catch { throw "Local port $port is already in use." } finally { $test.Stop() }
}

# 'PORT' would make the gateway override the loopback binding.
Remove-Item Env:PORT -ErrorAction SilentlyContinue
$env:PYTHON_DOTENV_DISABLED = '1'
$env:PYTHONIOENCODING = 'utf-8'
$env:PYTHONUTF8 = '1'
$env:AMW_RUNTIME_ROOT = $runtimePath
$env:AIMW_QUICK_UPLOAD_MAX_MIB = '20'
$env:AMW_DEMUCS_DEVICE = if ($Cpu) { 'cpu' } else { 'cuda' }
$env:AMW_DEMUCS_SEGMENT = '3'
$env:AMW_DEMUCS_SHIFTS = '0'
$env:AMW_LOCAL_ENGINE_ONLY = '1'
$env:ASPNETCORE_URLS = 'http://127.0.0.1:5082'
$env:DOTNET_ENVIRONMENT = 'Production'
$env:ASPNETCORE_ENVIRONMENT = 'Production'
$env:AllowedHosts = '127.0.0.1;localhost'
$env:LocalMode = 'true'
$env:Database__ApplyMigrationsOnStartup = 'false'
$env:PythonEngine__BaseUrl = 'http://127.0.0.1:8000/'
$env:VITE_API_URL = 'http://127.0.0.1:5082'
$logDir = Join-Path $env:AMW_RUNTIME_ROOT 'logs'
[void](New-Item -ItemType Directory -Force -Path $logDir)
$procs = [System.Collections.Generic.List[System.Diagnostics.Process]]::new()
$marker = [guid]::NewGuid().ToString('N')

function Start-LocalService($Exe, $Arguments, $Directory, $Name) {
    $process = Start-Process -FilePath $Exe -ArgumentList $Arguments -WorkingDirectory $Directory -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $logDir "$Name.out.log") -RedirectStandardError (Join-Path $logDir "$Name.err.log")
    $procs.Add($process)
    return $process
}
function Wait-LocalService($Process, $Url, $ExpectedStatus = $null) {
    for ($i=0; $i -lt 80; $i++) {
        if ($Process.HasExited) { throw "Local service exited before it became ready: $Url. See $logDir." }
        try {
            $response = Invoke-RestMethod -Uri $Url -TimeoutSec 2
            if ($null -eq $ExpectedStatus -or $response.status -eq $ExpectedStatus) { return }
        } catch { }
        Start-Sleep -Milliseconds 500
    }
    throw "Readiness check timed out: $Url. See $logDir."
}
try {
    if (-not $EngineOnly) {
        & $dotnet build (Join-Path $apiDir 'AiMusicWorkstation.Api.csproj') -c Release
        if ($LASTEXITCODE -ne 0) { throw 'Gateway build failed.' }
        if ($CheckDatabase) {
            & $dotnet (Join-Path $apiDir 'bin/Release/net10.0/AiMusicWorkstation.Api.dll') --CheckLocalDatabase true
            if ($LASTEXITCODE -ne 0) { throw 'Database connection check failed. No migrations or writes were attempted.' }
        }
    }
    $engine = Start-LocalService $python '-m uvicorn main:app --host 127.0.0.1 --port 8000 --no-access-log' $engineDir 'engine'
    Wait-LocalService $engine 'http://127.0.0.1:8000/health'
    Write-Host 'Python engine ready at http://127.0.0.1:8000.'
    if (-not $EngineOnly) {
        $api = Start-LocalService $dotnet 'bin/Release/net10.0/AiMusicWorkstation.Api.dll' $apiDir 'gateway'
        Wait-LocalService $api 'http://127.0.0.1:5082/api/analysis/health' 'ok'
        $web = Start-LocalService $node 'node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5173 --strictPort' $webDir 'web'
        Wait-LocalService $web 'http://127.0.0.1:5173/'
        Write-Host 'Workstation ready at http://127.0.0.1:5173.'
    }
    if ($Smoke) { return }
    @{
        pid = $PID
        startedUtc = (Get-Process -Id $PID).StartTime.ToUniversalTime().Ticks.ToString()
        marker = $marker
        web = -not $EngineOnly
    } | ConvertTo-Json -Compress | Set-Content -LiteralPath $instancePath -Encoding utf8
    if ($OpenBrowser -and -not $EngineOnly) { Start-Process 'http://127.0.0.1:5173/' }
    Write-Host 'Ctrl+C, or the same script with -Stop, stops the local services.'
    while ($true) {
        if ((Test-Path -LiteralPath $stopPath) -and (Get-Content -LiteralPath $stopPath -Raw) -eq $marker) { break }
        foreach ($process in $procs) {
            if ($process.HasExited) { throw "A local service stopped. See $logDir." }
        }
        Start-Sleep -Seconds 1
    }
} finally {
    for ($i=$procs.Count - 1; $i -ge 0; $i--) {
        $process=$procs[$i]
        if (-not $process.HasExited) {
            try { $process.Kill($true); [void]$process.WaitForExit(3000) } catch { Write-Warning $_ }
        }
        $process.Dispose()
    }
    if ((Get-WorkstationInstance).marker -eq $marker) {
        Remove-Item -LiteralPath $instancePath -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $stopPath -ErrorAction SilentlyContinue
    }
}
