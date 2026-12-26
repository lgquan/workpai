import { createHash } from 'node:crypto';
import { lstat, opendir, readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { maxSkillBytes, parseSkillMarkdown } from './skill-files.js';
import { packageFile } from './skill-package.js';
import { usablePath, workspacePath } from './workspace-path.js';

const maxExternalSkills = 256;
const maxDirectoryEntries = 1024;

export interface ExternalSkill {
  id: string;
  name: string;
  description: string;
  source: string;
  entry: string;
  path: string;
  markdown: string;
  openaiYaml?: string;
}

export function defaultSkillDirectory(): string {
  return join(homedir(), '.agents', 'skills');
}

export function isExternalSkillId(id: string): boolean {
  // Personal imports only accept hyphen-separated names. Reserve a distinct runtime namespace.
  return /^ext_[a-f0-9]{16}-[a-z0-9][a-z0-9_-]{0,42}$/u.test(id);
}

export function projectSkillReferences() {
  return /(^|\s)@技能:([a-z0-9][a-z0-9_-]{0,63})(?=\s|$)/gu;
}

// Only for presentation. A display name cannot identify which namesake was selected.
export function displaySkillReferences(text: string, nameFor: (id: string) => string | undefined) {
  if (!text.includes('@技能:ext_')) return text;
  return text.replace(projectSkillReferences(), (original, space: string, id: string) => {
    if (!isExternalSkillId(id)) return original;
    // Older receipts may have outlived their grant. The suffix is a lowercase, shortened name.
    return space + '@技能:' + (nameFor(id) ?? id.slice(id.indexOf('-') + 1));
  });
}

function pathKey(path: string) {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function localPath(value: string) {
  return usablePath(value) && isAbsolute(value) && value.length <= 4096
    && !/^[\\/]{2}|[\p{Cc}\p{Cf}]|(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(value)
    && resolve(value) !== parse(value).root;
}

// Inspect junction targets before following them, including links in ancestor folders.
async function localDirectory(entry: string): Promise<string | undefined> {
  if (!localPath(entry)) return;
  let current = resolve(entry);
  links: for (let hops = 0; hops <= 16; hops++) {
    const root = parse(current).root;
    const parts = current.slice(root.length).split(sep);
    let path = root;
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        const target = await readlink(path);
        if (!usablePath(target) || /^[\\/]{2}/u.test(target)) return;
        current = resolve(dirname(path), target, ...parts.slice(index + 1));
        if (!localPath(current)) return;
        continue links;
      }
      if (!info.isDirectory()) return;
    }
    const actual = await realpath(path);
    return localPath(actual) ? actual : undefined;
  }
}

async function readAgentMetadata(path: string) {
  const folder = await workspacePath(path, 'agents', { directory: true });
  if (folder) return (await packageFile(folder, 'openai.yaml', maxSkillBytes)).toString('utf8');
}

async function readSkill(entry: string): Promise<ExternalSkill | undefined> {
  const path = await localDirectory(entry);
  if (!path) return;
  entry = resolve(entry);
  const markdown = (await packageFile(path, 'SKILL.md', maxSkillBytes)).toString('utf8');
  const { name, description, body } = parseSkillMarkdown(markdown);
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(name) || !description || !body.trim()) return;
  const hash = createHash('sha256').update(pathKey(entry) + '\0' + name).digest('hex').slice(0, 16);
  const id = 'ext_' + hash + '-' + name.toLowerCase().slice(0, 43);
  const openaiYaml = await readAgentMetadata(path).catch(() => undefined);
  return { id, name, description, source: entry, entry, path, markdown, ...(openaiYaml && { openaiYaml }) };
}

export async function readExternalSkill(entry: string): Promise<ExternalSkill | undefined> {
  return readSkill(entry).catch(() => undefined);
}

async function skillEntries(source: string, path: string) {
  if (await lstat(join(path, 'SKILL.md')).catch(() => undefined)) return [source];
  const entries: string[] = [];
  let count = 0;
  for await (const folder of await opendir(path)) {
    if (folder.isDirectory() || folder.isSymbolicLink()) entries.push(join(source, folder.name));
    if (++count >= maxDirectoryEntries) break;
  }
  return entries.sort();
}

export async function discoverExternalSkills(directory: string): Promise<ExternalSkill[]> {
  const path = await localDirectory(directory).catch(() => undefined);
  if (!path) return [];
  const source = resolve(directory);
  const entries = await skillEntries(source, path).catch(() => []);
  const skills: ExternalSkill[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const skill = await readExternalSkill(entry);
    if (!skill || seen.has(pathKey(skill.path))) continue;
    seen.add(pathKey(skill.path));
    skills.push({ ...skill, source });
    if (skills.length >= maxExternalSkills) break;
  }
  return skills;
}
