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

; Interactive and passive installs: .onGUIInit runs after Tauri's .onInit has set its
; default and before the first page, so the directory page shows the Programs folder
; and a folder the user then picks on that page is kept as chosen.
!define MUI_CUSTOMFUNCTION_GUIINIT NimbusGuiInit
Function NimbusGuiInit
  !insertmacro NIMBUS_MOVE_OFF_DATA_ROOT
FunctionEnd

; Silent installs (/S) never run .onGUIInit. This hook runs before any file is copied
; and before the registry records $INSTDIR; Tauri has already called SetOutPath, so
; set it again on the corrected folder.
!macro NSIS_HOOK_PREINSTALL
  ${If} ${Silent}
    !insertmacro NIMBUS_MOVE_OFF_DATA_ROOT
    SetOutPath $INSTDIR
  ${EndIf}
!macroend

; An uninstall forgets the first launch, so a reinstall turns start-at-login on again (Tauri's
; uninstaller has just removed the login item). The marker is the app's
; app_config_dir()\desktop-first-run (src/autostart.rs), and app_config_dir on Windows is
; %APPDATA%\<identifier> (tauri.conf.json). A reinstall, or a manual upgrade through the
; installer (its "uninstall before installing" page runs this uninstaller without /UPDATE),
; counts as an uninstall: Tauri removes the login item and this resets start-at-login to on at
; the next launch, undoing an owner's "off". Only a /UPDATE run (the self-updater, slice 4)
; keeps the marker and the login item, so the owner's choice survives only that.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    SetShellVarContext current
    Delete "$APPDATA\dev.nimbus.desktop\desktop-first-run"
  ${EndIf}
!macroend
