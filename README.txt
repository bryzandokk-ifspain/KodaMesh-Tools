KODAMESH PORTPACK WEB — INSTALLATION
====================================

WHAT THIS PACKAGE CONTAINS
- public/: static website files for DigitalPlat htdocs.
- server/: private Node.js API and the PortPack conversion engine.
- render.yaml: optional Render deployment blueprint.
- .env.example: list of private environment variables. Rename/copy it to .env only on the backend host.

IMPORTANT ARCHITECTURE
DigitalPlat htdocs serves the public website only. It does not run this Node.js API on ordinary static hosting.
The Node server must run on a Node.js host such as Render. The browser sends the ZIP to that API.
Cloudflare Turnstile protects conversion requests. Its SITE KEY is public; its SECRET KEY stays on the backend.
The Roblox Open Cloud API key also stays on the backend and must never be uploaded to htdocs.

PART 1 — CLOUDFLARE TURNSTILE
1. Open https://dash.cloudflare.com/ and sign in.
2. Open Turnstile and choose Add widget.
3. Name it KodaMesh PortPack.
4. Choose Managed mode.
5. Add the hostname kodamesh.qd.je (hostname only, no https:// and no path).
6. Create the widget.
7. Copy both values:
   - Site key: public; goes in public/js/config.js and public/index.html.
   - Secret key: private; goes only in the backend environment variables.
Do not put the secret key in any file inside htdocs or in GitHub.

PART 2 — BACKEND HOST (RENDER)
1. Create a private GitHub repository and upload the CONTENTS of this project folder.
   Do not upload a filled .env file. Keep .env.example only as a template.
2. On Render, create a new Web Service from that repository.
3. Runtime: Node. Build command: npm install. Start command: npm start.
4. Set Node version 22.15.0 or newer (Node 22.15+ is required for the built-in zstd functions used here).
5. In Render Environment, add these variables:
   PORT=10000 (Render normally sets PORT itself; if Render supplies PORT, it takes precedence)
   ROBLOX_API_KEY=your Roblox Open Cloud key
   ROBLOX_CREATOR_ID=your Roblox user/group creator ID
   ROBLOX_IS_GROUP=false (use true if the creator is a group, following the original bot config)
   TURNSTILE_SECRET_KEY=the Cloudflare Turnstile SECRET key
   TURNSTILE_EXPECTED_HOSTNAME=kodamesh.qd.je
   CORS_ORIGIN=https://kodamesh.qd.je
   MAX_CONCURRENT_JOBS=1
6. Deploy. Copy the service URL, for example https://kodamesh-portpack-api.onrender.com.
7. Open https://YOUR-BACKEND.onrender.com/api/health. It should return JSON with success:true.
The free Render service may sleep when idle, so the first request can take longer. A sleeping/unavailable backend can cause a fetch error until it wakes.

PART 3 — CONFIGURE THE WEBSITE FILES
1. Open public/js/config.js.
2. Replace YOUR-BACKEND in API_BASE_URL with the real Render URL, without a trailing slash.
   Example: API_BASE_URL: "https://kodamesh-portpack-api.onrender.com"
3. Replace YOUR_CLOUDFLARE_TURNSTILE_SITE_KEY in TURNSTILE_SITE_KEY with your Site key.
4. In public/index.html, replace the data-sitekey value YOUR_CLOUDFLARE_TURNSTILE_SITE_KEY with the SAME Site key.
5. Save both files.

PART 4 — UPLOAD TO DIGITALPLAT
Upload ONLY the contents inside public/ to htdocs.
The final structure must be:
htdocs/
  index.html
  css/
    style.css
  js/
    config.js
    app.js
  assets/
    kodamesh-logo.webp
    fonts/
      Panton-BlackCaps.otf
      MinecraftBold-nMK1.otf
NEVER upload server/, node_modules/, .env, .env.example, package.json, or Roblox/Turnstile secret keys into htdocs.

PART 5 — TEST
1. Open https://kodamesh.qd.je in a private/incognito window.
2. Confirm the Cloudflare Turnstile widget appears.
3. Select a small resource-pack ZIP and complete the verification.
4. Click Port pack.
5. If the site says it cannot reach the server, check API_BASE_URL, the Render service status, /api/health, and CORS_ORIGIN.
6. If Cloudflare verification fails, check that the hostname in the Turnstile widget and TURNSTILE_EXPECTED_HOSTNAME are exactly kodamesh.qd.je.

SECURITY NOTES
- There is no visitor access-token field.
- The Roblox key and Turnstile secret are server-only environment variables.
- Turnstile verification is performed by the backend, not trusted from the browser.
- The API has per-IP request limits, an hourly conversion limit, a 100 MB upload limit and a one-job default concurrency limit.
- These protections reduce abuse but do not guarantee that a public endpoint can never be abused. Monitor usage and hosting costs. If abuse occurs, lower limits or add a stronger authenticated quota system.
- Do not expose private backend environment variables in frontend JavaScript, HTML, screenshots, public repositories or logs.

TROUBLESHOOTING
- Failed to fetch: usually wrong API_BASE_URL, backend sleeping/offline, CORS_ORIGIN mismatch, or HTTPS/certificate issue.
- Turnstile does not appear: check site key, allowed hostname and browser extensions blocking Cloudflare scripts.
- 403 Cloudflare verification failed: site key and secret key must belong to the same Turnstile widget; hostname must match.
- 429: the IP/hourly limit or server queue was reached. Wait before retrying.
- Backend fails to start: confirm Node 22.15+ and all required environment variables are set.

The conversion engine is adapted from the supplied KodaMesh Discord PortPack source. Test with a small pack first before making the website public. This package has not been validated against every possible resource pack or Roblox upload response.
