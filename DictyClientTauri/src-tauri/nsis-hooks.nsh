!macro NSIS_HOOK_PREINSTALL
  DetailPrint "Terminating existing Dicty processes..."
  nsExec::Exec 'taskkill /F /IM dicty_engine.exe /T'
  nsExec::Exec 'taskkill /F /IM Dicty.exe /T'
  nsExec::Exec 'taskkill /F /IM dicty-client-tauri.exe /T'
  Sleep 1000

  ; The installer writes over the old engine but leaves the files that the new one no
  ; longer has. Only _internal goes: next to it the engine keeps its .env. A file that is
  ; in use stays, and the new files are written all the same.
  ${If} $INSTDIR != ""
  ${AndIf} ${FileExists} "$INSTDIR\resources\dicty_engine\dicty_engine.exe"
    DetailPrint "Removing the old engine's program files..."
    RMDir /r "$INSTDIR\resources\dicty_engine\_internal"
    ClearErrors
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "Registering dicty:// URL protocol handler..."
  WriteRegStr HKCU "Software\Classes\dicty" "" "URL:Dicty Protocol"
  WriteRegStr HKCU "Software\Classes\dicty" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\dicty\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "Terminating existing Dicty processes..."
  nsExec::Exec 'taskkill /F /IM dicty_engine.exe /T'
  nsExec::Exec 'taskkill /F /IM Dicty.exe /T'
  nsExec::Exec 'taskkill /F /IM dicty-client-tauri.exe /T'
  Sleep 1000
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; An update runs the old uninstaller too. It must keep what the user has set up.
  ${If} $UpdateMode <> 1
    DetailPrint "Removing the dicty:// protocol and the startup entry..."
    DeleteRegKey HKCU "Software\Classes\dicty"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Dicty"
  ${EndIf}

  ; History, settings and downloaded models only go when the user ticks
  ; "Delete the application data" in the uninstaller.
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    DetailPrint "Removing Dicty user data and webview cache..."
    RMDir /r "$LOCALAPPDATA\com.dicty.desktop"
    RMDir /r "$APPDATA\Dicty"
    RMDir /r "$PROFILE\.dicty"
  ${EndIf}
!macroend
