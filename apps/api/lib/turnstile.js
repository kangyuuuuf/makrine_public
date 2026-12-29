import process from 'node:process'

const defaultHosts = 'www.makrine.com,makrine.com'

export async function verifyTurnstile(token, action, clientIp) {
  if (typeof token !== 'string' || !token.trim() || token.length > 2048) return false

  const hosts = new Set((process.env.TURNSTILE_HOSTNAMES ?? defaultHosts)
    .split(',').map((host) => host.trim().toLowerCase()).filter(Boolean))
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production') {
    hosts.delete('localhost')
    hosts.delete('127.0.0.1')
    hosts.delete('::1')
    hosts.delete('[::1]')
  }
  if (!hosts.size) return false

  const secret = process.env.TURNSTILE_SECRET?.trim() || process.env.TURNSTILE_SECRET_KEY?.trim()
  if (!secret) throw new Error('Missing Turnstile secret')

  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token, remoteip: clientIp }),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    })
    if (!response.ok) return false
    const result = await response.json()
    return result?.success === true && result.action === action && hosts.has(result.hostname)
  } catch {
    return false
  }
}
