// The Workers runtime's `cloudflare:workers` module, as far as the tests need it (DP-277): the base classes keep the
// ctx and env they are constructed with, as the runtime's do.
export class WorkflowEntrypoint<Env = unknown> {
  constructor(
    protected ctx: unknown,
    protected env: Env,
  ) {}
}

export class WorkerEntrypoint<Env = unknown> {
  constructor(
    protected ctx: unknown,
    protected env: Env,
  ) {}
}

export class DurableObject<Env = unknown> {
  constructor(
    protected ctx: unknown,
    protected env: Env,
  ) {}
}

export const env = {};
