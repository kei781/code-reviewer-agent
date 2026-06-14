export type AgentEnvironmentSource = Readonly<Record<string, string | undefined>>;

const localToolEnvironmentKeys = new Set([
  "APPDATA",
  "COMSPEC",
  "HOME",
  "LANG",
  "LOCALAPPDATA",
  "LOGNAME",
  "PATH",
  "Path",
  "ProgramData",
  "SECURITYSESSIONID",
  "SHELL",
  "SSH_AUTH_SOCK",
  "SystemDrive",
  "SystemRoot",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "USER",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "__CFBundleIdentifier",
  "__CF_USER_TEXT_ENCODING"
]);

const secretEnvironmentPattern = /(^|_)(KEY|PASSWORD|SECRET|TOKEN)($|_)/u;
const serverConfigurationPattern = /^(CLAUDE_CODE_|GITHUB_|MODEL_EGRESS_|REVIEW_SERVER_)/u;

export function isSecretEnvironmentKey(key: string): boolean {
  return secretEnvironmentPattern.test(key) || key.includes("PRIVATE_KEY");
}

export function buildAgentEnvironment(
  baseEnv: AgentEnvironmentSource,
  extraEnv: AgentEnvironmentSource = {}
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }

    if (!shouldKeepLocalToolEnvironmentKey(key)) {
      continue;
    }

    if (isSecretEnvironmentKey(key) || serverConfigurationPattern.test(key)) {
      continue;
    }

    env[key] = value;
  }

  for (const [key, value] of Object.entries(extraEnv)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }

  return env;
}

function shouldKeepLocalToolEnvironmentKey(key: string): boolean {
  return localToolEnvironmentKeys.has(key) || key.startsWith("LC_");
}
