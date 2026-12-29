import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { Resend } from 'resend'
import { protectForm } from '../lib/form-protection.js'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const REQUIRED_FIELDS = ['companyName', 'email', 'firstName', 'lastName', 'inquiryType', 'productName']
const INQUIRY_TYPE_LABEL = {
  quotation: 'Request a Quotation',
  product_info: 'Request Product Information',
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
  if (!Object.hasOwn(INQUIRY_TYPE_LABEL, payload.inquiryType)) return 'Invalid inquiry type.'
  return ''
}

function generateInquiryId() {
  const now = new Date()
  const date = now.toISOString().slice(0, 10).replace(/-/g, '')
  const random = Math.random().toString(36).slice(2, 8).toUpperCase()
  return `INQ-${date}-${random}`
}

function buildInternalEmailHtml(payload, inquiryId) {
  const pairs = [
    ['Inquiry ID', inquiryId],
    ['Inquiry Type', INQUIRY_TYPE_LABEL[payload.inquiryType]],
    ['Company Name', payload.companyName],
    ['First Name', payload.firstName],
    ['Last Name', payload.lastName],
    ['Email', payload.email],
    ['Product Name', payload.productName],
    ['Product ID', payload.productId || '-'],
    ['Message', payload.message || '-'],
  ]
  return `
    <h2>New Product Inquiry</h2>
    <p>A new inquiry was submitted from the catalog form.</p>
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

function buildCustomerEmailHtml(payload, inquiryId) {
  const firstName = String(payload.firstName || '').trim() || 'Customer'
  const inquiryType = INQUIRY_TYPE_LABEL[payload.inquiryType] || payload.inquiryType
  const productName = String(payload.productName || '-').trim() || '-'

  return `
    <p>Dear ${escapeHtml(firstName)},</p>
    <p>Thank you for contacting Makrine.</p>
    <p>We have received your inquiry and our team will get back to you shortly.</p>
    <p><strong>Inquiry Details:</strong></p>
    <ul>
      <li>Inquiry ID: ${escapeHtml(inquiryId)}</li>
      <li>Type: ${escapeHtml(inquiryType)}</li>
      <li>Product: ${escapeHtml(productName)}</li>
    </ul>
    <p>If you need to follow up, please reference your Inquiry ID and contact us at <a href="mailto:sales@makrine.com">sales@makrine.com</a>.</p>
    <p>Best regards,<br />Makrine Team</p>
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
  const apiKey = String(env.RESEND_API_KEY || '').trim()
  const fromEmail = String(env.RESEND_FROM_EMAIL || '').trim()
  const toEmail = String(env.RESEND_TO_EMAIL || '').trim() || 'tech@makrine.com'

  if (!apiKey) return json(res, 500, { message: 'RESEND_API_KEY is not configured.' })
  if (!fromEmail) return json(res, 500, { message: 'RESEND_FROM_EMAIL is not configured.' })

  const payload = normalizeBody(req.body)
  const validationMessage = validatePayload(payload)
  if (validationMessage) return json(res, 400, { message: validationMessage })

  const guard = await protectForm(req, 'inquiry', payload)
  if (guard.status) {
    if (guard.retryAfter) res.setHeader('Retry-After', String(guard.retryAfter))
    return json(res, guard.status, { message: guard.message })
  }

  const inquiryId = generateInquiryId()
  try {
    const resend = new Resend(apiKey)
    const { error } = await resend.emails.send({
      from: fromEmail,
      to: [toEmail],
      replyTo: payload.email.trim(),
      subject: `[Inquiry] ${inquiryId} - ${payload.productName.trim()}`,
      html: buildInternalEmailHtml(payload, inquiryId),
    })
    if (error) throw new Error('Inquiry delivery failed.')

    // Once sales has the inquiry, a receipt failure must not trigger a duplicate.
    try {
      const receipt = await resend.emails.send({
        from: fromEmail,
        to: [payload.email.trim()],
        subject: `We received your inquiry - ${inquiryId}`,
        html: buildCustomerEmailHtml(payload, inquiryId),
      })
      if (receipt.error) throw new Error('Receipt delivery failed.')
    } catch {
      console.error('Failed to send inquiry receipt.', { inquiryId })
    }
    return json(res, 200, { ok: true, inquiryId })
  } catch {
    await guard.release()
    return json(res, 502, { message: 'Inquiry delivery failed. Please try again.' })
  }
}
