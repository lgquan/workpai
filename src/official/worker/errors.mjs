export class WorkerError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export class WorkerMatchError extends WorkerError {
  constructor(message = '专家库中没有匹配所需能力且具备本次权限的专家。') {
    super(message, 404);
  }
}
