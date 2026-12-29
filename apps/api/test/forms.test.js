import { strict as assert } from 'node:assert'
import { registerHooks } from 'node:module'
import process from 'node:process'
import { beforeEach, test } from 'node:test'

// Run the actual handlers without any production credentials or network calls.
const mailStub = `
  export class Resend {
    emails = { send: (mail) => fetch('mock:mail', mail) }
  }
`
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== 'resend') return nextResolve(specifier, context)
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mailStub) }
  },
})
const { default: contact } = await import('../api/send-contact-message.js')
const { default: inquiry } = await import('../api/send-inquiry.js')
const { default: alias } = await import('../api/inquiry.js')
hook.deregister()

const common = {
  email: 'buyer@example.com', firstName: 'A', lastName: 'B', companyName: 'Company',
  websiteUrl: '', 'cf-turnstile-response': 'valid', message: 'Please quote',
}
const quote = { ...common, inquiryType: 'quotation', productName: 'Product', productId: '99' }
const message = { ...common, customerType: 'ship-agent' }
const sent = []
let client
let verification
let emailErrorAt

beforeEach((t) => {
  client = '192.0.2.' + (client ? Number(client.split('.').pop()) + 1 : 1)
  sent.length = 0
  emailErrorAt = 0
  verification = { success: true, hostname: 'www.makrine.com', action: 'inquiry' }
  Object.assign(process.env, {
    RESEND_API_KEY: 'mock', RESEND_FROM_EMAIL: 'sender@example.com', RESEND_TO_EMAIL: 'sales@example.com',
    VERCEL: '1', VERCEL_ENV: 'production', TURNSTILE_SECRET: 'test', TURNSTILE_SECRET_KEY: '',
    TURNSTILE_HOSTNAMES: 'www.makrine.com', UPSTASH_REDIS_REST_URL: '', UPSTASH_REDIS_REST_TOKEN: '',
  })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === 'mock:mail') {
      sent.push(options)
      return { error: sent.length === emailErrorAt ? { message: 'Rejected' } : null }
    }
    assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
    assert.equal(options.method, 'POST')
    assert.equal(options.body.get('remoteip'), client)
    assert.equal(options.body.get('secret'), 'test')
    assert.equal(options.body.get('response'), 'valid')
    return Response.json(verification)
  })
})

async function post(handler, body) {
  const res = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; return this },
    status(code) { this.code = code; return this },
    end(json) { this.body = JSON.parse(json) },
  }
  await handler({ method: 'POST', body, headers: { 'x-vercel-forwarded-for': client } }, res)
  return res
}

test('both forms and the old inquiry route reject traps and missing tokens', async () => {
  for (const [handler, body] of [[contact, message], [inquiry, quote], [alias, quote]]) {
    assert.equal((await post(handler, { ...body, websiteUrl: 'filled' })).code, 400)
    assert.equal((await post(handler, { ...body, 'cf-turnstile-response': undefined })).code, 403)
    assert.equal((await post(handler, { ...body, 'cf-turnstile-response': ' ' })).code, 403)
    assert.equal((await post(handler, { ...body, 'cf-turnstile-response': 'x'.repeat(2049) })).code, 403)
  }
  assert.equal(sent.length, 0)
})

test('rejects a failed challenge, another hostname, or a different action', async () => {
  verification.success = false
  assert.equal((await post(inquiry, quote)).code, 403)
  verification.success = true
  assert.equal((await post(contact, message)).code, 403)
  verification.hostname = 'example.com'
  assert.equal((await post(alias, quote)).code, 403)
  assert.equal(sent.length, 0)
})

test('configured verification fails closed on outages and missing secrets', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline') })
  assert.equal((await post(inquiry, quote)).code, 403)
  delete process.env.TURNSTILE_SECRET
  assert.equal((await post(inquiry, quote)).code, 503)
  assert.equal(sent.length, 0)
})

test('production rejects local hosts and an empty allowlist, and requires boolean success', async () => {
  verification.success = 'true'
  assert.equal((await post(inquiry, quote)).code, 403)
  verification.success = true
  process.env.TURNSTILE_HOSTNAMES = ''
  assert.equal((await post(inquiry, quote)).code, 403)
  process.env.TURNSTILE_HOSTNAMES = 'localhost,127.0.0.1,www.makrine.com'
  for (const host of ['localhost', '127.0.0.1', 'other.makrine.com']) {
    verification.hostname = host
    assert.equal((await post(inquiry, quote)).code, 403)
  }
  assert.equal(sent.length, 0)
})

