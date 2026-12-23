!include nsDialogs.nsh
Var SelectedScope
Var WithMCP
Var WithPath
Var Associate
Var Defaults
Var McpBox
Var PathBox
Var AssociationBox
Var DefaultsBox
Var DefaultHint
Var Personal
Var Shared
Var UserLabel
Var UserDir
Var SharedDir
Var FolderBox
Var HeadingFont
Var BodyFont
Var Summary
Var FileSummary

!macro Text id en zh
  LangString ${id} 1033 "${en}"
  LangString ${id} 2052 "${zh}"
!macroend
!insertmacro Text ScopeTitle "Who can use draw.io Tauri?" "谁可以使用 draw.io Tauri？"
!insertmacro Text ScopeHint "Choose the installation scope." "选择安装范围"
!insertmacro Text PersonalText "Only me ($UserLabel)    Recommended" "仅为我安装（$UserLabel）    推荐"
!insertmacro Text PersonalHint "Use the default folder." "使用默认路径，无需选择文件夹。"
!insertmacro Text SharedText "All users    Administrator required" "为所有用户安装    需要管理员权限"
!insertmacro Text SharedHint "Choose a folder after selecting components." "所有账户均可使用，稍后可选择安装位置。"
!insertmacro Text InstalledTitle "draw.io Tauri ${VERSION} is installed" "已安装 draw.io Tauri ${VERSION}"
!insertmacro Text InstalledHint "Choose what to do with the installed version." "当前安装包与已安装的应用版本号相同。请选择要执行的操作。"
!insertmacro Text RepairText "Reinstall or change components" "重新安装或更改组件"
!insertmacro Text RepairHint "Reinstall the editor and choose components and file associations." "用此安装包重新安装应用。下一步可以添加或移除 AI 绘图支持、命令行工具，也可以修改文件关联。"
!insertmacro Text RemoveText "Uninstall draw.io Tauri" "卸载 draw.io Tauri"
!insertmacro Text RemoveHint "Continue to the uninstaller." "从电脑中移除应用。下一步将进入卸载流程。"
!insertmacro Text OptionsTitle "Choose installation options" "选择安装选项"
!insertmacro Text OptionsHint "For drawing only, keep the default options." "桌面编辑器会自动安装。只用来画图，保留默认选项即可。"
!insertmacro Text SharedOptions "These components will be available to all users." "为所有用户安装。以下扩展功能可供这台电脑上的所有账户使用。"
!insertmacro Text FilesTitle "File associations" "文件关联"
!insertmacro Text ExtrasTitle "Optional tools" "扩展功能"
!insertmacro Text AssocText "Show draw.io Tauri in Open with" "在“打开方式”中显示 draw.io Tauri"
!insertmacro Text AssocHint "Right-click a .drawio file to choose this app." "右键点击 .drawio 文件时可以选择本应用。"
!insertmacro Text DefaultText "Make this the default app for .drawio files" "设为 .drawio 文件的默认打开程序"
!insertmacro Text DefaultInfo "Confirm the change in Windows Settings after setup." "安装完成后，在 Windows 设置中确认更改。"
!insertmacro Text McpText "Let AI clients edit diagrams (MCP)" "允许 AI 客户端操作图纸（MCP）"
!insertmacro Text McpHint "Install a local server for clients such as Magpie." "安装本地 MCP 服务，供 Magpie 等客户端配置连接后使用。"
!insertmacro Text McpSize "About ${MCP_MB} MB" "约增加 ${MCP_MB} MB"
!insertmacro Text PathText "Use draw.io Tauri in a terminal" "在终端中使用 draw.io Tauri（命令行）"
!insertmacro Text PathHint "Run drawio-tauri from any folder to batch export diagrams." "可在任意目录运行 drawio-tauri 命令，批量导出或转换图纸。"
!insertmacro Text SharedPathHint "Add drawio-tauri to the system PATH for all users." "将命令行工具加入系统 PATH，所有用户均可在终端中批量导出图纸。"
!insertmacro Text FolderTitle "Choose install location" "选择安装位置"
!insertmacro Text FolderHint "Enter a path or browse for a folder." "直接输入安装路径，或点击“浏览”选择文件夹。"
!insertmacro Text FolderText "Installation folder" "安装路径"
!insertmacro Text BrowseText "Browse..." "浏览…"
!insertmacro Text ResetText "Restore default folder" "恢复默认路径"
!insertmacro Text SummaryTitle "Installation summary" "安装内容"
!insertmacro Text AllText "Scope      All users" "安装范围     所有用户"
!insertmacro Text EditorText "Components      Desktop editor" "安装组件     桌面编辑器"
!insertmacro Text NoAssoc "No file association" "不添加文件关联"
!insertmacro Text OpenWith "Add to Open with for .drawio files" "添加到 .drawio 文件的打开方式"
!insertmacro Text InvalidFolder "Choose an absolute path below a drive or share root." "请选择有效的安装文件夹，不能使用磁盘根目录。"
!insertmacro Text IntegrationError "Could not update PATH or file associations. Check the installation details." "无法更新 PATH 或文件关联。请查看安装详情。"

