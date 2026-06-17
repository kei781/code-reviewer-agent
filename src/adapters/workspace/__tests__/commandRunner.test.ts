import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createNodeCommandRunner } from "../commandRunner.js";

const envExpression = 'globalThis["process"].env';

function envProbeScript(keys: readonly string[]): string {
  return [
    `const env = ${envExpression};`,
    `const keys = ${JSON.stringify(keys)};`,
    "const result = Object.fromEntries(keys.map((key) => [key, env[key] ?? null]));",
    "globalThis.process.stdout.write(JSON.stringify(result));"
  ].join("\n");
}

describe("createNodeCommandRunner", () => {
  it("replaces the process environment when envMode is replace", async () => {
    const runner = createNodeCommandRunner({
      baseEnv: {
        PATH: "base-path",
        SECRET_TOKEN: "server-secret"
      }
    });

    const result = await runner.run({
      executable: process.execPath,
      args: ["-e", envProbeScript(["SECRET_TOKEN", "SAFE_VALUE"])],
      envMode: "replace",
      env: {
        SAFE_VALUE: "allowed"
      }
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout) as unknown, {
      SECRET_TOKEN: null,
      SAFE_VALUE: "allowed"
    });
  });

  it("keeps merge mode as the default for non-agent commands", async () => {
    const runner = createNodeCommandRunner({
      baseEnv: {
        PATH: "base-path",
        EXISTING_VALUE: "inherited"
      }
    });

    const result = await runner.run({
      executable: process.execPath,
      args: ["-e", envProbeScript(["PATH", "EXISTING_VALUE", "SAFE_VALUE"])],
      env: {
        SAFE_VALUE: "allowed"
      }
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout) as unknown, {
      PATH: "base-path",
      EXISTING_VALUE: "inherited",
      SAFE_VALUE: "allowed"
    });
  });

  it("escalates timed out commands to SIGKILL when SIGTERM does not close the process", async () => {
    const killSignals: string[] = [];
    const runner = createNodeCommandRunner({
      baseEnv: {},
      defaultTimeoutKillGraceMs: 1,
      spawnProcess() {
        const child = new EventEmitter() as EventEmitter & {
          readonly stdin: PassThrough;
          readonly stdout: PassThrough;
          readonly stderr: PassThrough;
          kill(signal: string): boolean;
        };

        Object.assign(child, {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill(signal: string) {
            killSignals.push(signal);
            if (signal === "SIGKILL") {
              setImmediate(() => child.emit("close", null));
            }

            return true;
          }
        });

        return child;
      }
    });

    const result = await runner.run({
      executable: "fake-command",
      args: [],
      idleTimeoutMs: 1
    });

    assert.deepEqual(killSignals, ["SIGTERM", "SIGKILL"]);
    assert.equal(result.exitCode, 124);
    assert.match(result.stderr, /Command timed out after 1ms of inactivity/u);
  });

  it("rearms the idle timeout on each output chunk so a streaming command is not killed", async () => {
    const killSignals: string[] = [];
    let child: EmulatedChild | undefined;
    const runner = createNodeCommandRunner({
      baseEnv: {},
      defaultTimeoutKillGraceMs: 1,
      spawnProcess() {
        const emulated = new EventEmitter() as EmulatedChild;
        Object.assign(emulated, {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill(signal: string) {
            killSignals.push(signal);
            if (signal === "SIGTERM") {
              setImmediate(() => emulated.emit("close", null));
            }

            return true;
          }
        });
        child = emulated;

        return emulated;
      }
    });

    // 80ms idle window. Emit five chunks 10ms apart (50ms of streaming): every gap is
    // far inside the window, so a correct idle timer never fires while output flows.
    const runPromise = runner.run({ executable: "fake-command", args: [], idleTimeoutMs: 80 });
    for (let index = 0; index < 5; index += 1) {
      await delay(10);
      child?.stdout.write(`chunk-${index}\n`);
    }
    // Output stops here; the rearmed idle timer should now fire ~80ms later and kill it.

    const result = await runPromise;

    assert.equal(result.exitCode, 124);
    assert.deepEqual(killSignals, ["SIGTERM"]);
    // The final chunk landed at ~50ms — well past the 80ms-from-spawn mark only because
    // the timer kept resetting. A fixed wall-clock timeout would have dropped it.
    assert.match(result.stdout, /chunk-4/u);
  });

  it("writes provided stdin to the child and closes the stream", async () => {
    const writes: string[] = [];
    let ended = false;
    const runner = createNodeCommandRunner({
      baseEnv: {},
      spawnProcess() {
        const stdin = new PassThrough();
        const child = new EventEmitter() as EmulatedChild;
        Object.assign(child, {
          stdin,
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => true
        });
        stdin.on("data", (chunk: Buffer) => writes.push(chunk.toString("utf8")));
        // Close only after stdin finishes, so the assertions observe the full write.
        stdin.on("finish", () => {
          ended = true;
          child.emit("close", 0);
        });

        return child;
      }
    });

    const result = await runner.run({
      executable: "claude",
      args: ["--print", "--input-format", "stream-json"],
      stdin: "{\"type\":\"user\"}\n"
    });

    assert.equal(result.exitCode, 0);
    assert.equal(writes.join(""), "{\"type\":\"user\"}\n");
    assert.equal(ended, true);
  });
});

type EmulatedChild = EventEmitter & {
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  kill(signal: string): boolean;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
