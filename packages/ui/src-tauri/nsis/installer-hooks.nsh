; Nimbus desktop NSIS installer hooks (Phase 9), wired by
; bundle.windows.nsis.installerHooks in tauri.windows.conf.json.
;
; Tauri's per-user default install folder is $LOCALAPPDATA\${PRODUCTNAME}, which for
; Nimbus is %LOCALAPPDATA%\Nimbus: the gateway's DATA root (index, logs, extensions,
; sandbox; packages/gateway/src/platform/paths.ts). Every sandboxed Bun child gets
; read access to the gateway executable's folder (exec/exec-runtimes.ts), so an app
; installed there would hand every confined child the whole data root. The app
; installs to %LOCALAPPDATA%\Programs\Nimbus instead, beside the headless MSI's
; %LOCALAPPDATA%\Programs\Nimbus\bin.
;
; Tauri's template !includes this file at top level, before PRODUCTNAME is defined
; and before MUI_LANGUAGE, so the folder names are spelled out and the GUI hook is
; registered through MUI_CUSTOMFUNCTION_GUIINIT.

!include LogicLib.nsh

!define NIMBUS_DATA_ROOT "$LOCALAPPDATA\Nimbus"
!define NIMBUS_INSTALL_DIR "$LOCALAPPDATA\Programs\Nimbus"

