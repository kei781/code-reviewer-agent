import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createCommandWrapperModelEgressEnforcer } from "../commandWrapperModelEgressEnforcer.js";
import { createModelEgressGuard, type ModelEgressEnforcer } from "../modelEgressGuard.js";
import { createTrustedLocalCliModelEgressEnforcer } from "../trustedLocalCliModelEgressEnforcer.js";

describe("createModelEgressGuard", () => {
  it("fails closed when the model egress allowlist is empty", async () => {
    const guard = createModelEgressGuard({
      allowlist: [],
      async enforce() {
        throw new Error("should not run");
      }
    });

    await assert.rejects(() => guard.enter(), /MODEL_EGRESS_ALLOWLIST must contain at least one host/u);
  });

  it("prevents agent launch when enforcement fails", async () => {
    const calls: unknown[] = [];
    const guard = createModelEgressGuard({
      allowlist: ["provider-host.example"],
      async enforce(input) {
        calls.push(input);
        throw new Error("firewall unavailable");
      }
    });

    await assert.rejects(() => guard.enter(), /Failed to enforce model egress policy/u);
    assert.deepEqual(calls, [{ allowlist: ["provider-host.example"] }]);
  });

  it("returns session env and disposes the active policy", async () => {
    const calls: string[] = [];
    const enforce: ModelEgressEnforcer = async (input) => {
      calls.push(`enforce:${input.allowlist.join(",")}`);
      return {
        env: {
          MODEL_EGRESS_POLICY_ID: "policy-1"
        },
        async dispose() {
          calls.push("dispose");
        }
      };
    };
    const guard = createModelEgressGuard({
      allowlist: ["provider-host-1.example", "provider-host-2.example"],
      enforce
    });

    const session = await guard.enter();

    assert.deepEqual(session.env, {
      MODEL_EGRESS_POLICY_ID: "policy-1"
    });
    await session.dispose();
    assert.deepEqual(calls, ["enforce:provider-host-1.example,provider-host-2.example", "dispose"]);
  });

  it("allows trusted local CLI sessions without provider host config when explicitly configured", async () => {
    const guard = createModelEgressGuard({
      allowlist: [],
      requireAllowlist: false,
      enforce: createTrustedLocalCliModelEgressEnforcer()
    });

    const session = await guard.enter();

    assert.deepEqual(session.env, {
      MODEL_EGRESS_POLICY_MODE: "trusted-local-cli"
    });
    await session.dispose();
  });

  it("creates wrapper-backed sessions for runtime agent commands", async () => {
    const guard = createModelEgressGuard({
      allowlist: ["provider-host-1.example", "provider-host-2.example"],
      enforce: createCommandWrapperModelEgressEnforcer({
        wrapperCommand: "egress-wrapper",
        wrapperArgs: ["--strict"]
      })
    });

    const session = await guard.enter();

    assert.deepEqual(session.env, {
      MODEL_EGRESS_ALLOWLIST: "provider-host-1.example,provider-host-2.example",
      MODEL_EGRESS_POLICY_MODE: "command-wrapper"
    });
    assert.deepEqual(session.commandWrapper, {
      executable: "egress-wrapper",
      args: ["--strict", "--"]
    });
    await session.dispose();
  });
});
