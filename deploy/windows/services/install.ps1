# Run as the enrolled interactive user. No password or device token is stored.
[CmdletBinding()]
param([Parameter(Mandatory)][string] $Root)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'VeriQ-Agent-' + $identity.User.Value
$dir = Join-Path $Root 'current'
$program = Join-Path $dir 'bin\veriq-agent.exe'
$launcher = Join-Path $dir 'deploy\windows\services\launch.ps1'
foreach ($path in @($program, $launcher)) {
    if (-not [IO.Path]::IsPathRooted($path) -or -not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw 'Invalid installation'
    }
}
$values = @($launcher, $env:VERIQ_PROFILE, $env:VERIQ_SERVER, $env:VERIQ_DEVICE, $env:VERIQ_WORKSPACE, $env:VERIQ_USER)
foreach ($value in $values) {
    if ([string]::IsNullOrWhiteSpace($value) -or $value -match '["%\r\n]' -or $value.EndsWith('\')) {
        throw 'Missing or invalid VeriQ parameter'
    }
}
if ($env:VERIQ_SERVER -notmatch '^https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?$') { throw 'HTTPS origin required' }
if (-not [IO.Path]::IsPathRooted($env:VERIQ_PROFILE) -or `
    -not (Test-Path -LiteralPath $env:VERIQ_PROFILE -PathType Container)) {
    throw 'Invalid profile'
}
foreach ($value in @($env:VERIQ_DEVICE, $env:VERIQ_WORKSPACE)) {
    if ([guid]::ParseExact($value, 'D').ToString() -cne $value) { throw 'Non-canonical UUID' }
}
$arguments = '-NoProfile -NonInteractive -File "' + ($values -join '" "') + '"'
$action = New-ScheduledTaskAction -Execute (Join-Path $PSHOME 'powershell.exe') -Argument $arguments
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings `
    -Principal $principal -Description 'VeriQ session agent' | Out-Null
Start-ScheduledTask -TaskName $name
