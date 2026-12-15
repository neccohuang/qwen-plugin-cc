// @ts-check
// Placeholder for an OpenCode-based runtime. Not implemented in Phase 1: the
// Claude Code headless runtime was verified to satisfy every requirement, so
// this provider fails closed instead of pretending to work.
export const opencodeProvider = {
  name: "opencode",
  detect() {
    return { available: false, error: "the opencode runtime provider is not implemented yet (Phase 1 ships claude-code only)" };
  },
  async run() {
    throw new Error("the opencode runtime provider is not implemented");
  },
  describeFailure() {
    return "the opencode runtime provider is not implemented";
  },
};