; Replace the data-root default (Tauri's .onInit default, or a location restored from
; an earlier build's registry entry) with the Programs folder.
!macro NIMBUS_MOVE_OFF_DATA_ROOT
  ${If} $INSTDIR == "${NIMBUS_DATA_ROOT}"
  ${OrIf} $INSTDIR == "${NIMBUS_DATA_ROOT}\"
    StrCpy $INSTDIR "${NIMBUS_INSTALL_DIR}"
  ${EndIf}
!macroend

; The folder of this file, resolved where it is !included: the install helper
; (nimbus-install-helper.ps1, Phase 9 slice 3b) sits beside it.
!define NIMBUS_HOOKS_DIR "${__FILEDIR__}"

; Run the install helper SCRIPT for PHASE and stop the installer unless it exits 0 (PreUninstall
; instead asks whether to go on; see below).
; Contract (the helper's header): exit 0 = done; exit 3 = refused, its one stdout line is
; the message; any other exit = failed, its one stdout line is the reason, and the log is
; $TEMP\nimbus-desktop-install.log. The message is read from nsExec's output (no file).
; The installer is 32-bit, so $SYSDIR is SysWOW64; a 32-bit PowerShell cannot read the
; paths of 64-bit processes, which the helper's stop step needs, hence Sysnative.
; -InstDir is last and has no trailing "\", which would escape its closing quote; a drive
; root goes as X:\. (X: alone is drive-relative). A helper still running after 15 minutes
; makes nsExec return "timeout": its own failure box, which says the helper may still run.
!macro NIMBUS_EXEC_HELPER SCRIPT PHASE EXTRA
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  StrCpy $R3 $INSTDIR
  StrCpy $R0 $R3 1 -1
  ${If} $R0 == "\"
    StrCpy $R3 $R3 -1
  ${EndIf}
  StrLen $R0 $R3
  StrCpy $R2 $R3 1 1
  ${If} $R0 = 2
  ${AndIf} $R2 == ":"
    StrCpy $R3 "$R3\."
  ${EndIf}
  ${If} ${RunningX64}
    StrCpy $R2 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${Else}
    StrCpy $R2 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${EndIf}
  DetailPrint "Nimbus install helper: ${PHASE}"
  nsExec::ExecToStack /TIMEOUT=900000 '"$R2" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${SCRIPT}" -Phase ${PHASE} ${EXTRA} -InstallerVersion "${VERSION}" -InstDir "$R3"'
  Pop $R0
  Pop $R1
  ; Drop the trailing line break, then keep the last line (PowerShell's own errors, if
  ; any, would come before the helper's message).
  ${Do}
    StrCpy $R2 $R1 1 -1
    ${If} $R2 == "$\r"
    ${OrIf} $R2 == "$\n"
      StrCpy $R1 $R1 -1
    ${Else}
      ${ExitDo}
    ${EndIf}
  ${Loop}
  StrLen $R3 $R1
  ${DoWhile} $R3 > 0
    IntOp $R3 $R3 - 1
    StrCpy $R2 $R1 1 $R3
    ${If} $R2 == "$\n"
      IntOp $R3 $R3 + 1
      StrCpy $R1 $R1 "" $R3
      ${ExitDo}
    ${EndIf}
  ${Loop}
  ${If} $R1 == ""
    StrCpy $R1 "the install helper exited with $R0 and no message"
  ${EndIf}
  !if "${PHASE}" == "PreUninstall"
    ; Uninstall never locks the owner out. A Group Policy execution policy (AllSigned,
    ; RemoteSigned) overrides -ExecutionPolicy Bypass, and Constrained Language Mode
    ; (WDAC, AppLocker) blocks the helper's .NET and COM calls; either fails the helper
    ; on every run. So any failure (an exit code other than 0, nsExec's "error", or its
    ; "timeout") asks whether to uninstall anyway. A silent run answers No and stays
    ; fail-closed.
    ${If} $R0 != "0"
      ${If} $R0 == "timeout"
        StrCpy $R1 "the install helper timed out after 15 minutes and may still be running"
      ${EndIf}
      ${If} ${Cmd} `MessageBox MB_YESNO|MB_ICONEXCLAMATION "Nimbus could not stop cleanly before uninstalling: $R1. Log: $TEMP\nimbus-desktop-install.log$\r$\n$\r$\nContinue uninstalling anyway?" /SD IDNO IDYES`
        DetailPrint "Nimbus install helper failed ($R0); uninstalling anyway, as the owner chose"
      ${Else}
        SetErrorLevel 2
        Abort
      ${EndIf}
    ${EndIf}
  !else
    ; nsExec gave up waiting; the helper (or the msiexec it started) may still be running.
    ${If} $R0 == "timeout"
      MessageBox MB_ICONSTOP "Nimbus setup timed out after 15 minutes; the install helper may still be running. Log: $TEMP\nimbus-desktop-install.log" /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}
    ${If} $R0 == "3"
      MessageBox MB_ICONSTOP "$R1" /SD IDOK
      SetErrorLevel 3
      Abort
    ${ElseIf} $R0 != "0"
      MessageBox MB_ICONSTOP "Nimbus setup could not prepare this computer: $R1. Log: $TEMP\nimbus-desktop-install.log" /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}
  !endif
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; The install hooks run a copy extracted from the installer itself: the helper and the lib of
; pure functions it dot-sources from its own folder.
!macro NIMBUS_RUN_BUNDLED_HELPER PHASE EXTRA
  InitPluginsDir
  File "/oname=$PLUGINSDIR\nimbus-install-helper.ps1" "${NIMBUS_HOOKS_DIR}\nimbus-install-helper.ps1"
  File "/oname=$PLUGINSDIR\nimbus-install-helper-lib.ps1" "${NIMBUS_HOOKS_DIR}\nimbus-install-helper-lib.ps1"
  !insertmacro NIMBUS_EXEC_HELPER "$PLUGINSDIR\nimbus-install-helper.ps1" ${PHASE} "${EXTRA}"
!macroend

; Interactive and passive installs: .onGUIInit runs after Tauri's .onInit has set its
; default and before the first page, so the directory page shows the Programs folder
; and a folder the user then picks on that page is kept as chosen.
;
; It first refuses a desktop downgrade. Tauri's ALLOWDOWNGRADES check is off (slice 4c-2b: the
; app's rollback runs the previous release's installer), and its GUI reinstall page would run
; the newer install's uninstaller before any install hook. The one downgrade let through is the
; app's own rollback, which passes /UPDATE (no reinstall page, no uninstaller) and
; /NIMBUSROLLBACK; the PreInstall helper then refuses it unless update-state.json names this
; very move, and refuses every other downgrade in every mode, silent included. This function
; is compiled here, before ${VERSION} and the Tauri plugin exist, so the installer's version
; is its own file version (VIProductVersion, set from ${VERSION}). A prerelease tag on the installed version is ignored: equal cores are
; allowed either way. .onGUIInit never runs silent, so the ${Silent} test only states that.
!define MUI_CUSTOMFUNCTION_GUIINIT NimbusGuiInit
Function NimbusGuiInit
  ${IfNot} ${Silent}
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Nimbus" "DisplayVersion"
    ClearErrors
    ${GetFileVersion} "$EXEPATH" $0
    ${If} $1 != ""
    ${AndIfNot} ${Errors}
    ${AndIf} $0 != ""
      ; The installed core: everything before the first "-".
      StrCpy $2 0
      ${Do}
        StrCpy $3 $1 1 $2
        ${If} $3 == ""
        ${OrIf} $3 == "-"
          ${ExitDo}
        ${EndIf}
        IntOp $2 $2 + 1
      ${Loop}
      StrCpy $2 $1 $2
      ${VersionCompare} $2 $0 $3
      ${If} $3 = 1
        ; Testing ${Errors} clears the flag, so the outcome goes in $5.
        StrCpy $5 "refuse"
        ${GetParameters} $3
        ClearErrors
        ${GetOptions} $3 "/NIMBUSROLLBACK" $4
        ${IfNot} ${Errors}
          ${GetOptions} $3 "/UPDATE" $4
          ${IfNot} ${Errors}
            StrCpy $5 "rollback"
          ${EndIf}
        ${EndIf}
        ${If} $5 == "refuse"
          ; Shown as x.y.z: drop the file version's build field.
          StrLen $2 $0
          ${Do}
            IntOp $2 $2 - 1
            StrCpy $3 $0 1 $2
            ${If} $3 == "."
            ${OrIf} $2 <= 0
              ${ExitDo}
            ${EndIf}
          ${Loop}
          ${If} $2 > 0
            StrCpy $0 $0 $2
          ${EndIf}
          MessageBox MB_ICONSTOP "A newer Nimbus ($1) is installed. This installer is $0; install Nimbus $1 or newer instead." /SD IDOK
          SetErrorLevel 3
          Quit
        ${EndIf}
      ${EndIf}
    ${EndIf}
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
  !insertmacro NIMBUS_MOVE_OFF_DATA_ROOT
