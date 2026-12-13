import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const source = dirname(fileURLToPath(import.meta.url));

export async function buildWizard(directory, icon) {
  const framework = join(process.env.WINDIR, 'Microsoft.NET', 'Framework', 'v4.0.30319');
  const resources = [`/resource:${join(source, 'Window.xaml')},Window.xaml`];
  for (const theme of ['Light', 'Dark']) {
    const png = join(directory, `${theme}.png`);
    await sharp(join(dirname(icon), `WorkPai-${theme}.svg`)).resize(576).png().toFile(png);
    resources.push(`/resource:${png},${theme}.png`);
  }
  const output = join(directory, 'WorkPaiSetup.exe');
  execFileSync(join(framework, 'csc.exe'), [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', `/win32icon:${icon}`, `/out:${output}`,
    `/lib:${join(framework, 'WPF')}`, '/reference:PresentationCore.dll,PresentationFramework.dll,WindowsBase.dll,System.Xaml.dll,System.Windows.Forms.dll',
    ...resources, join(source, 'Setup.cs'),
  ], { stdio: 'inherit', windowsHide: true });
  return output;
}
