!define MUI_LANGDLL_ALLLANGUAGES
!macro customInstall
  !ifndef DO_NOT_CREATE_START_MENU_SHORTCUT
    ${IfNot} ${FileExists} "$newStartMenuLink"
      !insertmacro createMenuDirectory
      CreateShortCut "$newStartMenuLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
      ClearErrors
      WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
    ${EndIf}
  !endif
!macroend

!macro customWelcomePage
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customUnInit
  ${IfNot} ${Silent}
  ${AndIfNot} ${isUpdated}
  ${AndIfNot} ${UAC_IsInnerInstance}
    !insertmacro MUI_LANGDLL_DISPLAY
  ${EndIf}
!macroend

!ifdef BUILD_UNINSTALLER
!macro customHeader
  LangString CoopRemoveData ${LANG_ENGLISH} "Also delete local Co-op Code settings and cache? Choose No to keep them."
  LangString CoopRemoveData ${LANG_GERMAN} "Lokale Einstellungen und Cache von Co-op Code ebenfalls löschen? Mit Nein bleiben sie erhalten."
  LangString CoopRemoveData ${LANG_SPANISHINTERNATIONAL} "¿Eliminar también la configuración local y la caché de Co-op Code? Seleccione No para conservarlas."
  LangString CoopRemoveData ${LANG_FRENCH} "Supprimer aussi les paramètres locaux et le cache de Co-op Code ? Choisissez Non pour les conserver."
  LangString CoopRemoveData ${LANG_JAPANESE} "Co-op Code のローカル設定とキャッシュも削除しますか？ 保持するには「いいえ」を選択してください。"
  LangString CoopRemoveData ${LANG_KOREAN} "Co-op Code의 로컬 설정과 캐시도 삭제할까요? 유지하려면 아니요를 선택하세요."
  LangString CoopRemoveData ${LANG_PORTUGUESEBR} "Excluir também as configurações locais e o cache do Co-op Code? Selecione Não para mantê-los."
  LangString CoopRemoveData ${LANG_RUSSIAN} "Удалить также локальные настройки и кеш Co-op Code? Чтобы сохранить их, выберите «Нет»."
  LangString CoopRemoveData ${LANG_SWEDISH} "Vill du även ta bort lokala inställningar och cache för Co-op Code? Välj Nej för att behålla dem."
  LangString CoopRemoveData ${LANG_SIMPCHINESE} "是否同时删除 Co-op Code 的本地配置与缓存？选择“否”将保留数据。"
!macroend
!endif

!macro customUnInstall
  ${IfNot} ${Silent}
  ${AndIfNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "$(CoopRemoveData)" /SD IDNO IDNO keepCoopData
    SetShellVarContext current
    RMDir /r "$APPDATA\Co-op Code"
    RMDir /r "$LOCALAPPDATA\coop-code-updater"
    RMDir /r "$LOCALAPPDATA\CoopCodeOffline\desktop-userdata"
    Delete "$LOCALAPPDATA\CoopCodeOffline\userdata\client-settings.json"
    Delete "$LOCALAPPDATA\CoopCodeOffline\userdata\desktop-settings.json"
    Delete "$LOCALAPPDATA\CoopCodeOffline\userdata\settings.json"
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
    keepCoopData:
  ${EndIf}
!macroend
