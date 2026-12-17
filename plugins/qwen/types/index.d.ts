// Values hooks/progress.mjs keeps in Claude Code's session state. Read by
// `claude plugin validate` and editors only.
export type ProgressJob = { id: string; label: string; elapsed: string };

declare module "claude-code" {
  interface PluginState {
    qwen: { jobs: ProgressJob[] };
  }
}
