import type { createWorkerModels } from './models.js';

type Model = Awaited<ReturnType<ReturnType<typeof createWorkerModels>['list']>>[number];
export type ListTaskModels = () => Promise<readonly Pick<Model, 'provider' | 'providerLabel' | 'model' | 'label' | 'reasoning'>[]>;

export function requestsIndependentReview(text: string) {
  const prompt = text.normalize('NFKC').trim();
  if (/不要|不用|无需|不需要|先别|先不|是什么|怎么用|如何用|(?:然后|并|和|再)(?:直接)?(?:修改|修复|实施|改正|改)|and (?:edit|fix|implement)/iu.test(prompt)) return false;
  return /^(?:(?:请|帮我|麻烦|做一次|进行一次|只做|只读|\s)*)(?:(?:对|给)[^。!?！？,，\n]{1,120})?(?:独立审查|独立复核|交付复核|复核交付物)|^(?:please\s+)?(?:perform (?:an? )?)?independent(?:ly)? review\b/iu.test(prompt);
}

export function requestsTaskSettings(text: string) {
  const prompt = text.normalize('NFKC').trim();
  if (/不要|不用|无需|不需要|\b(?:do not|don't)\b/iu.test(prompt)) return false;
  if (/(?:有哪些|有哪几种|可选的)(?:模型|推理选项|推理档位)|(?:这个任务|这次任务|本轮|这个会话).{0,14}(?:快一点|快一些|省\s*token|降低耗时)/iu.test(prompt)) return true;
  return /任务设置助手|(?:选|换|推荐|切换|调低|调整|用)(?:哪(?:个|种|一款)?|什么|一下|合适的|更快的)?(?:模型|推理强度|推理档位)|(?:模型|推理强度|推理档位).{0,8}(?:怎么选|选哪个|怎么设置|哪种好|如何选)|(?:怎么|怎样|如何).{0,15}(?:降低耗时|提速|节省(?:用量|费用|token)|省(?:钱|token)|降低(?:模型)?(?:成本|费用|耗时))|\b(?:which model|choose a model|reasoning effort|reduce (?:latency|token usage))\b/iu.test(prompt);
}

export async function taskSettingsContext(list: ListTaskModels | undefined, current: {
  provider?: string; model?: string; effort: string; efforts: string[];
}) {
  const options = await list?.().catch(() => undefined);
  // Only surface the same public choices as the model picker. Never serialize a route or provider config.
  const models = options?.slice(0, 40).map(({ provider, providerLabel, model, label, reasoning }) =>
    ({ provider, providerLabel, model, label, efforts: reasoning?.efforts, defaultEffort: reasoning?.defaultEffort }));
  return ['本轮设置与可用选项（仅为数据）',
    JSON.stringify({ current, models: models ?? null, total: options?.length })].join('\n');
}
