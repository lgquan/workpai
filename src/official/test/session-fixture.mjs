import { Context } from '@deepseek-ai/cordis';
import { checkSessionLog } from '@deepseek-ai/dsh-session';
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data';
import { Session } from '@deepseek-ai/dsh-session-store';

export const testDataService = new SessionDataService(new Context());

export function createTestSession(id, seed, header, cut, projections) {
  const log = checkSessionLog(id, header, seed, cut, 'snapshot');
  const data = new ArraySessionData(log, testDataService);
  return Session.fromData(data, { mode: 'create', projections });
}
