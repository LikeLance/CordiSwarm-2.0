Unicode true
!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\CordiSwarm"
!define WEBVIEW "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!define HOMEURL "https://github.com/LikeLance/CordiSwarm-2.0"
Name "CordiSwarm 2.0"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\CordiSwarm"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails nevershow
VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "CordiSwarm"
VIAddVersionKey "FileDescription" "CordiSwarm 2.0 Windows 安装程序"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" "LikeLance · CordiSwarm"

!define MUI_ICON "CordiSwarm.ico"
!define MUI_UNICON "CordiSwarm.ico"
!define MUI_WELCOMEPAGE_TITLE "安装 CordiSwarm 2.0"
!define MUI_WELCOMEPAGE_TEXT "在本机使用智能体对话、管理科研任务、查看蜂群协作与实验结果。$\r$\n$\r$\n程序将安装到当前账户，并创建桌面和开始菜单快捷方式。$\r$\n$\r$\n首次启动时可配置自己的 AI 模型服务。若电脑缺少 WebView2，安装时将联网获取 Microsoft 运行时。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\CordiSwarm.exe"
!define MUI_FINISHPAGE_RUN_TEXT "启动 CordiSwarm"
!define MUI_FINISHPAGE_TEXT "安装完成。打开工作台后，选择服务、填写 API Key 和模型 ID，即可开始使用。"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将移除 CordiSwarm 应用和快捷方式。会话、工作区与加密的模型密钥保留在本机用户数据目录。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro RequireClosed
  System::Call 'kernel32::OpenMutexW(i 0x100000, i 0, w "Local\CordiSwarm.Workbench") p .r0'
  ${If} $0 != 0
    System::Call 'kernel32::CloseHandle(p r0)'
    MessageBox MB_ICONEXCLAMATION|MB_OK "请先退出 CordiSwarm，再重试。" /SD IDOK
    Abort
  ${EndIf}
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP|MB_OK "此安装包适用于 64 位 Windows。" /SD IDOK
    Abort
  ${EndIf}
  !insertmacro RequireClosed
FunctionEnd

Function un.onInit
  !insertmacro RequireClosed
FunctionEnd

Section "CordiSwarm"
  SetShellVarContext current
  ReadRegStr $0 HKLM "${WEBVIEW}" "pv"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "${WEBVIEW}" "pv"
  ${EndIf}
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File "${BOOTSTRAPPER}"
    DetailPrint "正在联网安装 Microsoft Edge WebView2…"
    ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install' $1
    ${If} $1 != 0
      MessageBox MB_ICONSTOP|MB_OK "WebView2 安装失败，错误代码 $1。请连接网络并重新安装。" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
  SetOutPath "$INSTDIR"
  File /r "${STAGE}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\CordiSwarm.lnk" "$INSTDIR\CordiSwarm.exe"
  CreateShortcut "$SMPROGRAMS\CordiSwarm.lnk" "$INSTDIR\CordiSwarm.exe"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "CordiSwarm 2.0"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL}" "Publisher" "LikeLance"
  WriteRegStr HKCU "${UNINSTALL}" "URLInfoAbout" "${HOMEURL}"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayIcon" "$INSTDIR\CordiSwarm.exe"
  WriteRegStr HKCU "${UNINSTALL}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$DESKTOP\CordiSwarm.lnk"
  Delete "$SMPROGRAMS\CordiSwarm.lnk"
  DeleteRegKey HKCU "${UNINSTALL}"
  !include "${CLEANUP}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
