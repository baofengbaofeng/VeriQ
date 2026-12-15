$ErrorActionPreference = 'Stop'
$name = 'VeriQ-Agent-' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$task = Get-ScheduledTask -TaskName $name -TaskPath '\'
if ($task.Description -ne 'VeriQ session agent') { throw 'Unmanaged task' }
if ($task.State -in @('Running','Queued')) { throw 'Drain tasks and stop the Agent in VeriQ first' }
Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false