test('a simulated Siteverify replay rejection blocks mail even for a different product', async () => {
  assert.equal((await post(inquiry, { ...quote, productId: 'first' })).code, 200)
  verification = { success: false, 'error-codes': ['timeout-or-duplicate'] }
  assert.equal((await post(alias, { ...quote, productId: 'second' })).code, 403)
  assert.equal(sent.length, 2)
})

test('cached JSON field and previous secret binding still require Siteverify', async () => {
  delete process.env.TURNSTILE_SECRET
  process.env.TURNSTILE_SECRET_KEY = 'test'
  verification.action = 'contact'
  const old = { ...message, message: 'cached', 'cf-turnstile-response': undefined, turnstileToken: 'valid' }
  assert.equal((await post(contact, old)).code, 200)
  verification.success = false
  assert.equal((await post(contact, old)).code, 403)
  assert.equal(sent.length, 1)
})

test('concurrent duplicates share a reservation across aliases, different products pass', async () => {
  const results = await Promise.all([post(inquiry, quote), post(alias, {
    ...quote, email: 'BUYER@example.com', message: ' Please   quote ',
  })])
  assert.deepEqual(results.map(r => r.code).sort(), [200, 409])
  assert.equal(sent.length, 2)
  assert.equal((await post(inquiry, { ...quote, productId: '100' })).code, 200)
  assert.equal(sent.length, 4)
})

test('receipt failure does not repeat the internal inquiry', async () => {
  emailErrorAt = 2
  const body = { ...quote, productId: 'receipt' }
  assert.equal((await post(inquiry, body)).code, 200)
  assert.equal((await post(alias, body)).code, 409)
  assert.equal(sent.length, 2)
})

test('a failed internal email releases the reservation and sends no receipt', async () => {
  const body = { ...quote, productId: 'retry' }
  emailErrorAt = 1
  assert.equal((await post(inquiry, body)).code, 502)
  assert.equal(sent.length, 1)
  assert.equal((await post(alias, body)).code, 200)
  assert.equal(sent.length, 3)
})

test('contact can retry a failed send and resubmit after five minutes', async (t) => {
  verification.action = 'contact'
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now)
  emailErrorAt = 1
  assert.equal((await post(contact, message)).code, 502)
  assert.equal((await post(contact, message)).code, 200)
  assert.equal((await post(contact, message)).code, 409)
  clock.mock.mockImplementation(() => now + 300000)
  assert.equal((await post(contact, message)).code, 200)
  assert.equal(sent.length, 3)
})

test('10 attempts per rolling 10 minutes, shared across forms', async (t) => {
  verification.action = 'contact'
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now)
  for (let i = 0; i < 10; i++) {
    assert.equal((await post(contact, { ...message, message: String(i) })).code, 200)
  }
  const blocked = await post(alias, quote)
  assert.equal(blocked.code, 429)
  assert.equal(blocked.headers['Retry-After'], '600')
  verification.action = 'inquiry'
  clock.mock.mockImplementation(() => now + 600000)
  assert.equal((await post(inquiry, { ...quote, productId: 'window' })).code, 200)
})

test('Redis commands use hashed keys, enforce duplicate locks, and stop on storage errors', async (t) => {
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.com'
  process.env.UPSTASH_REDIS_REST_TOKEN = 'token'
  const commands = []
  const answers = [0, 'OK', 0, null, 2000]
  const original = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url !== process.env.UPSTASH_REDIS_REST_URL) return original(url, options)
    assert.equal(options.headers.Authorization, 'Bearer token')
    commands.push(JSON.parse(options.body))
    return answers.length ? Response.json({ result: answers.shift() }) : Response.error()
  })
  assert.equal((await post(inquiry, quote)).code, 200)
  assert.equal((await post(alias, quote)).code, 409)
  assert.equal((await post(contact, message)).code, 429)
  assert.equal((await post(contact, message)).code, 503)
  assert.equal(commands[1][1], commands[3][1])
  assert.deepEqual(commands[1].slice(3), ['NX', 'PX', 300000])
  for (const value of [client, quote.email, quote.message]) assert(!JSON.stringify(commands).includes(value))
  assert.equal(sent.length, 2)
})
