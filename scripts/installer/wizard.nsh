; The installer owns this private plugin directory and waits for the wizard to exit.
Var desktopChoice
Var progressValue
Var progressFile
Var lastProgress
Var verifiedCount
Var previousInstall
Var upgradeTemp
Var savedTmp

Function reportProgress
  ${If} $wizardHandle != ""
  ${AndIf} $progressValue > $lastProgress
    ClearErrors
    FileOpen $progressFile "$PLUGINSDIR\progress.tmp" w
    FileWrite $progressFile "$progressValue"
    FileClose $progressFile
    System::Call 'kernel32::MoveFileExW(w "$PLUGINSDIR\progress.tmp", w "$PLUGINSDIR\progress", i 1) i.r8'
    ${If} $8 != 0
      StrCpy $lastProgress $progressValue
    ${EndIf}
  ${EndIf}
FunctionEnd

Function extractProgress
  Pop $R6 ; processed bytes
  Pop $R7 ; total bytes
  ; Convert to KiB before multiplying to stay within the NSIS 32-bit range.
  IntOp $R6 $R6 >>> 10
  IntOp $R7 $R7 >>> 10
  ${If} $R7 > 0
    IntOp $R6 $R6 * ${EXTRACT_WEIGHT}
    IntOp $R6 $R6 / $R7
    IntOp $progressValue $R6 + 5
    Call reportProgress
  ${EndIf}
FunctionEnd

Function workpaiInit
  File /oname=$PLUGINSDIR\WorkPaiSetup.exe "${WIZARD_EXE}"
  StrCpy $lastProgress 0
  StrCpy $6 "current"
  ${If} ${UAC_IsInnerInstance}
    ${IfNot} ${UAC_IsAdmin}
      SetErrorLevel 0x666666
      Quit
    ${EndIf}
    !insertmacro setInstallModePerAllUsers
  ${ElseIf} $hasPerUserInstallation == "1"
  ${AndIf} $hasPerMachineInstallation == "1"
    ; Prefer the existing user installation when both scopes are registered.
    !insertmacro setInstallModePerUser
  ${EndIf}
  ${If} $installMode == "all"
    ${IfNot} ${UAC_IsAdmin}
      !insertmacro UAC_RunElevated
      ${If} $0 != 0
        SetErrorLevel $0
      ${EndIf}
      Quit
    ${EndIf}
    StrCpy $6 "all"
  ${EndIf}
  ReadRegStr $1 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  StrCpy $previousInstall $1
  !insertmacro GetDParameter $R0
  StrCpy $2 0
  ${If} $R0 != ""
    StrCpy $2 1
  ${ElseIf} $installMode == "CurrentUser"
  ${AndIf} $previousInstall == ""
    StrCpy $INSTDIR "$PROFILE\Programs\${APP_FILENAME}"
  ${EndIf}
  StrCpy $desktopChoice 0
  ${If} $1 != ""
  ${AndIf} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
    StrCpy $desktopChoice 1
  ${EndIf}
  System::Call 'kernel32::GetCurrentProcessId() i.r4'
  FileOpen $3 "$PLUGINSDIR\location.txt" w
  FileWriteUTF16LE $3 "$INSTDIR$\r$\n$1$\r$\n$2$\r$\n$desktopChoice$\r$\n$6$\r$\n"
  FileClose $3
  ${If} ${Silent}
    ClearErrors
    ExecWait '"$PLUGINSDIR\WorkPaiSetup.exe" check $4 ${INSTALL_BYTES} ${MAX_PATH_BASE} ${VERSION}' $5
    IfErrors invalidPath
    StrCmp $5 0 done
    invalidPath:
      SetErrorLevel 1
      Quit
  ${EndIf}
  ${StdUtils.ExecShellWaitEx} $5 $wizardHandle "$PLUGINSDIR\WorkPaiSetup.exe" "open" "show $4 ${INSTALL_BYTES} ${MAX_PATH_BASE} ${VERSION}"
  ${If} $5 != "ok"
    MessageBox MB_ICONSTOP "WorkPai Setup: $5"
    SetErrorLevel 1
    Quit
  ${EndIf}
  ; StdUtils returns a hexadecimal hProc: token. Keep it intact for WaitForProcEx.
  StrCpy $7 $wizardHandle "" 6
  StrCpy $7 "0x$7"
  waitForChoice:
    System::Call 'kernel32::WaitForSingleObject(p r7, i 80) i.r5'
    IfFileExists "$PLUGINSDIR\choice.txt" readChoice
    StrCmp $5 258 waitForChoice
    SetErrorLevel 1
    Quit
  readChoice:
    FileOpen $3 "$PLUGINSDIR\choice.txt" r
    FileReadUTF16LE $3 $2
    FileClose $3
    StrCpy $desktopChoice $2 1
    StrCpy $INSTDIR $2 "" 1
    StrCmp $INSTDIR "" invalidPath
    SetSilent silent
  done:
    ClearErrors
FunctionEnd

; Only the old uninstaller needs a same-volume scratch directory for its rollback files.
Function beginUpgradeTemp
  StrCpy $upgradeTemp ""
  ${If} $wizardHandle != ""
  ${AndIf} $installMode == "CurrentUser"
  ${AndIf} ${FileExists} "$PLUGINSDIR\upgrade-temp.txt"
    FileOpen $progressFile "$PLUGINSDIR\upgrade-temp.txt" r
    FileReadUTF16LE $progressFile $upgradeTemp
    FileClose $progressFile
    ${If} $upgradeTemp != ""
      ReadEnvStr $savedTmp "TMP"
      System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w "$upgradeTemp")'
    ${EndIf}
  ${EndIf}
  ClearErrors
FunctionEnd

Function endUpgradeTemp
  ${If} $upgradeTemp != ""
    ${If} $savedTmp == ""
      System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", p 0)'
    ${Else}
      System::Call 'kernel32::SetEnvironmentVariableW(w "TMP", w "$savedTmp")'
    ${EndIf}
  ${EndIf}
  ClearErrors
FunctionEnd

Function workpaiFinish
  ${If} $wizardHandle != ""
    StrCpy $progressValue 100
    StrCpy $7 0
    retryFinish:
      Call reportProgress
      IntOp $7 $7 + 1
      ${If} $lastProgress != 100
        IntCmp $7 20 failedFinish
        Sleep 50
        Goto retryFinish
        failedFinish:
        SetErrorLevel 1
        Quit
      ${EndIf}
    ${StdUtils.WaitForProcEx} $0 $wizardHandle
    ${If} ${FileExists} "$PLUGINSDIR\open"
      Call StartApp
    ${EndIf}
  ${EndIf}
FunctionEnd
