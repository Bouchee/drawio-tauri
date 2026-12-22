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

LangString OptionsTitle 1033 "Components and Windows integration"
LangString OptionsTitle 2052 "组件与 Windows 集成"
LangString OptionsHint 1033 "The desktop editor is always installed."
LangString OptionsHint 2052 "桌面编辑器为必装组件。"
LangString McpText 1033 "Install MCP server for Magpie and other clients"
LangString McpText 2052 "安装 MCP 服务，供 Magpie 等客户端调用"
LangString McpHint 1033 "Includes a private Node.js runtime for all 16 MCP tools."
LangString McpHint 2052 "随 MCP 安装内置 Node.js 运行时，支持全部 16 项工具。"
LangString PathText 1033 "Add command-line tools to PATH"
LangString PathText 2052 "将命令行工具添加到 PATH 环境变量"
LangString AssocText 1033 "Register draw.io Tauri in Open with for .drawio files"
LangString AssocText 2052 "将 draw.io Tauri 加入 .drawio 文件的打开方式"
LangString DefaultText 1033 "Set as default for .drawio (confirm in Windows Settings)"
LangString DefaultText 2052 "设为 .drawio 默认打开程序（需在 Windows 设置中确认）"
LangString IntegrationError 1033 "Could not update PATH or file associations. Check the installation details."
LangString IntegrationError 2052 "无法更新 PATH 或文件关联。请查看安装详情。"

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
  !insertmacro Choice MCP WithMCP 1
  !insertmacro Choice ADDPATH WithPath 0
  !insertmacro Choice ASSOCIATE Associate 0
  StrCpy $Defaults 0
FunctionEnd

Function OptionsChanged
  Pop $0
  ${If} $0 == $DefaultsBox
    ${NSD_GetState} $DefaultsBox $1
    ${If} $1 == 1
      ${NSD_Check} $AssociationBox
    ${EndIf}
  ${Else}
    ${NSD_GetState} $AssociationBox $1
    ${If} $1 == 0
      ${NSD_Uncheck} $DefaultsBox
    ${EndIf}
  ${EndIf}
FunctionEnd

Function OptionsPage
  Call SkipIfPassive
  Call LoadOptions
  !insertmacro MUI_HEADER_TEXT "$(OptionsTitle)" "$(OptionsHint)"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateCheckbox} 0 3u 100% 14u "$(McpText)"
  Pop $McpBox
  ${NSD_SetState} $McpBox $WithMCP
  ${NSD_CreateLabel} 12u 20u 94% 24u "$(McpHint)"
  Pop $0
  ${NSD_CreateCheckbox} 0 49u 100% 14u "$(PathText)"
  Pop $PathBox
  ${NSD_SetState} $PathBox $WithPath
  ${NSD_CreateCheckbox} 0 70u 100% 14u "$(AssocText)"
  Pop $AssociationBox
  ${NSD_SetState} $AssociationBox $Associate
  ${NSD_CreateCheckbox} 12u 90u 94% 17u "$(DefaultText)"
  Pop $DefaultsBox
  ${NSD_SetState} $DefaultsBox $Defaults
  ${NSD_OnClick} $AssociationBox OptionsChanged
  ${NSD_OnClick} $DefaultsBox OptionsChanged
  nsDialogs::Show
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