Function BeginChoices
  nsDialogs::Create 1018
  Pop $0
  ${If} $BodyFont == ""
    StrCpy $0 "Segoe UI"
    ${If} $LANGUAGE == 2052
      StrCpy $0 "Microsoft YaHei UI"
    ${EndIf}
    CreateFont $HeadingFont "$0" 9 600
    CreateFont $BodyFont "$0" 9 400
  ${EndIf}
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^NextBtn)"
FunctionEnd

!macro Line x y w h text
  ${NSD_CreateLabel} ${x} ${y} ${w} ${h} "${text}"
  Pop $0
  SendMessage $0 ${WM_SETFONT} $BodyFont 1
  SetCtlColors $0 555C66 transparent
!macroend
!macro Heading y text
  !insertmacro Line 0 ${y} 100% 12u "${text}"
  SendMessage $0 ${WM_SETFONT} $HeadingFont 1
  SetCtlColors $0 235779 transparent
!macroend
!macro ChoiceButton type var x y w text
  ${NSD_Create${type}} ${x} ${y} ${w} 13u "${text}"
  Pop $${var}
  SendMessage $${var} ${WM_SETFONT} $HeadingFont 1
!macroend

Function ScopePage
  Call SkipIfPassive
  !insertmacro MUI_HEADER_TEXT "$(ScopeTitle)" "$(ScopeHint)"
  Call BeginChoices
  ReadEnvStr $UserLabel USERNAME
  SetShellVarContext current
  StrCpy $UserDir "$LOCALAPPDATA\${PRODUCTNAME}"
  StrCpy $SharedDir "$PROGRAMFILES64\${PRODUCTNAME}"
  ${If} $MultiUser.InstallMode == "AllUsers"
    SetShellVarContext all
  ${EndIf}
  !insertmacro ChoiceButton RadioButton Personal 4u 9u -4u "$(PersonalText)"
  !insertmacro Line 17u 25u -17u 12u "$(PersonalHint)"
  ${NSD_OnClick} $0 SelectPersonal
  !insertmacro Line 17u 38u -17u 21u "$UserDir"
  ${NSD_OnClick} $0 SelectPersonal
  !insertmacro ChoiceButton RadioButton Shared 4u 68u -4u "$(SharedText)"
  !insertmacro Line 17u 84u -17u 12u "$(SharedHint)"
  ${NSD_OnClick} $0 SelectShared
  !insertmacro Line 17u 97u -17u 21u "$SharedDir"
  ${NSD_OnClick} $0 SelectShared
  ${If} $MultiUser.Privileges != "Admin"
  ${AndIf} $MultiUser.Privileges != "Power"
    EnableWindow $Shared 0
  ${EndIf}
  ${If} $MultiUser.InstallMode == "AllUsers"
    ${NSD_Check} $Shared
  ${Else}
    ${NSD_Check} $Personal
  ${EndIf}
  nsDialogs::Show
FunctionEnd

Function SelectPersonal
  Pop $0
  SendMessage $Personal ${BM_CLICK} 0 0
FunctionEnd

Function SelectShared
  Pop $0
  ${If} $MultiUser.Privileges == "Admin"
  ${OrIf} $MultiUser.Privileges == "Power"
    SendMessage $Shared ${BM_CLICK} 0 0
  ${EndIf}
FunctionEnd

Function ScopeLeave
  ${NSD_GetState} $Shared $0
  ${If} $0 == 1
    Call MultiUser.InstallMode.AllUsers
  ${Else}
    Call MultiUser.InstallMode.CurrentUser
  ${EndIf}
  Call LoadOptions
FunctionEnd

Function MaintenancePage
  Call LoadOptions
  StrCpy $WixUninstallKey ""
  Call FindWixInstall
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ReadRegStr $1 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $WixSearchResult != ""
  ${OrIf} $0 != "${VERSION}"
  ${OrIf} $1 == ""
  ${OrIf} $PassiveMode == 1
    Call PageReinstall
    Return
  ${EndIf}
  StrCpy $VersionCompareResult 0
  !insertmacro MUI_HEADER_TEXT "$(InstalledTitle)" "$(InstalledHint)"
  Call BeginChoices
  !insertmacro ChoiceButton RadioButton ReinstallFirstOption 3u 9u -3u "$(RepairText)"
  !insertmacro Line 16u 25u -16u 30u "$(RepairHint)"
  !insertmacro ChoiceButton RadioButton ReinstallSecondOption 3u 67u -3u "$(RemoveText)"
  !insertmacro Line 16u 83u -16u 24u "$(RemoveHint)"
  ${NSD_Check} $ReinstallFirstOption
  nsDialogs::Show
