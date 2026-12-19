# Security model

What Concord protects, where the trust boundaries sit, and which mechanisms enforce them.
Written for security reviewers and operators. Every claim is checked against the code; file
references point at the authoritative lines. For how to report a problem, see
[`SECURITY.md`](../SECURITY.md); for how the pieces fit together, see
[`ARCHITECTURE.md`](./ARCHITECTURE.md).

## What is being protected

- **Uploaded registers.** Who holds what: holder ids, units, accounts. This is the most
  sensitive data Concord stores, and it lives in the workspace databases.
- **Account credentials and sessions.** Emails, scrypt password hashes, session records,
  sign-up codes, invitation and password-reset tokens, all in the control database.
- **Reconciliation output.** Breaks, sign-off notes and audit exports derived from the above.

Concord never holds Stellar keys and never moves money. Chain data is read-only public input,
fetched outbound from RPC and Horizon.

## Trust boundaries

1. **Browser ↔ API.** The dashboard is a static page shell; every API call is a same-origin
   `fetch`. The boundary is enforced by the session cookie plus an origin check on each request
   (both below).
2. **Workspace ↔ workspace.** Each workspace is its own SQLite file, `orgs/<orgId>.db` under
   `CONCORD_DATA_DIR` (`services/api/src/tenants.ts`); accounts, sessions and invitations live
   separately in `control.db` (`services/api/src/config.ts`). A request is resolved to one
   workspace handle, so no query can cross database files.
3. **Server ↔ Stellar.** Outbound-only requests to RPC/Horizon. Chain responses are untrusted
   input to the indexer; nothing on-chain can call into Concord.
4. **Process ↔ host.** Anyone with the server's disk or environment variables is inside the
   boundary. `SECURITY.md` declares such findings out of scope; the section at the end of this
   document spells out what that access yields.

## Password storage

`services/api/src/security.ts`:

- scrypt with `N = 2^15, r = 8, p = 3` (the OWASP-recommended cost). The parameters travel in
  the stored hash (`scrypt$N$r$p$salt$key`), so the default can be raised later while old
  hashes still verify.
- Passwords are NFKC-normalised before hashing and must be 10–200 characters
  (`PASSWORD_MIN`/`PASSWORD_MAX`).
- At most two scrypt jobs run at once (`SLOTS = 2`); the rest queue. A burst of sign-in
  attempts therefore cannot starve Node's libuv thread pool for the rest of the process.
- Verification uses `timingSafeEqual`.

## Sessions and cookies

- A session token is 32 random bytes (`newToken`, `services/api/src/security.ts`). Only its
  SHA-256 is stored; the database never holds a usable token
  (`services/api/src/auth.ts`, `createSession`/`sessionByToken`).
- The session cookie is `__Host-concord_session` on https deployments: `HttpOnly`, `Secure`,
  `SameSite=Strict`, `Path=/` (`services/api/src/auth-api.ts`). The `__Host-` prefix stops a
  sibling subdomain planting a cookie of the same name. `Strict` is workable because the page
  shell is static and every API call is a same-origin fetch — no cross-site navigation ever
  needs to carry the session.
- The OAuth flow cookie `__Host-concord_oauth` is the one deliberate exception: `SameSite=Lax`,
  because it has to survive the navigation back from Google. It lives 10 minutes, is
  `HttpOnly`, and its payload (state, nonce, PKCE verifier) is HMAC-signed by `Signer`
  (`services/api/src/security.ts`), so a value planted from elsewhere is refused.

## Origin checks

Every state-changing API request (`POST`, `PUT`, `PATCH`, `DELETE`) must arrive with
`Sec-Fetch-Site: same-origin`; a client that does not send `Sec-Fetch-Site` must instead present
an `Origin` header equal to the configured `CONCORD_PUBLIC_URL`. Anything else is answered 403
(`services/api/src/api.ts`, `sameOrigin`). Together with `SameSite=Strict` this gives two
independent CSRF layers.

Response hardening on every page (`services/api/src/main.ts`): CSP with `default-src 'self'`,
`object-src 'none'`, `frame-ancestors 'none'`; `Strict-Transport-Security` for a year on https;
`Referrer-Policy: same-origin`.

## CSRF and cookie threat model

Five controls work together so no single browser quirk or client shortcut is relied on alone:

1. **Same-origin gate (`services/api/src/api.ts`).** Every non-`GET`/`HEAD`/`OPTIONS` request
   under `/api/*` must present `Sec-Fetch-Site: same-origin`, or (when `Sec-Fetch-Site` is
   absent) `Origin: <CONCORD_PUBLIC_URL>`.
2. **`SameSite=Strict` + `HttpOnly` + `Secure` + `__Host-` session cookie (`services/api/src/auth-api.ts`).**
   Browsers never attach the session cookie to cross-site navigations or form submissions,
   scripts cannot read it, and on HTTPS the `__Host-` prefix pins it to the exact host with
   `Path=/` and no `Domain` attribute.