FunctionEnd

; Silent installs (/S) never run .onGUIInit. This hook runs before any file is copied
; and before the registry records $INSTDIR; Tauri has already called SetOutPath, so
; set it again on the corrected folder. Then the helper stops anything running from the
; install folders, refuses a desktop downgrade that is not the app's own rollback (slice 4c-2b:
; /NIMBUSROLLBACK becomes -Rollback, and the helper checks it against update-state.json) and a
; headless downgrade, and removes the headless install. NIMBUS_EXEC_HELPER uses only $R0-$R3.
!macro NSIS_HOOK_PREINSTALL
  ${If} ${Silent}
    !insertmacro NIMBUS_MOVE_OFF_DATA_ROOT
    SetOutPath $INSTDIR
  ${EndIf}
  Push $R4
  Push $R5
  StrCpy $R5 ""
  ${GetParameters} $R4
  ClearErrors
  ${GetOptions} $R4 "/NIMBUSROLLBACK" $R4
  ${IfNot} ${Errors}
    StrCpy $R5 "-Rollback"
  ${EndIf}
  !insertmacro NIMBUS_RUN_BUNDLED_HELPER PreInstall "$R5"
  Pop $R5
  Pop $R4
!macroend

; After the files are in place: the helper puts $INSTDIR on the user PATH.
!macro NSIS_HOOK_POSTINSTALL
  !insertmacro NIMBUS_RUN_BUNDLED_HELPER PostInstall ""
!macroend

; NSIS forbids File in an uninstaller, so this runs the copies of the helper and its lib installed
; as bundle resources (Tauri deletes them after this hook). A 3a-era install has neither: skip, and
; skip the same way if either file is missing. The helper always stops the app and gateway; outside
; an update it also takes $INSTDIR off the user PATH. The -Update arm is reached only by a manual
; `uninstall.exe /UPDATE`: in this Tauri template an /UPDATE install never runs the old uninstaller
; (installer.nsi, PageLeaveReinstall: "In update mode, always proceeds without uninstalling").
!macro NSIS_HOOK_PREUNINSTALL
  ${If} ${FileExists} "$INSTDIR\nimbus-install-helper.ps1"
  ${AndIf} ${FileExists} "$INSTDIR\nimbus-install-helper-lib.ps1"
    ${If} $UpdateMode = 1
      !insertmacro NIMBUS_EXEC_HELPER "$INSTDIR\nimbus-install-helper.ps1" PreUninstall "-Update"
    ${Else}
      !insertmacro NIMBUS_EXEC_HELPER "$INSTDIR\nimbus-install-helper.ps1" PreUninstall ""
    ${EndIf}
  ${Else}
    DetailPrint "Nimbus install helper or its lib not found in $INSTDIR; skipping PreUninstall"
  ${EndIf}
!macroend

; An uninstall forgets the first launch, so a reinstall turns start-at-login on again (Tauri's
; uninstaller has just removed the login item). The marker is the app's
; app_config_dir()\desktop-first-run (src/autostart.rs), and app_config_dir on Windows is
; %APPDATA%\<identifier> (tauri.conf.json). A reinstall, or a manual upgrade through the
; installer (its "uninstall before installing" page runs this uninstaller without /UPDATE),
; counts as an uninstall: Tauri removes the login item and this resets start-at-login to on at
; the next launch, undoing an owner's "off". Only an uninstaller run with /UPDATE keeps the marker
; and the login item, and only a manual `uninstall.exe /UPDATE` is one: an /UPDATE install (the
; self-updater, slice 4) never runs the old uninstaller in this Tauri template (installer.nsi,
; PageLeaveReinstall), so the marker and the login item are simply left as they are.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    SetShellVarContext current
    Delete "$APPDATA\dev.nimbus.desktop\desktop-first-run"
  ${EndIf}
!macroend
