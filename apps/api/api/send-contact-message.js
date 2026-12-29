import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { Resend } from 'resend'
import { protectForm } from '../lib/form-protection.js'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const REQUIRED_FIELDS = ['companyName', 'customerType', 'email', 'firstName', 'lastName']
const CUSTOMER_TYPE_LABEL = {
  distributor: 'Distributor',
  'ship-agent': 'Ship Agent',
  'service-station': 'Service Station',
  'end-user': 'End User',
}

function loadLocalEnvFallback() {
  if (String(process.env.RESEND_API_KEY || '').trim()) return
  const candidates = ['.env.local', '.env']

  for (const filename of candidates) {
    const filePath = path.join(process.cwd(), filename)
    if (!fs.existsSync(filePath)) continue

    const content = fs.readFileSync(filePath, 'utf8')
    const lines = content.split(/\r?\n/)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const separatorIndex = trimmed.indexOf('=')
      if (separatorIndex <= 0) continue

      const key = trimmed.slice(0, separatorIndex).trim()
      if (!key || process.env[key]) continue

      const rawValue = trimmed.slice(separatorIndex + 1).trim()
      process.env[key] = rawValue.replace(/^['"]|['"]$/g, '')
    }
  }
}

function json(res, status, payload) {
  res.status(status).setHeader('Content-Type', 'application/json; charset=utf-8').end(JSON.stringify(payload))
}

function setCorsHeaders(req, res) {
  const env = process.env
  const explicitOrigin = String(env.ALLOWED_ORIGIN || '').trim()
  const requestOrigin = String(req.headers.origin || '').trim()
  const allowOrigin = explicitOrigin || requestOrigin || '*'

  res.setHeader('Access-Control-Allow-Origin', allowOrigin)
  res.setHeader('Vary', 'Origin')
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
}

function normalizeBody(body) {
  if (!body) return null
  if (typeof body === 'string') {
    try {
      return JSON.parse(body)
    } catch {
      return null
    }
  }
  if (typeof body === 'object') return body
  return null
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object') return 'Invalid request payload.'
  for (const key of REQUIRED_FIELDS) {
    if (typeof payload[key] !== 'string' || !payload[key].trim()) return `Field "${key}" is required.`
  }
  if (payload.message != null && typeof payload.message !== 'string') return 'Invalid message.'
  if (!EMAIL_RE.test(String(payload.email).trim())) return 'A valid email is required.'
  if (!Object.hasOwn(CUSTOMER_TYPE_LABEL, payload.customerType)) return 'Invalid customer type.'
  return ''
}

function buildEmailHtml(payload) {
  const pairs = [
    ['Customer Type', CUSTOMER_TYPE_LABEL[payload.customerType]],
    ['Company Name', payload.companyName],
    ['First Name', payload.firstName],
    ['Last Name', payload.lastName],
    ['Email', payload.email],
    ['Message', payload.message || '-'],
    ['Newsletter', payload.newsletter ? 'Yes' : 'No'],
  ]
  return `
    <h2>New Contact Message</h2>
    <p>A new message was submitted from the website footer form.</p>
    <table cellpadding="8" cellspacing="0" border="1" style="border-collapse: collapse; font-family: Arial, sans-serif; font-size: 14px;">
      <tbody>
        ${pairs
          .map(
            ([label, value]) => `
              <tr>
                <td><strong>${escapeHtml(label)}</strong></td>
                <td>${escapeHtml(value)}</td>
              </tr>
            `,
          )
          .join('')}
      </tbody>
    </table>
  `
}

export default async function handler(req, res) {
  loadLocalEnvFallback()
  setCorsHeaders(req, res)

  if (req.method === 'OPTIONS') {
    return res.status(204).end()
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS')
    return json(res, 405, { message: 'Method not allowed.' })
  }

  const env = process.env
  const apiKey = env.RESEND_API_KEY
  const fromEmail = env.RESEND_FROM_EMAIL || 'onboarding@resend.dev'
  const toEmail = env.RESEND_TO_EMAIL || 'tech@makrine.com'
  if (!apiKey) return json(res, 500, { message: 'RESEND_API_KEY is not configured.' })

  const payload = normalizeBody(req.body)
  const validationMessage = validatePayload(payload)
  if (validationMessage) return json(res, 400, { message: validationMessage })

  const guard = await protectForm(req, 'contact', payload)
  if (guard.status) {
    if (guard.retryAfter) res.setHeader('Retry-After', String(guard.retryAfter))
    return json(res, guard.status, { message: guard.message })
  }

  try {
    const resend = new Resend(apiKey)
    const { error } = await resend.emails.send({
      from: fromEmail,
      to: [toEmail],
      replyTo: String(payload.email).trim(),
      subject: `[Website] New message from ${String(payload.companyName).trim()}`,
      html: buildEmailHtml(payload),
    })
    if (error) throw new Error('Message delivery failed.')
    return json(res, 200, { ok: true })
  } catch {
    await guard.release()
    return json(res, 502, { message: 'Message delivery failed. Please try again.' })
  }
}
