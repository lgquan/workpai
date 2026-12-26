// Windows can launch the notification shortcut without the project argument.
// Keep the cached executable bound to the checkout that created it.
import { app } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { project, node } = JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8'));
const { main, version } = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
process.chdir(project);
process.env.WORKPAI_DEVELOPMENT = '1';
process.env.WORKPAI_NODE_PATH ||= node;
app.setAppPath(project);
app.setVersion(version);
await import(pathToFileURL(join(project, main)).href);
