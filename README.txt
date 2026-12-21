KODAMESH PORTPACK WEB — INSTALLATION
====================================

WHAT THIS PACKAGE CONTAINS
- public/: static website files for DigitalPlat htdocs.
- server/: private Node.js API and the PortPack conversion engine.
- render.yaml: optional Render deployment blueprint.
- .env.example: private environment variable template.

IMPORTANT ARCHITECTURE
DigitalPlat htdocs serves the public website only. It does not run this Node.js API on ordinary static hosting.
The Node server must run on a Node.js host such as Render. The browser sends the ZIP directly to that API.
The Roblox Open Cloud API key stays on the backend and must never be uploaded to htdocs.

NOT IGNORE THIS
This is the official open source of the page like the branch that kodamesh uses to work

PART 1 — BACKEND HOST (RENDER)
1. Upload the contents of this project to a GitHub repository. Do not upload a filled .env file.
2. On Render, create a new Web Service from that repository.
3. Runtime: Node. Build command: npm install. Start command: npm start.
4. Use Node 22.15.0 or newer (required by the built-in zstd functions used here).
5. In Render Environment, add:
   PORT=10000 (Render normally sets PORT itself; if Render supplies PORT, it takes precedence)
   ROBLOX_API_KEY=your Roblox Open Cloud key
   ROBLOX_CREATOR_ID=your Roblox user/group creator ID
   ROBLOX_IS_GROUP=false (use true if the creator is a group)
   CORS_ORIGIN=https://kodamesh.qd.je
   MAX_CONCURRENT_JOBS=1
6. Deploy. Copy the service URL, for example https://kodamesh-portpack-api.onrender.com.
7. Open https://YOUR-BACKEND.onrender.com/api/health. It should return JSON with success:true.

PART 2 — CONFIGURE THE WEBSITE
1. Open public/js/config.js.
2. Set API_BASE_URL to your real backend URL, without a trailing slash.
   Example: API_BASE_URL: "https://kodamesh-portpack-api.onrender.com"
3. Save the file.

PART 3 — UPLOAD TO DIGITALPLAT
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
Do not upload server/, node_modules/, .env, .env.example, package.json, or private Roblox API keys into htdocs.

REQUEST AND UPLOAD LIMITS
- 30 API requests per 10 minutes per IP.
- 4 conversion requests per hour per IP.
- Maximum ZIP upload size: 100 MB.
- Default maximum concurrent conversions: 1 (configurable up to 3).
These limits are enforced by the backend. Removing the browser verification step does not remove these server-side limits.

PART 4 — TEST
1. Open https://kodamesh.qd.je.
2. Select a small resource-pack ZIP.
3. Click Upload and wait for the progress indicator.
4. Confirm the main JSON and optional Sky JSON appear.
5. Check https://YOUR-BACKEND.onrender.com/api/health if the website cannot reach the server.

SECURITY NOTES
- Visitors do not need a secret token or verification code.
- The Roblox key is a server-only environment variable.
- The API enforces per-IP request limits, an hourly conversion limit, a 100 MB upload limit and a concurrency limit.
- These protections reduce abuse but cannot guarantee that a public endpoint will never be abused. Monitor usage and hosting costs. If abuse occurs, lower the limits or add a stronger authenticated quota system.
- Never expose private backend environment variables in frontend JavaScript, HTML, screenshots, public repositories or logs.

TROUBLESHOOTING
- Failed to fetch: check API_BASE_URL, backend status, /api/health, CORS_ORIGIN, and HTTPS.
- 429: the IP/hourly limit or server queue was reached. Wait before retrying.
- Backend fails to start: confirm Node 22.15+ and all required environment variables are set.

The conversion engine is adapted from the supplied KodaMesh Discord PortPack source. Test with a small pack first. This package has not been validated against every possible resource pack or Roblox upload response.


this is Oficial version, the next version going to be v1.5