FunctionEnd
!macro Choice key variable default
  ReadRegStr $${variable} SHCTX "${UNINSTKEY}" "${key}"
  ${If} $${variable} == ""
    StrCpy $${variable} ${default}
  ${EndIf}
  ${GetOptions} $InstallerArgs "/${key}=" $0
  ${If} $0 == "1"
  ${OrIf} $0 == "0"
    StrCpy $${variable} $0
  ${EndIf}
!macroend

Function LoadOptions
  ${If} $SelectedScope == $MultiUser.InstallMode
    Return
  ${EndIf}
  StrCpy $SelectedScope $MultiUser.InstallMode
  !insertmacro Choice MCP WithMCP 0
  !insertmacro Choice ADDPATH WithPath 0
  !insertmacro Choice ASSOCIATE Associate 1
  StrCpy $Defaults 0
FunctionEnd


Function OptionsChanged
  Pop $0
  ${NSD_GetState} $AssociationBox $1
  EnableWindow $DefaultsBox $1
  EnableWindow $DefaultHint $1
  ${If} $1 == 0
    ${NSD_Uncheck} $DefaultsBox
  ${EndIf}
FunctionEnd

Function OptionsPage
  Call SkipIfPassive
  Call LoadOptions
  Call BeginChoices
  ${If} $MultiUser.InstallMode == "AllUsers"
    !insertmacro MUI_HEADER_TEXT "$(OptionsTitle)" "$(SharedOptions)"
  ${Else}
    !insertmacro MUI_HEADER_TEXT "$(OptionsTitle)" "$(OptionsHint)"
    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^InstallBtn)"
  ${EndIf}
  !insertmacro Heading 0 "$(FilesTitle)"
  !insertmacro ChoiceButton Checkbox AssociationBox 0 13u 100% "$(AssocText)"
  !insertmacro Line 13u 26u -13u 12u "$(AssocHint)"
  !insertmacro ChoiceButton Checkbox DefaultsBox 13u 40u -13u "$(DefaultText)"
  !insertmacro Line 26u 53u -26u 13u "$(DefaultInfo)"
  StrCpy $DefaultHint $0
  !insertmacro Heading 69u "$(ExtrasTitle)"
  !insertmacro ChoiceButton Checkbox McpBox 0 82u 75% "$(McpText)"
  !insertmacro Line 76% 83u 24% 12u "$(McpSize)"
  !insertmacro Line 13u 96u -13u 13u "$(McpHint)"
  !insertmacro ChoiceButton Checkbox PathBox 0 110u 100% "$(PathText)"
  ${If} $MultiUser.InstallMode == "AllUsers"
    !insertmacro Line 13u 123u -13u 16u "$(SharedPathHint)"
  ${Else}
    !insertmacro Line 13u 123u -13u 16u "$(PathHint)"
  ${EndIf}
  ${NSD_SetState} $McpBox $WithMCP
  ${NSD_SetState} $PathBox $WithPath
  ${NSD_SetState} $AssociationBox $Associate
  ${NSD_SetState} $DefaultsBox $Defaults
  ${NSD_OnClick} $AssociationBox OptionsChanged
  Push $AssociationBox
  Call OptionsChanged
  nsDialogs::Show
FunctionEnd

Function BrowseFolder
  Pop $0
  ${NSD_GetText} $FolderBox $0
  nsDialogs::SelectFolderDialog "$(FolderTitle)" "$0"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $FolderBox "$0"
  ${EndIf}
FunctionEnd
Function ResetFolder
  Pop $0
  ${NSD_SetText} $FolderBox "$PROGRAMFILES64\${PRODUCTNAME}"
FunctionEnd

Function LocationPage
  Call SkipIfPassive
  ${If} $MultiUser.InstallMode != "AllUsers"
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "$(FolderTitle)" "$(FolderHint)"
  Call BeginChoices
  GetDlgItem $0 $HWNDPARENT 1
  SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^InstallBtn)"
  !insertmacro Heading 3u "$(FolderText)"
  ${NSD_CreateDirRequest} 0 19u 77% 15u "$INSTDIR"
  Pop $FolderBox
  ${NSD_CreateBrowseButton} 79% 18u 21% 17u "$(BrowseText)"
  Pop $0
  ${NSD_OnClick} $0 BrowseFolder
  ${NSD_CreateLink} 0 40u 70% 13u "$(ResetText)"
  Pop $0
  ${NSD_OnClick} $0 ResetFolder
  StrCpy $Summary "$(EditorText)"
  ${If} $WithMCP == 1
    StrCpy $Summary "$Summary + MCP"
  ${EndIf}
  ${If} $WithPath == 1
    StrCpy $Summary "$Summary + CLI"
  ${EndIf}
  StrCpy $FileSummary "$(NoAssoc)"
  ${If} $Defaults == 1
    StrCpy $FileSummary "$(DefaultText)"
  ${ElseIf} $Associate == 1
    StrCpy $FileSummary "$(OpenWith)"
  ${EndIf}
  !insertmacro Heading 62u "$(SummaryTitle)"
  !insertmacro Line 0 79u 100% 13u "$(AllText)"
  !insertmacro Line 0 96u 100% 13u "$Summary"
  !insertmacro Line 0 113u 100% 19u "$FileSummary"
  nsDialogs::Show
