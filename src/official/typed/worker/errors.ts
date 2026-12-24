export class WorkerError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export class WorkerMatchError extends WorkerError {
  constructor(message = '专家库中没有匹配所需能力且具备本次权限的专家。') {
    super(message, 404);
  }
}

export class ClaudeWorkerError extends Error {}

export const outputLimitMessage = '模型已达到单次输出长度上限。请点击继续，或将任务拆成几步。';
