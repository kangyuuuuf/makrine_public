import { createHash, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import process from 'node:process'
import { verifyTurnstile } from './turnstile.js'

const WINDOW_MS = 600_000
const MAX_ATTEMPTS = 10
const DUPLICATE_MS = 300_000

// One atomic sliding window across both forms and all serverless instances.
const LIMIT_SCRIPT = `
  local now = tonumber(ARGV[1])
  local window = tonumber(ARGV[2])
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - window)
  if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then
    local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    return tonumber(first[2]) + window - now
  end
  redis.call('ZADD', KEYS[1], now, ARGV[4])
  redis.call('PEXPIRE', KEYS[1], window)
  return 0
`
const RELEASE_SCRIPT = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
  end
  return 0
`

function redisClient() {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim()
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
  if (!url && !token) return null
  if (!url?.startsWith('https://') || !token) throw new Error('Incomplete Redis configuration')
  return async (command) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) throw new Error('Redis unavailable')
    const data = await response.json()
    if (data.error || !Object.hasOwn(data, 'result')) throw new Error('Redis command failed')
    return data.result
  }
}

// Bounded per-process fallback for deployments without shared storage.
const local = new Map()
function remember(key, value) {
  if (local.size >= 10000 && !local.has(key)) local.delete(local.keys().next().value)
  local.set(key, value)
}

async function rateLimit(redis, key) {
  const now = Date.now()
  if (redis) {
    const wait = await redis(['EVAL', LIMIT_SCRIPT, 1, key, now, WINDOW_MS, MAX_ATTEMPTS, randomUUID()])
    if (!Number.isFinite(wait)) throw new Error('Invalid rate limit result')
    return wait
  }
  const attempts = (local.get(key) || []).filter((time) => time > now - WINDOW_MS)
  if (attempts.length >= MAX_ATTEMPTS) return attempts[0] + WINDOW_MS - now
  remember(key, [...attempts, now])
  return 0
}

// Reserve before delivery. Only the owner can release a failed reservation.
async function reserve(redis, key) {
  const owner = randomUUID()
  if (redis) {
    const result = await redis(['SET', key, owner, 'NX', 'PX', DUPLICATE_MS])
    if (result === null) return null
    if (result !== 'OK') throw new Error('Invalid reservation result')
    return async () => {
      try {
        await redis(['EVAL', RELEASE_SCRIPT, 1, key, owner])
      } catch {
        console.error('Could not release form reservation. It will expire automatically.')
      }
    }
  }
  if (local.get(key)?.expires > Date.now()) return null
  remember(key, { owner, expires: Date.now() + DUPLICATE_MS })
  return () => {
    if (local.get(key)?.owner === owner) local.delete(key)
  }
}

function digest(values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

function fingerprint(action, payload) {
  const clean = (value) => String(value ?? '').trim().replace(/\s+/g, ' ')
  return digest([
    action, clean(payload.email).toLowerCase(),
    action === 'inquiry' ? payload.inquiryType : payload.customerType,
    action === 'inquiry' ? clean(payload.productId || payload.productName) : '',
    clean(payload.message),
  ])
}

export async function protectForm(req, action, payload) {
  if (payload.websiteUrl !== undefined && payload.websiteUrl !== '') {
    return { status: 400, message: 'Unable to accept this submission.' }
  }

  try {
    const redis = redisClient()
    const ip = process.env.VERCEL === '1' ? req.headers['x-vercel-forwarded-for'] : req.socket?.remoteAddress
    if (!isIP(ip)) throw new Error('Missing client address')
    const wait = await rateLimit(redis, 'makrine:ip:' + digest(ip))
    if (wait > 0) {
      return { status: 429, retryAfter: Math.ceil(wait / 1000), message: 'Too many submissions. Please try again in a few minutes.' }
    }
    // Cached versions of the form use the old JSON field name.
    const token = payload['cf-turnstile-response'] ?? payload.turnstileToken
    if (!await verifyTurnstile(token, action, ip)) {
      return { status: 403, message: 'Verification failed. Refresh the page and try again.' }
    }
    const release = await reserve(redis, 'makrine:form:' + fingerprint(action, payload))
    if (!release) {
      return { status: 409, message: 'This request was submitted recently. Please wait five minutes before submitting it again.' }
    }
    return { release }
  } catch (error) {
    console.error('Form protection unavailable', action, error.name)
    return { status: 503, message: 'Verification unavailable. Please retry or email sales@makrine.com.' }
  }
}
