Unicode true
; 凌宇的桌宠 · NSIS 安装程序
;
; 用法（在项目根目录）：
;   makensis /DPAYLOAD=<绝对路径>\dist-pkg\yangbiao-win32-x64 installer\setup.nsi
;   不传参数时默认取 ..\dist-pkg\yangbiao-win32-x64，输出到 ..\dist-pkg\LingyuDesktopPet-v<版本>-Setup.exe
;
; 特性：可选安装目录、开始菜单项、可选桌面快捷方式、HKCU 卸载项（设置→应用 里可正常卸载）。
; 不需要管理员权限（RequestExecutionLevel user），装到 %LOCALAPPDATA%\Programs。

!include "MUI2.nsh"
!include "FileFunc.nsh"

!define APP_NAME "凌宇的桌宠"
!define APP_VERSION "0.3.8"
!define APP_EXE "yangbiao.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LingyuDesktopPet"
!define REG_KEY "Software\LingyuDesktopPet"

; 打包内容与输出位置可由命令行覆盖（CI 里用绝对路径）
!ifndef PAYLOAD
  !define PAYLOAD "..\dist-pkg\yangbiao-win32-x64"
!endif
!ifndef OUTFILE
  !define OUTFILE "..\dist-pkg\LingyuDesktopPet-v${APP_VERSION}-Setup.exe"
!endif

Name "${APP_NAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\LingyuDesktopPet"
InstallDirRegKey HKCU "${REG_KEY}" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
CRCCheck on
XPStyle on
BrandingText "${APP_NAME} ${APP_VERSION}"

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APP_NAME} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "CompanyName" "凌宇的桌宠项目"
VIAddVersionKey /LANG=2052 "LegalCopyright" "MIT License"

!define MUI_ABORTWARNING
!ifndef APP_ICON
  !define APP_ICON "..\assets\icon.ico"
!endif
!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${APP_NAME}"
!define MUI_WELCOMEPAGE_TEXT "这个向导会把 ${APP_NAME} 安装到你的电脑上。$\r$\n$\r$\n安装位置可以自己选；装完可以从开始菜单、桌面快捷方式启动，也可以在「设置 → 应用 → 已安装的应用」里正常卸载。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 ${APP_NAME}"
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString DESC_SecMain ${LANG_SIMPCHINESE} "主程序与运行库、开始菜单快捷方式（必需）"
LangString DESC_SecDesktop ${LANG_SIMPCHINESE} "在桌面创建 ${APP_NAME} 的快捷方式"

Section "主程序" SecMain
  SectionIn RO
  SetOutPath "$INSTDIR"
  ; 覆盖安装前先关掉正在运行的桌宠，否则文件会被占用
  nsExec::ExecToLog 'taskkill /IM ${APP_EXE} /F'
  File /r "${PAYLOAD}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe"

  WriteRegStr HKCU "${REG_KEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "凌宇的桌宠项目"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"
SectionEnd

Section "桌面快捷方式" SecDesktop
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}"
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecMain} $(DESC_SecMain)
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} $(DESC_SecDesktop)
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  nsExec::ExecToLog 'taskkill /IM ${APP_EXE} /F'
  Delete "$DESKTOP\${APP_NAME}.lnk"
  RMDir /r "$SMPROGRAMS\${APP_NAME}"
  ; 只删确实由本程序安装的目录，避免用户误选路径时误删
  IfFileExists "$INSTDIR\${APP_EXE}" 0 +2
    RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINST_KEY}"
  DeleteRegKey HKCU "${REG_KEY}"
SectionEnd
