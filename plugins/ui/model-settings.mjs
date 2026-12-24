import * as clientAdapter from '../../src/official/client-module.mjs';
import { modelSettingsAdapter as adapt } from './generated/model-settings.js';

export const modelSettingsAdapter = bundle => adapt(bundle, clientAdapter);
