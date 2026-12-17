import { buildWizard } from './installer/build.mjs';
import { cp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const fromBuilder = createRequire(require.resolve('electron-builder'));

const details = (zh, en) => `  \${If} $LANGUAGE == 2052\n    DetailPrint "${zh}"\n`
  + `  \${Else}\n    DetailPrint "${en}"\n  \${EndIf}`;

const directExtraction = [
  '!macro extractUsing7za FILE',
  '  SetOutPath "$INSTDIR"',
  '  StrCpy $progressValue 5',
  '  Call reportProgress',
  '  ${If} $wizardHandle == ""',
  '    Nsis7z::Extract "${FILE}"',
  '  ${Else}',
  '    GetFunctionAddress $R9 extractProgress',
  '    Nsis7z::ExtractWithCallback "${FILE}" $R9',
  '  ${EndIf}',
  '!macroend',
].join('\n');

function verifyInstallation(manifest, count) {
  return [
    `File /oname=$PLUGINSDIR\\workpai-install-files.txt "${manifest}"`,
    details('正在检查已安装的文件…', 'Checking installed files…'),
    // Nsis7z does not propagate its extraction result. Require every staged file before registering the app.
    'ClearErrors',
    'StrCpy $verifiedCount 0',
    'StrCpy $progressValue 90',
    'Call reportProgress',
    'FileOpen $R0 "$PLUGINSDIR\\workpai-install-files.txt" r',
    'IfErrors wezInstallFailed',
    'wezCheckFile:',
    '  ClearErrors',
    '  FileReadUTF16LE $R0 $R1',
    '  IfErrors wezCloseFailed',
    '  StrCmp $R1 "END$\\r$\\n" wezInstallVerified',
    '  StrCpy $R2 $R1 10',
    '  StrCpy $R3 $R1 -2 11',
    '  FileOpen $R4 "$INSTDIR\\$R3" r',
    '  IfErrors wezCloseFailed',
    '  FileSeek $R4 0 END $R5',
    '  FileClose $R4',
    '  IntFmt $R5 "%010u" $R5',
    '  StrCmp $R2 $R5 0 wezCloseFailed',
    '  IntOp $verifiedCount $verifiedCount + 1',
    '  IntOp $progressValue $verifiedCount * 8',
    `  IntOp $progressValue $progressValue / ${count}`,
    '  IntOp $progressValue $progressValue + 90',
    '  Call reportProgress',
    '  Goto wezCheckFile',
    'wezCloseFailed:',
    '  FileClose $R0',
    'wezInstallFailed:',
    '  MessageBox MB_OK|MB_ICONSTOP "$(decompressionFailed)" /SD IDOK',
    '  SetErrorLevel 1',
    '  Abort',
    'wezInstallVerified:',
    '  FileClose $R0',
    '  ClearErrors',
  ].join('\n');
}

async function stageManifest(payload, manifest) {
  const files = [];
  let bytes = 0;
  let longest = 0;
  for (const entry of await readdir(payload, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile()) throw new Error(`Unexpected entry in Windows installer payload: ${path}`);
    const relative = path.slice(payload.length + 1);
    const { size } = await stat(path);
    bytes += size;
    longest = Math.max(longest, relative.length);
    files.push(`${String(size).padStart(10, '0')}\t${relative}`);
  }
  await writeFile(manifest, `${files.join('\r\n')}\r\nEND\r\n`, 'utf16le');
  return { count: files.length, bytes, longest };
}

async function updateTemplate(directory, name, replacements) {
  const path = join(directory, name);
  let source = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
  for (const [before, after, occurrences = 1] of replacements) {
    if (source.split(before).length !== occurrences + 1) {
      throw new Error(`The electron-builder NSIS template changed: ${name} (${before.trim()})`);
    }
    source = source.replaceAll(before, () => after);
  }
  await writeFile(path, source);
}

function prepareOnlinePackage() {
  return [
    '!macro prepareWorkPaiPackage',
    '  Var /GLOBAL workpaiPackage',
    '  StrCpy $workpaiPackage "$PLUGINSDIR\\workpai-package.7z"',
    'wezDownload:',
    details('正在下载安装组件…', 'Downloading the application archive…'),
    '  ${If} $wizardHandle == ""',
    '    inetc::get /SILENT "${APP_PACKAGE_URL}" "$workpaiPackage" /END',
    '  ${Else}',
    '    inetc::get "${APP_PACKAGE_URL}" "$workpaiPackage" /END',
    '  ${EndIf}',
    '  Pop $0',
    '  ${If} $0 == "Cancelled"',
    '    SetErrorLevel 1',
    '    Abort',
    '  ${EndIf}',
    '  ${If} $0 == "OK"',
    details('正在校验安装组件包…', 'Verifying the application archive…'),
    '    ${StdUtils.HashFile} $0 "SHA2-512" "$workpaiPackage"',
    '    ${If} $0 == "${APP_64_HASH}"',
    '      Goto wezPackageReady',
    '    ${EndIf}',
    '  ${EndIf}',
    '  ${If} $LANGUAGE == 2052',
    '    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "安装组件下载或校验失败。请检查网络连接后重试。" /SD IDCANCEL IDRETRY wezDownload',
    '  ${Else}',
    '    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "The application download could not be completed or verified. Check your connection and retry." /SD IDCANCEL IDRETRY wezDownload',
    '  ${EndIf}',
    '  SetErrorLevel 1',
    '  Abort',
    'wezPackageReady:',
    '  ClearErrors',
    '!macroend',
  ].join('\n');
}

function downloadDependency({ name, file, url, algorithm, hash }, ready, detail) {
  const archive = `"$PLUGINSDIR\\${file}"`;
  return [
    detail,
    '  ${If} $wizardHandle == ""',
    `    inetc::get /SILENT "${url}" ${archive} /END`,
    '  ${Else}',
    `    inetc::get "${url}" ${archive} /END`,
    '  ${EndIf}',
    '  Pop $R0',
    '  ${If} $R0 == "Cancelled"',
    '    SetErrorLevel 1',
    '    Abort',
    '  ${EndIf}',
    '  ${If} $R0 == "OK"',
    `    \${StdUtils.HashFile} $R0 "${algorithm}" ${archive}`,
    `    StrCmp $R0 "${hash.toUpperCase()}" ${ready}`,
    '  ${EndIf}',
    `  Delete ${archive}`,
  ];
}

function upstreamMacros(downloads) {
  const backslashes = path => path.replaceAll('/', '\\');
  return [
    '!macro prepareWorkPaiDependencies',
    '  Var /GLOBAL workpaiTar',
    '  StrCpy $workpaiTar "$WINDIR\\Sysnative\\tar.exe"',
    '  ${IfNot} ${FileExists} "$workpaiTar"',
    '    StrCpy $workpaiTar "$SYSDIR\\tar.exe"',
    '  ${EndIf}',
    '  IfFileExists "$workpaiTar" wezTarReady',
    '  MessageBox MB_OK|MB_ICONSTOP "Windows tar.exe is required to unpack the installation components." /SD IDOK',
    '  SetErrorLevel 1',
    '  Abort',
    'wezTarReady:',
    ...downloads.flatMap((dependency, index) => {
      const { name } = dependency;
      const ready = `wezVerified${index}`;
      return [
        `wezDownload${index}:`,
        ...downloadDependency(dependency, ready,
          details(`正在从镜像下载 ${name}（${index + 1}/${downloads.length}）…`, `Downloading ${name} from the mirror (${index + 1}/${downloads.length})…`)),
        '  ${If} $LANGUAGE == 2052',
        `    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${name} 下载或校验失败。请检查网络后重试。" /SD IDCANCEL IDRETRY wezDownload${index}`,
        '  ${Else}',
        `    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Could not download or verify ${name}. Check your connection and retry." /SD IDCANCEL IDRETRY wezDownload${index}`,
        '  ${EndIf}',
        '  SetErrorLevel 1',
        '  Abort',
        `${ready}:`,
      ];
    }),
    '  ClearErrors',
    '!macroend',
    '',
    '!macro extractWorkPaiDependencies',
    ...downloads.flatMap(({ name, file, destination, strip, entries = [], requiredFile, renameTo }, index) => {
      const target = destination ? `$INSTDIR\\${backslashes(destination)}` : '$INSTDIR';
      const options = strip ? ` --strip-components ${strip}` : '';
      const members = entries.map(entry => ` "${entry}"`).join('');
      return [
        details(`正在解压 ${name}…`, `Extracting ${name}…`),
        `  CreateDirectory "${target}"`,
        `  nsExec::ExecToLog '"$workpaiTar" -xf "$PLUGINSDIR\\${file}" -C "${target}"${options}${members}'`,
        '  Pop $R0',
        '  ${If} $R0 != 0',
        '    Goto wezDependencyFailed',
        '  ${EndIf}',
        `  IfFileExists "${target}\\${backslashes(requiredFile)}" +2`,
        '  Goto wezDependencyFailed',
        ...(renameTo ? [
          '  ClearErrors',
          `  Rename "${target}\\${requiredFile}" "${target}\\${renameTo}"`,
          '  IfErrors wezDependencyFailed',
          '  Delete "$INSTDIR\\resources\\default_app.asar"',
        ] : []),
        `  Delete "$PLUGINSDIR\\${file}"`,
        `  StrCpy $progressValue ${69 + Math.floor(20 * (index + 1) / downloads.length)}`,
        '  Call reportProgress',
      ];
    }),
    ...(downloads.some(item => item.renameTo) ? [
      '  ClearErrors',
      `  nsExec::ExecToLog '"$INSTDIR\\resources\\node\\node.exe" "$INSTDIR\\resources\\app\\brand.cjs"'`,
      '  Pop $R0',
      '  StrCmp $R0 0 +2',
      '  Goto wezDependencyFailed',
    ] : []),
    '  Goto wezDependenciesReady',
    'wezDependencyFailed:',
    '  MessageBox MB_OK|MB_ICONSTOP "$(decompressionFailed)" /SD IDOK',
    '  SetErrorLevel 1',
    '  Abort',
    'wezDependenciesReady:',
    '  ClearErrors',
    '!macroend',
  ].join('\n');
}

export async function withInstallerProgress(directory, payload, build, { thin = false, downloads = [], icon } = {}) {
  // Adapt electron-builder's pinned templates for the x64 installers.
  const nsis = fromBuilder('app-builder-lib/out/targets/nsis/nsisUtil.js');
  const original = nsis.nsisTemplatesDir;
  await cp(original, directory, { recursive: true });
  const manifest = join(directory, 'workpai-install-files.txt');
  const { count, bytes, longest } = await stageManifest(payload, manifest);
  console.log(`Installation payload: ${count} files, ${bytes} bytes, longest relative path ${longest}.`);
  const wizard = await buildWizard(directory, icon);
  const header = [
    `!define WIZARD_EXE "${wizard}"`,
    `!define INSTALL_BYTES ${bytes + downloads.reduce((sum, item) => sum + item.unpackedBytes, 0)}`,
    `!define MAX_PATH_BASE ${258 - longest}`,
    `!define EXTRACT_WEIGHT ${downloads.length ? 64 : 85}`,
    await readFile(new URL('./installer/wizard.nsh', import.meta.url), 'utf8'),
  ].join('\n');
  await updateTemplate(directory, 'installer.nsi', [
    // NSIS already knows /D= here. SetOutPath would create that folder before validation.
    ['  SetOutPath $INSTDIR', '  InitPluginsDir\n  SetOutPath $PLUGINSDIR'],
    // When both scopes exist, silent mode must respect the scope selected in .onInit.
    ['          ${andIf} ${Silent}', [
      '          ${andIf} ${Silent}',
      '          ${andIf} $installMode == "all"',
      '          ${andIf} $wizardHandle == ""',
    ].join('\n')],
    ['!include "allowOnlyOneInstallerInstance.nsh"', '!ifndef BUILD_UNINSTALLER\nVar wizardHandle\n!endif\n!include "allowOnlyOneInstallerInstance.nsh"'],
    ['    !insertmacro initMultiUser', '    !insertmacro initMultiUser\n    Call workpaiInit'],
    ['  !include "installUtil.nsh"', '  !include "installUtil.nsh"\n' + header],
  ]);
  await updateTemplate(directory, 'installSection.nsh', [
    ['!insertmacro setLinkVars', '!insertmacro setLinkVars\nStrCpy $progressValue 1\nCall reportProgress'],
    ['!insertmacro addDesktopLink $keepShortcuts', [
      '${If} $desktopChoice == 1',
      '  Push $keepShortcuts',
      '  StrCpy $keepShortcuts "false"',
      '  !insertmacro addDesktopLink $keepShortcuts',
      '  Pop $keepShortcuts',
      '${EndIf}',
    ].join('\n')],
    ['!macro doStartApp', [
      'ReadRegStr $R0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation',
      'ReadRegStr $R1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayVersion',
      '${If} $R0 != $INSTDIR',
      '${OrIf} $R1 != "${VERSION}"',
      '${OrIfNot} ${FileExists} "$INSTDIR\\${UNINSTALL_FILENAME}"',
      '  SetErrorLevel 1',
      '  Abort',
      '${EndIf}',
      '${If} $keepShortcuts == "false"',
      '${AndIfNot} ${FileExists} "$newStartMenuLink"',
      '  SetErrorLevel 1',
      '  Abort',
      '${EndIf}',
      '${If} $desktopChoice == 1',
      '${AndIfNot} ${isNoDesktopShortcut}',
      '${AndIfNot} ${FileExists} "$newDesktopLink"',
      '  SetErrorLevel 1',
      '  Abort',
      '${EndIf}',
      'Call workpaiFinish',
      '!macro doStartApp',
    ].join('\n')],
    ['!insertmacro registryAddInstallInfo', `StrCpy $progressValue 98\nCall reportProgress\n${details('正在创建快捷方式和卸载记录…', 'Creating shortcuts and recording installation…')}\n!insertmacro registryAddInstallInfo`],
    ['!insertmacro uninstallOldVersion SHELL_CONTEXT', [
      ...(thin || downloads.length ? [
        'StrCpy $progressValue 2',
        'Call reportProgress',
        thin ? '!insertmacro prepareWorkPaiPackage' : '!insertmacro prepareWorkPaiDependencies',
      ] : []),
      '${If} ${FileExists} "$INSTDIR\\${UNINSTALL_FILENAME}"',
      '${OrIf} $previousInstall != ""',
      '  StrCpy $progressValue 3',
      '  Call reportProgress',
      '${EndIf}',
      'Call beginUpgradeTemp',
      '!insertmacro uninstallOldVersion SHELL_CONTEXT',
    ].join('\n')],
    ['!insertmacro handleUninstallResult SHELL_CONTEXT', '!insertmacro handleUninstallResult SHELL_CONTEXT\nCall endUpgradeTemp'],
    ['SetOutPath $INSTDIR', 'StrCpy $progressValue 4\nCall reportProgress\nSetOutPath $INSTDIR'],
  ]);
  await updateTemplate(directory, join('include', 'allowOnlyOneInstallerInstance.nsh'), [
    [".StartsWith('$INSTDIR', 'CurrentCultureIgnoreCase')", ".StartsWith('$INSTDIR\\', 'CurrentCultureIgnoreCase')", 2],
    ['      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK doStopProcess', [
      '      !ifndef BUILD_UNINSTALLER',
      '        ${If} $wizardHandle != ""',
      '          MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" IDOK doStopProcess',
      '          Quit',
      '        ${EndIf}',
      '      !endif',
      '      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK doStopProcess',
    ].join('\n')],
  ]);
  const installerTemplate = join('include', 'installer.nsh');
  const offlineExtraction = [
    '      !insertmacro extractEmbeddedAppPackage',
    '      # electron always uses per user app data',
    '      ${if} $installMode == "all"',
    '        SetShellVarContext current',
    '      ${endif}',
    '      !insertmacro copyFile "$EXEPATH" "$LOCALAPPDATA\\${APP_INSTALLER_STORE_FILE}"',
    '      ${if} $installMode == "all"',
    '        SetShellVarContext all',
    '      ${endif}',
  ].join('\n');
  // The offline installer is launched manually and WorkPai does not use electron-updater's cache.
  await updateTemplate(directory, installerTemplate, [
    [offlineExtraction, `      !insertmacro extractEmbeddedAppPackage\n${downloads.length ? '      !insertmacro extractWorkPaiDependencies\n' : ''}${verifyInstallation(manifest, count)}`],
    ...(downloads.length ? [['!macro installApplicationFiles', `${upstreamMacros(downloads)}\n\n!macro installApplicationFiles`]] : []),
  ]);
  if (thin) {
    const source = (await readFile(join(directory, installerTemplate), 'utf8')).replaceAll('\r\n', '\n');
    const webInstall = source.match(/(    !ifdef APP_PACKAGE_URL\n)      Var \/GLOBAL packageFile\n[\s\S]+?(?=\n    !else\n      !insertmacro extractEmbeddedAppPackage)/)?.[0];
    if (!webInstall) throw new Error('The electron-builder web installation branch changed.');
    await updateTemplate(directory, installerTemplate, [
      ['!macro installApplicationFiles', `${prepareOnlinePackage()}\n\n!macro installApplicationFiles`],
      [webInstall, `    !ifdef APP_PACKAGE_URL\n      !insertmacro extractUsing7za "$workpaiPackage"\n${verifyInstallation(manifest, count)}`],
    ]);
  }
  const extractionTemplate = join('include', 'extractAppPackage.nsh');
  const source = (await readFile(join(directory, extractionTemplate), 'utf8')).replaceAll('\r\n', '\n');
  const extraction = source.match(/^!macro extractUsing7za FILE\n[\s\S]*?^!macroend$/m)?.[0];
  if (!extraction?.includes('CopyFiles /SILENT "$PLUGINSDIR\\7z-out\\*" $OUTDIR')) {
    throw new Error('The electron-builder NSIS extraction macro changed.');
  }
  await updateTemplate(directory, extractionTemplate, [
    ['  !insertmacro compute_files_for_current_arch', `${details('正在准备安装文件…', 'Preparing installation files…')}\n  !insertmacro compute_files_for_current_arch`],
    [extraction, directExtraction],
  ]);
  nsis.nsisTemplatesDir = directory;
  try {
    return await build();
  } finally {
    nsis.nsisTemplatesDir = original;
  }
}
