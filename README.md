# React + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend using TypeScript with type-aware lint rules enabled. Check out the [TS template](https://github.com/vitejs/vite/tree/main/packages/create-vite/template-react-ts) for information on how to integrate TypeScript and [`typescript-eslint`](https://typescript-eslint.io) in your project.

## Deploy to GitHub Pages

This repository is configured with a GitHub Actions workflow:

- Workflow file: `.github/workflows/deploy-pages.yml`
- Trigger: push to `main`
- Output: deploys `dist/` to GitHub Pages

### One-time GitHub settings

1. Open repository **Settings** -> **Pages**.
2. Under **Build and deployment**, set **Source** to **GitHub Actions**.
3. Push to `main` (or run the workflow manually) to publish.

Site URL will be available under your repository's GitHub Pages address after deployment succeeds.

## Inquiry Email Integration (Resend)

This project includes API handlers for sending emails through Resend:

- `apps/api/api/send-inquiry.js` for catalog product inquiry emails
- `apps/api/api/send-contact-message.js` for footer "Leave a Message" emails

### Environment variables

Use the first three variables in the API environment and the last two for the frontend build. For local work use separate ignored `.env.local` files in `apps/api` and the repository root.

```bash
RESEND_API_KEY=your_resend_api_key
RESEND_FROM_EMAIL=onboarding@resend.dev
RESEND_TO_EMAIL=tech@makrine.com
VITE_INQUIRY_API_URL=https://your-api-domain.com/api/send-inquiry
VITE_CONTACT_API_URL=https://your-api-domain.com/api/send-contact-message
```

### Important for GitHub Pages

GitHub Pages is static hosting and does not run `api/*` functions.
Deploy both API handlers on a serverless platform (for example Vercel/Netlify), then point:

- `VITE_INQUIRY_API_URL` to `/api/send-inquiry`
- `VITE_CONTACT_API_URL` to `/api/send-contact-message`

### Form spam protection and rollout

The footer uses the Turnstile action `contact`. Both product pages use `inquiry`.
The API project root is `apps/api`. Deploy that entire directory, including `lib/`.
The legacy `/api/inquiry` route uses the same handler as `/api/send-inquiry`.

1. Use the existing Makrine widget. Its public site key is the frontend default.
   Leave `VITE_TURNSTILE_SITE_KEY` unset or empty unless a deployment needs its own
   widget. Check that the widget allows the frontend domain before rollout.
2. In the API hosting project's secret manager, set `TURNSTILE_SECRET` to the matching
   widget secret before deploying this backend. The previous `TURNSTILE_SECRET_KEY`
   binding is also accepted. Never place a secret in GitHub Pages, a `VITE_*` variable,
   or a tracked file. A missing secret stops mail delivery with HTTP 503.
3. The API defaults to the exact frontend hostnames `www.makrine.com,makrine.com`.
   Use `TURNSTILE_HOSTNAMES` for an explicit comma-separated allowlist per deployment.
   Exclude local hosts from production. For local testing, use a separate development
   widget and matching API configuration.
4. Publish the static site first so it sends `cf-turnstile-response` to the existing
   API, then deploy the configured API. Each form resets its own widget after an
   attempt. The server checks Siteverify success, the expected action and the hostname.
   Missing, invalid, expired or replayed tokens and Siteverify failures return 403.
5. In a controlled test environment, verify each endpoint with a fresh real token
   and expect 200. Replay the identical request and expect 403 with no extra email.
   Repeating the same content with a new valid token within five minutes returns 409.
   The automated tests simulate external services and cannot verify the deployed secret.

For shared limits set both `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`
in the API environment. Use a writable token with Lua support and a separate database
for staging. Without Redis, limits and duplicate checks apply to one warm API process.
Cold starts and separate instances reset or split those counters. Unavailable configured
storage returns 503 and stops email delivery.

- A filled `websiteUrl` trap is rejected before sending mail.
- Each IP gets 10 attempts per rolling 10 minutes across both forms. The next attempt
  returns 429 with a `Retry-After` header. Vercel deployments use the platform's
  `x-vercel-forwarded-for` header. Other hosts use the socket peer address.
  Configure trusted client IP extraction before using a different reverse proxy.
- A five-minute reservation covers the form, email, request type, product and message.
  Only hashes and limit or reservation metadata go to Redis. An internal email failure
  releases the reservation. A failed customer receipt is logged using the inquiry ID.
- Run `node --test apps/api/test/forms.test.js` from the repository root on Node 22.15+
  or 24+. Tests use simulated Cloudflare, Redis REST and email responses.
