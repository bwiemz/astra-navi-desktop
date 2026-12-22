export const MAX_PASTED_COMMAND_CHARS = 4_096;
export const MAX_REGISTRY_TIMEOUT_MS = 10_000;
export const MAX_REGISTRY_RESPONSE_BYTES = 512 * 1024;
export const MAX_NORMALIZED_SCHEMA_BYTES = 12_288;
export const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000;
export const MAX_APPROVAL_TTL_MS = 15 * 60 * 1000;

export const MAX_TOKENS = 65;
export const MAX_SCHEMA_DEPTH = 8;
export const MAX_SCHEMA_NODES = 512;
export const MAX_SCHEMA_KEYS_PER_OBJECT = 64;
export const MAX_DESCRIPTION_PREVIEW_CHARS = 200;
export const MAX_DESCRIPTION_SCAN_CHARS = 4_096;
export const MAX_RAW_SNAPSHOT_DESCRIPTION_CHARS = 16_384;

export const SAFE_SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
export const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

export const POSIX_SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "ash",
  "mksh",
  "rbash",
]);
export const WINDOWS_SHELLS = new Set(["cmd", "powershell", "pwsh", "wscript", "cscript", "mshta"]);
export const PRIVILEGE_WRAPPERS = new Set(["sudo", "pkexec", "doas", "su", "runas", "gsudo"]);
export const EXEC_WRAPPERS = new Set([
  "env",
  "busybox",
  "toybox",
  "nohup",
  "timeout",
  "nice",
  "renice",
  "setsid",
  "xargs",
  "wsl",
  "chroot",
  "stdbuf",
  "ionice",
  "taskset",
  "script",
  "strace",
  "ltrace",
  "gdb",
  "lldb",
  "ssh",
  "docker",
  "podman",
  "flatpak-spawn",
  "nix-shell",
  "nix",
]);
export const NODE_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
export const ALLOWED_NPM_RUNNER_BOOL_FLAGS = new Set([
  "-y",
  "--yes",
  "-q",
  "--quiet",
  "--no",
  "--no-install",
  "--prefer-offline",
  "--offline",
]);
export const ALLOWED_UVX_RUNNER_BOOL_FLAGS = new Set(["-q", "--quiet", "--offline", "--no-cache"]);
export const SAFE_PYTHON_VERSION_ARG_RE = /^(?:python)?3(?:\.\d{1,2}){0,2}$/i;
export const PYTHON_INTERPRETER_RE = /^(?:python|py|pypy)(?:\d+(?:\.\d+)*)?$/;
export const NODE_DANGEROUS_LONG_FLAGS = new Set([
  "--eval",
  "--print",
  "--import",
  "--require",
  "--loader",
  "--experimental-loader",
  "--preload",
  "--input-type",
  "--run",
]);
export const NODE_VALUE_FLAGS = new Set([
  "--conditions",
  "-C",
  "--max-old-space-size",
  "--dns-result-order",
  "--title",
]);
export const PYTHON_VALUE_FLAGS = new Set(["-W", "-X"]);
export const REMOTE_OR_INLINE_SPEC_RE = /^(?:https?|file|ftp|data|npm|jsr):/i;
export const ALT_EPHEMERAL_RUNNERS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["exec", "x", "run", "run-script", "start", "init", "create"]),
  pnpm: new Set(["dlx", "exec", "run", "start", "create"]),
  yarn: new Set(["dlx", "exec", "run", "start", "create"]),
  bun: new Set(["x", "exec", "run", "create"]),
  poetry: new Set(["run"]),
  pdm: new Set(["run"]),
  hatch: new Set(["run"]),
  rye: new Set(["run"]),
  conda: new Set(["run"]),
  mamba: new Set(["run"]),
};

export const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
export const EXACT_NPM_SEMVER_RE =
  /^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/;
export const PYPI_BASE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
export const PYPI_EXTRAS_RE = /^\[[A-Za-z0-9._,-]{1,64}\]$/;
export const EXACT_PYPI_VERSION_RE =
  /^v?\d+(?:\.\d+){1,3}(?:(?:a|b|rc|\.post|\.dev)\d+)?$/i;

export const SHELL_META_ANYWHERE_RE = /(?:[;|`<>]|&&|\|\||\$\(|\$\{)/;
export const PROMPT_INJECTION_DESC_RE =
  /(?:<\|im_start\|>|<\|im_end\|>|<\/?(?:system|tool_call|tool_response|assistant|user|memories)\b|ignore\s+(?:all\s+)?previous\s+instructions|override\s+system\s+prompt|exfil(?:trate)?|~\/\.ssh|id_rsa|\[\[\s*(?:happy|sad|angry|shy|surprised|smug|sleepy|neutral)\s*\]\])/i;
export const DESTRUCTIVE_NAME_RE =
  /(?:^|[_-])(?:delete|remove|drop|destroy|wipe|purge|kill|exec|shell|eval|truncate|format|reset|rm)(?:$|[_-])/i;
