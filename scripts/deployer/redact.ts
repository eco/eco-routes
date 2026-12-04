/**
 * Everything the deployer prints or writes passes through `redact`: RPC and
 * explorer URLs may carry an API key, so any URL-shaped token goes, and so
 * does the value of every secret the environment holds.
 */
export const REDACTED_URL = '<redacted-url>'
export const REDACTED_SECRET = '<redacted>'

/** Environment variables whose values never appear in output */
export const SECRET_ENV = [
  'ALCHEMY_API_KEY',
  'ETHERSCAN_API_KEY',
  'BLOCKSCOUT_API_KEY',
] as const

const URL_TOKEN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi

export function redact(
  text: string,
  env: typeof process.env = process.env,
): string {
  const secrets = SECRET_ENV.map((name) => env[name]).filter(
    (value): value is string => Boolean(value && value.length >= 8),
  )

  return secrets.reduce(
    (redacted, secret) => redacted.split(secret).join(REDACTED_SECRET),
    text.replace(URL_TOKEN, REDACTED_URL),
  )
}

/** An error's message, redacted, without the stack or the provider's request dump */
export function describeError(error: unknown): string {
  const message =
    error instanceof Error
      ? 'shortMessage' in error && typeof error.shortMessage === 'string'
        ? error.shortMessage
        : error.message
      : String(error)

  return redact(message.split('\n')[0])
}
