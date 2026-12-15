param([string]$ProfileDir, [string]$Server, [guid]$Device, [guid]$Workspace, [string]$Actor)
$ErrorActionPreference = 'Stop'
Get-ChildItem Env:VERIQ_* | Remove-Item
$env:VERIQ_PROFILE = $ProfileDir
$env:VERIQ_SERVER = $Server
$env:VERIQ_DEVICE = $Device.ToString()
$env:VERIQ_WORKSPACE = $Workspace.ToString()
$env:VERIQ_USER = $Actor
$env:VERIQ_CREDENTIAL_TARGET = 'VeriQ/' + $env:VERIQ_DEVICE
& (Join-Path $PSScriptRoot '..\..\..\bin\veriq-agent.exe')
exit $LASTEXITCODE
