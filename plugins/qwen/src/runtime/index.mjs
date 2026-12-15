// @ts-check
// Runtime provider registry. A provider must implement:
//   name: string
//   detect(config) -> { available, path?, version?, error? }
//   run(spec) -> Promise<Outcome>      (see providers/claude-code.mjs)
//   describeFailure(outcome) -> string|null
// so the rest of the plugin never depends on a specific agent CLI.
import { claudeCodeProvider } from "./providers/claude-code.mjs";
import { opencodeProvider } from "./providers/opencode.mjs";

const PROVIDERS = {
  "claude-code": claudeCodeProvider,
  opencode: opencodeProvider,
};

export function getProvider(name) {
  const p = PROVIDERS[name];
  if (!p) throw new Error(`unknown runtime provider: ${name}`);
  return p;
}

export function providerNames() {
  return Object.keys(PROVIDERS);
}
