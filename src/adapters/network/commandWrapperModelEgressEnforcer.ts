import type { ModelEgressEnforcer } from "./modelEgressGuard.js";

export interface CommandWrapperModelEgressEnforcerOptions {
  readonly wrapperCommand: string;
  readonly wrapperArgs?: readonly string[];
}

export function createCommandWrapperModelEgressEnforcer(
  options: CommandWrapperModelEgressEnforcerOptions
): ModelEgressEnforcer {
  const executable = options.wrapperCommand.trim();

  if (executable.length === 0) {
    throw new Error("MODEL_EGRESS_WRAPPER_COMMAND must be a non-empty command");
  }

  const args = [...(options.wrapperArgs ?? [])];

  return async (input) => ({
    env: {
      MODEL_EGRESS_ALLOWLIST: input.allowlist.join(","),
      MODEL_EGRESS_POLICY_MODE: "command-wrapper"
    },
    commandWrapper: {
      executable,
      args: [...args, "--"]
    },
    async dispose() {
      // The wrapper owns process-scoped enforcement for the child command.
    }
  });
}
