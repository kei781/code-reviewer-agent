import { spawn } from "node:child_process";
import { getProcessEnvironment, type ConfigEnvSource } from "../../shared/config.js";
import { log } from "../../shared/log.js";

type CommandSpawnOptions = { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly windowsHide: true };

export interface SpawnedCommandProcess {
  readonly stdin: NodeJS.WritableStream | null;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  kill(signal: NodeJS.Signals): boolean;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number | null) => void): this;
}

export type CommandProcessSpawner = (
  executable: string,
  args: readonly string[],
  options: CommandSpawnOptions
) => SpawnedCommandProcess;

export interface CommandInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  // Idle timeout: the process is killed only after this many milliseconds elapse with
  // NO stdout/stderr output. Any output rearms the clock, so a command that keeps
  // streaming progress stays alive regardless of total runtime; only a stalled
  // (silent) command is terminated.
  readonly idleTimeoutMs?: number;
  readonly timeoutKillGraceMs?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly envMode?: "merge" | "replace";
  // Data to write to the child's stdin. When provided it is written and stdin is closed;
  // when omitted stdin is still closed immediately so headless CLIs (e.g. Claude Code in
  // --input-format stream-json mode) receive EOF at once instead of waiting on stdin.
  readonly stdin?: string;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandRunner {
  run(command: CommandInvocation): Promise<CommandResult>;
}

export interface NodeCommandRunnerOptions {
  readonly defaultIdleTimeoutMs?: number;
  readonly defaultTimeoutKillGraceMs?: number;
  readonly baseEnv?: ConfigEnvSource;
  readonly spawnProcess?: CommandProcessSpawner;
}

// Default idle window (no-output) before a command is considered stalled.
const defaultCommandIdleTimeoutMs = 120_000;
const defaultTimeoutKillGraceMs = 5_000;

export function createNodeCommandRunner(options: NodeCommandRunnerOptions = {}): CommandRunner {
  const baseEnv = options.baseEnv ?? getProcessEnvironment();
  const spawnProcess = options.spawnProcess ?? spawnNodeCommand;

  return {
    run(command) {
      return runNodeCommand(
        command,
        options.defaultIdleTimeoutMs ?? defaultCommandIdleTimeoutMs,
        options.defaultTimeoutKillGraceMs ?? defaultTimeoutKillGraceMs,
        baseEnv,
        spawnProcess
      );
    }
  };
}

function runNodeCommand(
  command: CommandInvocation,
  defaultIdleTimeoutMs: number,
  defaultKillGraceMs: number,
  baseEnv: ConfigEnvSource,
  spawnProcess: CommandProcessSpawner
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    log("Running command", {
      level: "debug",
      metadata: {
        executable: command.executable,
        args: command.args,
        cwd: command.cwd
      }
    });

    const child = spawnProcess(command.executable, command.args, buildSpawnOptions(command, baseEnv));
    const idleTimeoutMs = command.idleTimeoutMs ?? defaultIdleTimeoutMs;
    const killGraceMs = command.timeoutKillGraceMs ?? defaultKillGraceMs;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = (): void => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
    };

    const onIdleTimeout = (): void => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, killGraceMs);
    };

    // Measure the deadline from the last byte of output rather than from spawn: every
    // stdout/stderr chunk rearms the timer, so a command that keeps producing output is
    // never killed for running long. Only a command that goes silent for the full idle
    // window is terminated. Once we have started killing (timedOut), late output must
    // not revive the process, so the timer is not rearmed.
    const rearmIdleTimer = (): void => {
      if (timedOut) {
        return;
      }
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
      }
      idleTimer = setTimeout(onIdleTimeout, idleTimeoutMs);
    };

    rearmIdleTimer();

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      rearmIdleTimer();
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      rearmIdleTimer();
    });
    child.on("error", (error) => {
      clearTimers();
      reject(error);
    });
    child.on("close", (code) => {
      clearTimers();
      resolve({
        exitCode: timedOut ? 124 : code ?? 1,
        stdout,
        stderr: timedOut ? `${stderr}\nCommand timed out after ${idleTimeoutMs}ms of inactivity`.trim() : stderr
      });
    });

    writeChildStdin(child, command.stdin);
  });
}

function writeChildStdin(child: SpawnedCommandProcess, input: string | undefined): void {
  const stdin = child.stdin;
  if (stdin === null || stdin === undefined) {
    return;
  }

  // Swallow EPIPE: the child may exit and close its stdin before we finish writing.
  stdin.on("error", () => undefined);

  if (input !== undefined) {
    stdin.write(input);
  }

  stdin.end();
}

function buildSpawnOptions(
  command: CommandInvocation,
  baseEnv: ConfigEnvSource
): { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly windowsHide: true } {
  const env = buildCommandEnvironment(command, baseEnv);

  return {
    windowsHide: true,
    ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
    ...(env === undefined ? {} : { env })
  };
}

function spawnNodeCommand(
  executable: string,
  args: readonly string[],
  options: CommandSpawnOptions
): SpawnedCommandProcess {
  const child = spawn(executable, [...args], options);

  if (child.stdout === null || child.stderr === null) {
    throw new Error("Command runner requires piped stdout and stderr");
  }

  return child as SpawnedCommandProcess;
}

function buildCommandEnvironment(
  command: CommandInvocation,
  baseEnv: ConfigEnvSource
): NodeJS.ProcessEnv | undefined {
  if (command.env === undefined) {
    return undefined;
  }

  if (command.envMode === "replace") {
    return { ...command.env };
  }

  return { ...baseEnv, ...command.env };
}
