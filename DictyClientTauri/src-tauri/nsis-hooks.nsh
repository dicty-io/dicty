; Up to 1.1.18, uninstalling Dicty also deleted the user's history, settings and
; downloaded models. The installer page for an existing installation suggests
; "Uninstall before installing", so running a newer installer by hand would wipe them.
; For those versions this skips the page and updates in place, with the same options
; as the Update button in the app.
!define DICTY_LAST_WIPING_VERSION "1.1.18"
!define MUI_CUSTOMFUNCTION_GUIINIT DictyKeepUserData

Function DictyKeepUserData
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATE" $1
  ${IfNot} ${Errors}
    Return
  ${EndIf}
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Dicty" "DisplayVersion"
  ${If} $0 == ""
    Return
  ${EndIf}
  ${VersionCompare} "$0" "${DICTY_LAST_WIPING_VERSION}" $1
  ${If} $1 = 1
    Return
  ${EndIf}
  MessageBox MB_OKCANCEL|MB_ICONINFORMATION "Dicty $0 is installed and will be updated.$\r$\n$\r$\nYour history, settings and downloaded models are kept. Dicty closes during the update and opens again afterwards." IDOK update
  Quit
  update:
  Exec '"$EXEPATH" /P /R /UPDATE'
  Quit
FunctionEnd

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
