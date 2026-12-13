; Senderban's hooks into the electron-builder NSIS template (26.18.0 picks build/installer.nsh up by itself: NsisTarget getResource).
;
; Uninstall: remove the "start at login" value that app.setLoginItemSettings wrote (HKCU Run, named after the AppUserModelID).
; Left behind, Windows kept a path that no longer exists, and a later install came back with the old choice (measured 2026-11-22,
; .task/stability-0-3-3.md S10). StartupApproved holds the person's Task Manager switch for the same name; it goes with it.
; Not on an update: the new installer runs the old uninstaller with --updated, and the person's choice must survive that.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.senderban.desktop"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "com.senderban.desktop"
  ${endIf}
!macroend
