; Upgrade and uninstall must not let the installer framework force-close active product processes by default; abort
; explicitly when any role is still running in the current account or another session. The data directory lives outside
; the program and is kept by default; the user must return to the UI to perform a real stop and recover unknown
; quarantines before retrying.
!macro veriqRequireStopped
    nsProcess::_FindProcess "veriq.exe"
    Pop $R0
    ${If} $R0 != 603
        MessageBox MB_OK|MB_ICONSTOP \
            "Stop VeriQ UI and Agent before installation or removal; process status must be confirmed."
        Abort
    ${EndIf}
    nsProcess::_FindProcess "veriq_agent.exe"
    Pop $R0
    ${If} $R0 != 603
        MessageBox MB_OK|MB_ICONSTOP "Stop VeriQ Agent before installation or removal."
        Abort
    ${EndIf}
    nsProcess::_FindProcess "veriq_runner.exe"
    Pop $R0
    ${If} $R0 != 603
        MessageBox MB_OK|MB_ICONSTOP "VeriQ execution is active or unconfirmed. Recover and stop it first."
        Abort
    ${EndIf}
    nsProcess::_FindProcess "veriq_cli.exe"
    Pop $R0
    ${If} $R0 != 603
        MessageBox MB_OK|MB_ICONSTOP "Stop VeriQ CLI before installation or removal."
        Abort
    ${EndIf}
    nsProcess::_Unload
!macroend

!macro customInit
    !insertmacro veriqRequireStopped
!macroend
!macro customUnInit
    !insertmacro veriqRequireStopped
!macroend
!macro customCheckAppRunning
    !insertmacro veriqRequireStopped
!macroend
