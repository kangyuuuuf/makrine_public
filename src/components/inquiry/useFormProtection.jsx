import { useCallback, useRef, useState } from 'react'

// This public key belongs to the existing Makrine widget. Only the API holds its secret.
const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY?.trim() || '0x4AAAAAAHH-aRsY6jsEVH1V'
let scriptReady

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (!scriptReady) {
    scriptReady = new Promise((resolve, reject) => {
      const script = document.createElement('script')
      const fail = () => {
        clearTimeout(timeout)
        script.remove()
        scriptReady = undefined
        reject(new Error('Unable to load verification.'))
      }
      const timeout = setTimeout(fail, 15000)
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
      script.async = true
      script.defer = true
      script.onerror = fail
      script.onload = () => {
        clearTimeout(timeout)
        if (window.turnstile) resolve(window.turnstile)
        else fail()
      }
      document.head.appendChild(script)
    })
  }
  return scriptReady
}

export function useFormProtection(action) {
  const [token, setToken] = useState('')
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const trap = useRef(null)
  const widgetId = useRef(null)

  const reset = useCallback(() => {
    setToken('')
    setFailed(false)
    if (widgetId.current != null) {
      try {
        window.turnstile.reset(widgetId.current)
        return
      } catch {
        // Recover if the embed was removed or the script stopped responding.
      }
    }
    setAttempt((n) => n + 1)
  }, [])

  // React 19 calls the cleanup when a modal closes or a new attempt mounts.
  const mount = useCallback((container) => {
    let active = true
    let widget
    function fail() {
      if (!active) return
      setToken('')
      setFailed(true)
    }
    loadTurnstile().then((api) => {
      if (!active) return
      widget = api.render(container, {
        sitekey: siteKey,
        action,
        size: container.clientWidth < 300 ? 'compact' : 'flexible',
        'response-field': false,
        callback: (value) => {
          if (!active) return
          setFailed(false)
          setToken(value)
        },
        'refresh-expired': 'auto',
        'expired-callback': () => { if (active) setToken('') },
        'timeout-callback': fail,
        'error-callback': fail,
      })
      if (widget == null) fail()
      else widgetId.current = widget
    }).catch(fail)
    return () => {
      active = false
      widgetId.current = null
      if (widget != null) window.turnstile?.remove(widget)
      setToken('')
      setFailed(false)
    }
  }, [action])

  function getFields() {
    return {
      websiteUrl: trap.current?.value ?? '',
      'cf-turnstile-response': token,
    }
  }

  const fields = (
    <>
      <div aria-hidden="true" className="absolute -left-[10000px] h-px w-px overflow-hidden">
        <label>Leave this field blank
          <input ref={trap} name="websiteUrl" type="text" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
      <div className="mt-3">
        <div key={attempt} ref={mount} />
        {failed && (
          <p role="alert" className="text-sm">
            Verification unavailable. <button type="button" className="underline" onClick={reset}>Retry verification</button>
            {' '}or email sales@makrine.com.
          </p>
        )}
      </div>
    </>
  )

  return { fields, ready: Boolean(token), getFields, reset }
}
