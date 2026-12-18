# Sema AI

Energy-waste explorer with a power-usage estimator for any building.

- `backend/` — Node/Express API (Groq chat + voice, geocoding, building lookup, optional Google satellite tiles)
- `frontend/` — static single-page app (`index.html` + `config.js`)

## Run locally
1. `cd backend && cp .env.example .env` and paste your Groq key into `.env`
2. `npm install && npm start`
3. Open http://localhost:3000 (the backend serves the frontend too)

## Deploy

### 1. Backend on Render
1. Push this repo to GitHub.
2. Render dashboard → **New → Blueprint** → pick the repo. It reads `render.yaml` and creates the `sema-ai-api` web service (or create a Web Service manually: root directory `backend`, build `npm install`, start `npm start`).
3. Set environment variables:
   - `GROQ_API_KEY` — from https://console.groq.com (required)
   - `ALLOWED_ORIGINS` — your frontend origin, e.g. `https://yourname.github.io` (no path, no trailing slash)
   - `GOOGLE_MAPS_API_KEY` — optional, enables Google satellite layers (enable **Map Tiles API** + billing)
4. After deploy, check `https://<your-service>.onrender.com/healthz` returns `ok`.

Free Render services sleep after ~15 min idle; the first request afterwards takes ~30–60 s to wake.

### 2. Frontend on GitHub Pages
1. Repo → **Settings → Pages → Source: GitHub Actions**.
2. Repo → **Settings → Secrets and variables → Actions → Variables** → add `API_BASE_URL` = `https://<your-service>.onrender.com`.
3. Push to `main` (or run the *Deploy frontend to GitHub Pages* workflow). The site goes live at `https://<user>.github.io/<repo>/`.
4. Put that origin (`https://<user>.github.io`) into Render's `ALLOWED_ORIGINS`.

### Other static hosts (Netlify, Vercel, Cloudflare Pages)
Publish the `frontend/` folder with no build step. Edit `frontend/config.js` so `window.SEMA_API_BASE` is your Render URL, then add the site's origin to `ALLOWED_ORIGINS`.

### Single-service alternative
Leave `SERVE_FRONTEND` unset and `config.js` empty: the Render service serves both the API and the page.

## Using the estimator
Click any building on the map (zoom in first), or search an address. Edit the detected details and the estimate updates. It is a modelled estimate, not a meter reading.

## Google satellite imagery (optional)
Set `GOOGLE_MAPS_API_KEY` on the backend. A layer switcher then appears on the map with Satellite and Satellite + labels. The key stays on the server; tiles are proxied through `/api/map/tiles/...`.
