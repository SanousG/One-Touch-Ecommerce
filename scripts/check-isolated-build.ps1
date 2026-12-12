param([Parameter(Mandatory = $true)][string]$NodeExe)

$ErrorActionPreference = 'Stop'
$node = (Get-Item -LiteralPath $NodeExe).FullName
if ((& $node --version) -notmatch '^v26\.') { throw 'Se requiere Node 26.x.' }
$root = Split-Path -Parent $PSScriptRoot
$locks = @()
$hashes = @{}

function Invoke-IsolatedNode([string]$Arguments) {
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $node
    $start.Arguments = $Arguments
    $start.WorkingDirectory = $root
    $start.UseShellExecute = $false
    $start.EnvironmentVariables.Clear()
    foreach ($variable in @('SystemRoot', 'WINDIR', 'TEMP', 'TMP')) {
        if ([Environment]::GetEnvironmentVariable($variable)) {
            $start.EnvironmentVariables[$variable] = [Environment]::GetEnvironmentVariable($variable)
        }
    }
    $start.EnvironmentVariables['PATH'] = "$(Split-Path -Parent $node);$env:SystemRoot\System32"
    $start.EnvironmentVariables['ECOMMERCE_OFFLINE_BUILD'] = '1'
    $start.EnvironmentVariables['NEXT_TELEMETRY_DISABLED'] = '1'
    $start.EnvironmentVariables['CHECKPOINT_DISABLE'] = '1'
    # Deny network access; the preload only permits child processes using this Node and these permissions.
    $start.EnvironmentVariables['NODE_OPTIONS'] = '--permission --allow-addons --allow-worker --allow-child-process --allow-fs-read=* --allow-fs-write=* --require=./scripts/isolated-build-child.cjs'
    $process = [System.Diagnostics.Process]::Start($start)
    try {
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw "Node terminó con código $($process.ExitCode)." }
    } finally {
        $process.Dispose()
    }
}

try {
    foreach ($file in Get-ChildItem -LiteralPath $root -Force -File -Filter '.env*') {
        if ($file.Name -eq '.env.example') { continue }
        $lock = [IO.File]::Open($file.FullName, 'Open', 'Read', 'None')
        $locks += $lock
        $hashes[$file.FullName] = (Get-FileHash -InputStream $lock -Algorithm SHA256).Hash
    }
    Invoke-IsolatedNode 'node_modules/next/dist/bin/next build --webpack'
    Invoke-IsolatedNode '--test test/meta-artifact.test.mjs'
} finally {
    foreach ($lock in $locks) { $lock.Dispose() }
    foreach ($file in $hashes.Keys) {
        if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hashes[$file]) {
            throw 'Cambió la huella de un archivo de entorno.'
        }
    }
}
