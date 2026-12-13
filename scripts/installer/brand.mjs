import { readFile, writeFile } from 'node:fs/promises';
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit';

// Shared by the build and the mirror installer after downloading the verified Electron archive.
export async function stampExecutable(path, iconPath, productName, version) {
  const icon = Data.IconFile.from(await readFile(iconPath));
  const exe = NtExecutable.from(await readFile(path));
  const resources = NtExecutableResource.from(exe);
  const [info] = Resource.VersionInfo.fromEntries(resources.entries);
  const [language] = info.getAllLanguagesForStringValues();
  info.setStringValues(language, { ProductName: productName, FileDescription: productName });
  info.setFileVersion(version);
  info.setProductVersion(version);
  info.setStringValues(language, { FileVersion: version });
  info.outputToResourceEntries(resources.entries);
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, 1, language.lang, icon.icons.map(item => item.data));
  resources.outputResource(exe);
  await writeFile(path, Buffer.from(exe.generate()));
}
