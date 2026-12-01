import { ProductIdentity } from "./product-identity.js"

const productPrefix = `${ProductIdentity.envPrefix}_`
const upstreamPrefix = `${ProductIdentity.upstreamEnvPrefix}_`

// These values select private data, credentials or executables. Only the product that owns
// them may supply them. Leave foreign variables intact for other applications launched by the user.
const privateSettings = new Set([
  "API_KEY",
  "AUTH_CONTENT",
  "CLI_CONFIG_CONTENT",
  "CONFIG",
  "CONFIG_CONTENT",
  "CONFIG_DIR",
  "DB",
  "DIR",
  "DISABLE_CHANNEL_DB",
  "MODELS_PATH",
  "PASSWORD",
  "SERVER_PASSWORD",
  "TEST_HOME",
  "WORKTREE",
  "WORKTREE_PATH",
  "WORKTREE_BASE",
  "SSH_ASKPASS_TOKEN",
  "NODE_PTY_PATH",
  "PTY_BIN",
  "PTY_HANDOFF",
  "SSH_ASKPASS_PORT",
])

export function productEnv(suffix: string): string | undefined {
  return (
    process.env[productPrefix + suffix] ??
    (privateSettings.has(suffix) ? undefined : process.env[upstreamPrefix + suffix])
  )
}

export function syncProductEnv(env: NodeJS.ProcessEnv = process.env) {
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(productPrefix) || value === undefined) continue
    const suffix = key.slice(productPrefix.length)
    if (!privateSettings.has(suffix)) env[upstreamPrefix + suffix] = value
  }
  return env
}

syncProductEnv()
