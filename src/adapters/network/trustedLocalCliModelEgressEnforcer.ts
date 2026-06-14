import type { ModelEgressEnforcer } from "./modelEgressGuard.js";

export function createTrustedLocalCliModelEgressEnforcer(): ModelEgressEnforcer {
  return async () => ({
    env: {
      MODEL_EGRESS_POLICY_MODE: "trusted-local-cli"
    },
    async dispose() {
      // Local CLI authentication and process egress are owned by the host runtime.
    }
  });
}
