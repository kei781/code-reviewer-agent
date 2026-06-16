export const requiredConfigKeys = [
  "REVIEW_SERVER_HOST",
  "REVIEW_SERVER_PORT",
  "REVIEW_SERVER_DATABASE_PATH",
  "REVIEW_SERVER_WORKSPACE_ROOT",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_WEBHOOK_SECRET",
  "CLAUDE_CODE_COMMAND",
  "CLAUDE_CODE_AUTH_MODE",
  "HUMAN_REVIEW_LABEL",
  "SECURITY_SENSITIVE_LABEL",
  "DO_NOT_MERGE_LABEL",
  "TRUSTED_REVIEWERS",
  "RISKY_PATH_PATTERNS"
] as const;

export type ConfigKey = (typeof requiredConfigKeys)[number];

export const optionalConfigKeys = [
  "REVIEW_REPO_ALLOWLIST",
  "MODEL_EGRESS_ALLOWLIST",
  "MODEL_EGRESS_WRAPPER_COMMAND",
  "MODEL_EGRESS_WRAPPER_ARGS_JSON",
  "CLAUDE_CODE_IDLE_TIMEOUT_MS"
] as const;
export type OptionalConfigKey = (typeof optionalConfigKeys)[number];

export type ConfigEnvSource = {
  readonly [key: string]: string | undefined;
};

// Idle timeout (ms) for the orchestrator/responder CLI: the run is killed only after this
// long with no output, not on total runtime. A streaming review can run as long as it keeps
// emitting; 5 minutes of silence is treated as a stall. Operators can tune it.
const defaultOrchestratorIdleTimeoutMs = 300_000;

export interface OrchestratorCliConfig {
  readonly command: string;
  readonly authMode: string;
  readonly idleTimeoutMs: number;
}

export type ModelEgressConfig =
  | {
      readonly mode: "trusted-local-cli";
    }
  | {
      readonly mode: "command-wrapper";
      readonly allowlist: readonly string[];
      readonly wrapper: {
        readonly command: string;
        readonly args: readonly string[];
      };
    };

export interface Config {
  readonly server: {
    readonly host: string;
    readonly port: number;
    readonly databasePath: string;
    readonly workspaceRoot: string;
  };
  readonly github: {
    readonly appId: string;
    readonly privateKeyPath: string;
    readonly webhookSecret: string;
  };
  readonly orchestrator: OrchestratorCliConfig;
  readonly modelEgress: ModelEgressConfig;
  // Optional repo scope. Empty = review ANY repo the GitHub App is installed on;
  // repo identity is taken per-event from the webhook payload, not from static config.
  readonly repoAllowlist: readonly string[];
  readonly policy: {
    readonly labels: {
      readonly humanReview: string;
      readonly securitySensitive: string;
      readonly doNotMerge: string;
    };
    readonly trustedReviewers: readonly string[];
    readonly riskyPathPatterns: readonly string[];
  };
}

export interface InvalidConfigValue {
  readonly key: ConfigKey | OptionalConfigKey;
  readonly reason: string;
}

export type ConfigLoadResult =
  | {
      readonly ok: true;
      readonly config: Config;
    }
  | {
      readonly ok: false;
      readonly missingKeys: readonly ConfigKey[];
      readonly invalidValues: readonly InvalidConfigValue[];
    };

export function loadConfig(): ConfigLoadResult {
  return loadConfigFromEnv(process.env);
}

export function getProcessEnvironment(): ConfigEnvSource {
  return process.env;
}

export function loadConfigFromEnv(env: ConfigEnvSource): ConfigLoadResult {
  const missingKeys = requiredConfigKeys.filter((key) => readEnvValue(env, key) === undefined);

  if (missingKeys.length > 0) {
    return { ok: false, missingKeys, invalidValues: [] };
  }

  const invalidValues: InvalidConfigValue[] = [];
  const port = readPositiveInteger(env, "REVIEW_SERVER_PORT", invalidValues);
  const repoAllowlist = readOptionalAllowlist(env, "REVIEW_REPO_ALLOWLIST", invalidValues);
  const modelEgress = readModelEgressConfig(env, invalidValues);
  const orchestratorIdleTimeoutMs = readOptionalPositiveInteger(
    env,
    "CLAUDE_CODE_IDLE_TIMEOUT_MS",
    defaultOrchestratorIdleTimeoutMs,
    invalidValues
  );

  if (
    invalidValues.length > 0 ||
    port === undefined ||
    repoAllowlist === undefined ||
    modelEgress === undefined ||
    orchestratorIdleTimeoutMs === undefined
  ) {
    return { ok: false, missingKeys: [], invalidValues };
  }

  return {
    ok: true,
    config: {
      server: {
        host: requiredValue(env, "REVIEW_SERVER_HOST"),
        port,
        databasePath: requiredValue(env, "REVIEW_SERVER_DATABASE_PATH"),
        workspaceRoot: requiredValue(env, "REVIEW_SERVER_WORKSPACE_ROOT")
      },
      github: {
        appId: requiredValue(env, "GITHUB_APP_ID"),
        privateKeyPath: requiredValue(env, "GITHUB_APP_PRIVATE_KEY_PATH"),
        webhookSecret: requiredValue(env, "GITHUB_WEBHOOK_SECRET")
      },
      orchestrator: {
        command: requiredValue(env, "CLAUDE_CODE_COMMAND"),
        authMode: requiredValue(env, "CLAUDE_CODE_AUTH_MODE"),
        idleTimeoutMs: orchestratorIdleTimeoutMs
      },
      modelEgress,
      repoAllowlist,
      policy: {
        labels: {
          humanReview: requiredValue(env, "HUMAN_REVIEW_LABEL"),
          securitySensitive: requiredValue(env, "SECURITY_SENSITIVE_LABEL"),
          doNotMerge: requiredValue(env, "DO_NOT_MERGE_LABEL")
        },
        trustedReviewers: readCsv(env, "TRUSTED_REVIEWERS"),
        riskyPathPatterns: readCsv(env, "RISKY_PATH_PATTERNS")
      }
    }
  };
}

