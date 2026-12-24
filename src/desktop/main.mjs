import { createShellTray, shellIcon } from '../official/shell-icons.mjs';
import { startClassicDesktop } from '../../dist/desktop/main.js';

startClassicDesktop({ createShellTray, shellIcon });
