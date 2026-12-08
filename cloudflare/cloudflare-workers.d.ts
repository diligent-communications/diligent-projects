declare module 'cloudflare:workers' {
  export class DurableObject<TEnv = unknown> {
    protected readonly ctx: unknown;
    protected readonly env: TEnv;
    constructor(ctx: unknown, env: TEnv);
  }
}