function readEnvValue(env: ConfigEnvSource, key: ConfigKey | OptionalConfigKey): string | undefined {
  const value = env[key]?.trim();
  return value === "" ? undefined : value;
}

function requiredValue(env: ConfigEnvSource, key: ConfigKey): string {
  const value = readEnvValue(env, key);

  if (value === undefined) {
    throw new Error(`Missing required runtime config key: ${key}`);
  }

  return value;
}

function readCsv(env: ConfigEnvSource, key: ConfigKey): readonly string[] {
  return readCsvValue(requiredValue(env, key));
}

function readCsvValue(value: string): readonly string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function readModelEgressConfig(
  env: ConfigEnvSource,
  invalidValues: InvalidConfigValue[]
): ModelEgressConfig | undefined {
  const wrapperCommand = readEnvValue(env, "MODEL_EGRESS_WRAPPER_COMMAND");
  const allowlistRaw = readEnvValue(env, "MODEL_EGRESS_ALLOWLIST");
  const wrapperArgs = readOptionalStringArrayJson(env, "MODEL_EGRESS_WRAPPER_ARGS_JSON", invalidValues);

  if (wrapperArgs === undefined) {
    return undefined;
  }

  if (wrapperCommand === undefined && allowlistRaw === undefined) {
    return { mode: "trusted-local-cli" };
  }

  if (wrapperCommand === undefined) {
    invalidValues.push({
      key: "MODEL_EGRESS_WRAPPER_COMMAND",
      reason: "is required when MODEL_EGRESS_ALLOWLIST is set"
    });
    return undefined;
  }

  if (allowlistRaw === undefined) {
    invalidValues.push({
      key: "MODEL_EGRESS_ALLOWLIST",
      reason: "is required when MODEL_EGRESS_WRAPPER_COMMAND is set"
    });
    return undefined;
  }

  const allowlist = readCsvValue(allowlistRaw);
  if (allowlist.length === 0) {
    invalidValues.push({
      key: "MODEL_EGRESS_ALLOWLIST",
      reason: "must list at least one allowed egress host when wrapper mode is enabled"
    });
    return undefined;
  }

  return {
    mode: "command-wrapper",
    allowlist,
    wrapper: {
      command: wrapperCommand,
      args: wrapperArgs
    }
  };
}

function readOptionalAllowlist(
  env: ConfigEnvSource,
  key: OptionalConfigKey,
  invalidValues: InvalidConfigValue[]
): readonly string[] | undefined {
  const raw = env[key];

  // Unset or empty/whitespace-only: intentional repo-agnostic scope.
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }

  // Present and non-empty but no valid entries (e.g. ",," or " , "): the operator
  // tried to restrict scope — fail closed instead of silently allowing all repos.
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (entries.length === 0) {
    invalidValues.push({ key, reason: "is set but lists no valid owner/repo entries" });
    return undefined;
  }

  return entries;
}

function readOptionalStringArrayJson(
  env: ConfigEnvSource,
  key: OptionalConfigKey,
  invalidValues: InvalidConfigValue[]
): readonly string[] | undefined {
  const raw = env[key];

  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    invalidValues.push({ key, reason: "must be a JSON string array" });
    return undefined;
  }

  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    invalidValues.push({ key, reason: "must be a JSON string array" });
    return undefined;
  }

  return parsed;
}

function readPositiveInteger(
  env: ConfigEnvSource,
  key: ConfigKey,
  invalidValues: InvalidConfigValue[]
): number | undefined {
  const rawValue = requiredValue(env, key);
  const parsed = Number.parseInt(rawValue, 10);

  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed.toString() !== rawValue) {
    invalidValues.push({ key, reason: "must be a positive integer" });
    return undefined;
  }

  return parsed;
}

function readOptionalPositiveInteger(
  env: ConfigEnvSource,
  key: OptionalConfigKey,
  fallback: number,
  invalidValues: InvalidConfigValue[]
): number | undefined {
  const rawValue = readEnvValue(env, key);

  if (rawValue === undefined) {
    return fallback;
  }

  const parsed = Number.parseInt(rawValue, 10);

  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed.toString() !== rawValue) {
    invalidValues.push({ key, reason: "must be a positive integer (milliseconds)" });
    return undefined;
  }

  return parsed;
}