3. **`SameSite=Lax` + HMAC-signed OAuth state cookie (`services/api/src/auth-api.ts`).**
   `__Host-concord_oauth` (10-minute `Max-Age`, `HttpOnly`, `Secure` on HTTPS) uses `SameSite=Lax`
   only so it survives the top-level redirect back from Google. Its sealed payload binds `state`,
   `nonce`, PKCE `verifier`, and optional `invite`/`code`/`link` to the browser that started the
   flow, and the cookie is deleted immediately on callback.
4. **Strict `application/json` media-type check (`jsonBody` in `services/api/src/auth-api.ts`).**
   Every JSON handler checks that the media type before any `;` parameter is exactly
   `application/json` (rejecting `text/plain`, `application/x-www-form-urlencoded`, and
   prefix-lookalikes with `400`), preventing HTML `<form>` submissions from being parsed as JSON.
5. **Workspace-context header (`x-concord-org`) and session rotation (`services/api/src/api.ts`, `services/api/src/auth-api.ts`).**
   Browser mutations (`Sec-Fetch-Site` present) must send `x-concord-org` matching the session's
   active workspace; any read or write carrying a stale `x-concord-org` is refused with `409`
   before touching workspace data. Re-authenticating revokes the previous session cookie.

### Attacks considered, controls, and tests

| Attack | Controls | Verified by test |
|---|---|---|
| **Cross-site form POST or cross-site `fetch`** (attacker page submits a form or fetch to `/api/*`) | `SameSite=Strict` omits the session cookie; same-origin check rejects missing/foreign `Sec-Fetch-Site` or `Origin` with `403`; `jsonBody` rejects non-`application/json` content types (`text/plain`, form-encoded) with `400`. | `services/api/test/tenancy.test.ts` — `"refuses state-changing requests that do not come from its own pages"`; `services/api/test/json-body-media-type.test.ts` — `"rejects %s rather than accepting a JSON prefix"` |
| **Sibling subdomain cookie tossing / fixation** (compromised `other.example.com` tries to set a domain cookie for `concord.example.com`) | On HTTPS, session and OAuth cookies use the `__Host-` prefix (`__Host-concord_session`, `__Host-concord_oauth`) with `Secure`, `Path=/`, and no `Domain`, so browsers refuse cookies set from sibling subdomains; sign-out deletes with matching attributes. | `services/api/test/tenancy.test.ts` — `"sets a session cookie script cannot read, and a stricter one over https"` and `"uses __Host- prefix on https cookies, deletes with matching attributes on sign-out, and omits Secure/prefix on http"` |
| **Login CSRF & OAuth callback hijack** (attacker forces a victim's browser to hit `/api/auth/signin` or `/api/auth/google/callback` with the attacker's credentials or code) | `/api/auth/signin` requires the same-origin gate and `application/json`; `/api/auth/google/callback` requires the HMAC-signed `__Host-concord_oauth` cookie with matching `state`, `nonce`, and PKCE `code_verifier`, and re-authentication revokes the prior session token. | `services/api/test/tenancy.test.ts` — `"rejects a forged state, a stale token and an unverified address"`; `services/api/test/session-rotation.test.ts` — `"revokes the previous cookie on signing in again"` |
| **Stale tab acting on the wrong workspace** (user switches workspaces in tab B, then clicks or fetches in tab A still showing workspace 1) | Browser mutations without `x-concord-org` are rejected with `409`; any request whose `x-concord-org` differs from `session.org.id` is rejected with `409` with no side effects. | `services/api/test/browser-org-header.test.ts` — `"rejects state changes lacking x-concord-org for browser requests"`; `services/api/test/tenancy.test.ts` — `"refuses a stale x-concord-org header on reads and writes with 409 without side effects"` |

### Out of scope for CSRF and cookie controls

- **Cross-site scripting (XSS):** JavaScript running in Concord's own origin automatically sends
  `Sec-Fetch-Site: same-origin`, `application/json`, and `x-concord-org`, and can invoke every
  API route even though `HttpOnly` hides the raw session cookie. XSS is prevented separately by
  React escaping, avoiding raw HTML injection, and the response CSP (`default-src 'self'`,
  `object-src 'none'`, `frame-ancestors 'none'`).
- **Malicious browser extensions:** Extensions with host permissions for Concord's origin can
  read and forge same-origin requests, headers, and DOM state; no HTTP cookie or CSRF mechanism
  can defend against code trusted by the user's browser.

## Rate limits

Fixed windows held in memory (`RateLimiter`, `services/api/src/security.ts`): one process
serves everything, so no shared store is needed. Expired windows are swept every 60 s; past
50,000 live keys the sweeper runs eagerly. Current values:

| Action | Keyed by | Limit |
|---|---|---|
| Sign-up | IP | 20 per 60 min |
| Sign-in attempts | IP | 20 per 10 min |
| Failed sign-ins | email and IP | 10 per 15 min from one address, so guessing at someone's email from elsewhere cannot lock them out; cleared by a successful sign-in |
| Failed sign-ins | email, any IP | 50 per 15 min in all, which still caps guessing spread over many addresses |
| Password change | user | 10 per 15 min |
| Invitation create/accept | IP | 20 per 10 min |
| Password reset | IP | 20 per 10 min |
| Google OAuth start/callback | IP | 30 per 10 min |
| Asset lookup | user | 30 per 60 s |
| Watch / unwatch asset | user | 20 per 10 min |
| Manual sync | user | 60 per 10 min |

Sources: `services/api/src/auth-api.ts` and `services/api/src/api.ts` (the `limit`/`throttle`
calls name each value). IP-keyed limits honour `CONCORD_TRUST_PROXY`
(`services/api/src/config.ts`): set it to exactly the number of reverse proxies you run, or
clients can spoof their IP for rate limiting — `SECURITY.md` repeats this warning.

## Google OAuth

Authorization-code flow with PKCE (`services/api/src/auth-api.ts`): a fresh random `state`,
`nonce` and verifier per attempt; the challenge is `S256` (SHA-256, base64url); the token
exchange sends the verifier. All three values ride in the signed, short-lived
`__Host-concord_oauth` cookie described above, so the callback can only complete in the browser
that started the flow.

### `id_token` trust assumption and its limits

In `/api/auth/google/callback` (`services/api/src/auth-api.ts`), Concord decodes the `id_token`
payload without verifying its JWS signature against Google's JWKS.

- **Why this is currently accepted:** Concord exchanges the authorization code directly with
  `https://oauth2.googleapis.com/token` over a server-to-server TLS connection (never accepting
  an `id_token` from the browser). Under OpenID Connect Core §3.1.3.7, TLS authentication of
  the token endpoint establishes the token's origin.
- **Claims checked:** Even without signature verification, the callback and `Auth.googleSignIn`
  (`services/api/src/auth.ts`) validate:
  - `iss` is `"https://accounts.google.com"` or `"accounts.google.com"`;
  - `aud` equals the configured `CONCORD_GOOGLE_CLIENT_ID`;
  - `exp` is present and not expired (`exp * 1000 >= Date.now()`);
  - `nonce` matches the value sealed in the `__Host-concord_oauth` cookie;
  - `sub` and `email` are present;
  - `email_verified` is strictly `true` (otherwise sign-in is rejected with `403`).
- **What invalidates this assumption:** Any intermediary that terminates TLS on outbound
  requests from Concord to `oauth2.googleapis.com` — such as an HTTPS-inspecting corporate
  egress proxy, a misconfigured/compromised token-endpoint proxy, or a rogue CA trusted by the
  host — could forge arbitrary `id_token` claims and sign in as any user. The assumption also
  does not hold if an `id_token` is ever accepted over a front-channel (browser) flow.
- **Planned hardening:** Verifying the `id_token` signature against Google's JWKS is tracked in
  [#689](https://github.com/useconcord/concord/issues/689).

## What an operator with disk access can do

Concord does not defend against its own host. Someone who can read `CONCORD_DATA_DIR` can:

- read every workspace database in full — registers, holder ids, balances, breaks, notes;
- read `control.db` — emails, scrypt password hashes, the SHA-256 hashes of session,
  invitation and reset tokens.

What they do **not** get from a copy of the files: passwords (scrypt at the cost above) or
usable session/invitation/reset tokens (only hashes are stored). Write access to the disk or
the environment is full compromise — rows can be inserted, the process restarted with a
different configuration — which is why `SECURITY.md` rules such findings out of scope and why
backups of the data directory deserve the same care as the live host.

## Non-goals

- **Denial of service by volume.** Concord is one process on one disk. The rate limits above
  bound abuse of expensive paths (scrypt, RPC syncs); they are not a DDoS defence.
- **Email.** Concord sends none. Invitation and password-reset links are shown to the operator
  to hand over out of band — treat them as secrets while they live.
- **Hiding which emails have an account, on open sign-up.** With `CONCORD_SIGNUP=open`, signing
  up with an address that already has an account answers 409 "An account with this email
  already exists". A neutral answer ("check your inbox") needs an email channel, and Concord
  sends none, so this is a deliberate choice: the person signing up has to be told. The exposure
  is bounded, not removed: sign-up is limited to 20 attempts per hour per address (table above),
  and sign-in itself gives one answer for an unknown email and a wrong password. Run
  `CONCORD_SIGNUP=code` if the list of accounts must not be probeable; without a valid code every
  email then gets the same 403. Pinned by `services/api/test/signup-enumeration.test.ts`.
- **Deployments that ignore the README.** On plain http the cookies drop `Secure` and the
  `__Host-` prefix and HSTS is off; run https behind a proxy and set `CONCORD_PUBLIC_URL`
  accordingly.

No holder names, addresses or balances in this document are real; none are invented either —
there are none.