FunctionEnd

Function LocationLeave
  ${NSD_GetText} $FolderBox $0
  ${GetRoot} "$0" $1
  StrLen $3 "$1"
  StrCpy $4 "$0" 1 $3
  ; NSIS GetFullPathName requires an existing directory. Setup usually creates it.
  System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r2, p 0) i.r5'
  ${If} $1 == ""
  ${OrIf} $4 != "\"
  ${OrIf} $5 == 0
  ${OrIf} $5 >= ${NSIS_MAX_STRLEN}
  ${OrIf} $2 == ""
  ${OrIf} $2 == "$1\"
  ${OrIf} $2 == "$1"
    MessageBox MB_ICONEXCLAMATION "$(InvalidFolder)"
    Abort
  ${EndIf}
  ${If} ${FileExists} "$2"
  ${AndIfNot} ${FileExists} "$2\*.*"
    MessageBox MB_ICONEXCLAMATION "$(InvalidFolder)"
    Abort
  ${EndIf}
  StrCpy $INSTDIR "$2"
FunctionEnd
Function OptionsLeave
  ${NSD_GetState} $McpBox $WithMCP
  ${NSD_GetState} $PathBox $WithPath
  ${NSD_GetState} $AssociationBox $Associate
  ${NSD_GetState} $DefaultsBox $Defaults
FunctionEnd

!macro InstallResource name source
  !if "${name}" == "WebView2Loader.dll"
    File /a "/oname=${name}" "${source}"
  !else
    ${If} $WithMCP == 1
      File /a "/oname=${name}" "${source}"
    ${Else}
      ${If} $PreviousInstallDir == $INSTDIR
        Delete "$INSTDIR\${name}"
      ${EndIf}
    ${EndIf}
  !endif
!macroend

!macro Integrate path assoc
  InitPluginsDir
  File "/oname=$PLUGINSDIR\integration.ps1" "${TAURIDIR}/windows/integration.ps1"
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\integration.ps1" -InstallDir "$INSTDIR" -Scope $MultiUser.InstallMode -AddPath ${path} -Associate ${assoc}'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "$(IntegrationError)" /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  SendMessage ${HWND_BROADCAST} ${WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=2000
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $WithPath == 1
    CreateDirectory "$INSTDIR\bin"
    File "/oname=bin\drawio-tauri.exe" "${TAURIDIR}/target/cli.exe"
    ${If} $WithMCP == 1
      File "/oname=bin\drawio-mcp.exe" "${TAURIDIR}/target/cli.exe"
    ${Else}
      Delete "$INSTDIR\bin\drawio-mcp.exe"
    ${EndIf}
  ${ElseIf} $PreviousInstallDir == $INSTDIR
    Delete "$INSTDIR\bin\drawio-mcp.exe"
    Delete "$INSTDIR\bin\drawio-tauri.exe"
    RMDir "$INSTDIR\bin"
  ${EndIf}
  !insertmacro Integrate $WithPath $Associate
  WriteRegStr SHCTX "${UNINSTKEY}" "MCP" $WithMCP
  DeleteRegValue SHCTX "${UNINSTKEY}" "NODE"
  WriteRegStr SHCTX "${UNINSTKEY}" "ADDPATH" $WithPath
  WriteRegStr SHCTX "${UNINSTKEY}" "ASSOCIATE" $Associate
!macroend

!macro UnregisterOptions
  !insertmacro Integrate 0 0
  Delete "$INSTDIR\bin\drawio-mcp.exe"
  Delete "$INSTDIR\bin\drawio-tauri.exe"
  RMDir "$INSTDIR\bin"
!macroend

Function OpenDefaults
  ${If} $Defaults == 1
    ${If} $MultiUser.InstallMode == "AllUsers"
      ExecShell "open" "ms-settings:defaultapps?registeredAppMachine=DrawioTauri"
    ${Else}
      ExecShell "open" "ms-settings:defaultapps?registeredAppUser=DrawioTauri"
    ${EndIf}
  ${EndIf}
FunctionEnd
