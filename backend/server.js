import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = express();
app.set('trust proxy', 1);

// CORS: set ALLOWED_ORIGINS to a comma-separated list of frontend origins in production,
// e.g. "https://yourname.github.io,https://sema.example.com". Unset = allow any origin (dev).
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean);
app.use(cors(ALLOWED_ORIGINS.length ? {
  origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.includes(origin))
} : undefined));
app.use(express.json());

// Lightweight liveness check for Render (does not call Groq).
app.get('/healthz', (req, res) => res.type('text').send('ok'));

// The backend can also serve the frontend (local dev / single-service deploy).
// Set SERVE_FRONTEND=false when the frontend is hosted elsewhere.
const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../frontend');
const SERVE_FRONTEND = process.env.SERVE_FRONTEND !== 'false' && fs.existsSync(path.join(frontendDir, 'index.html'));
if (SERVE_FRONTEND) app.use(express.static(frontendDir));

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_BASE = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
// Optional overrides only. Normally leave these unset: the server asks Groq which
// models your key can use and picks a working one automatically.
const PREF_CHAT = process.env.GROQ_MODEL || '';
const PREF_STT = process.env.GROQ_STT_MODEL || '';

function groqMessage(text) {
  try { const j = JSON.parse(text); return j.error?.message || j.message || text; } catch { return text; }
}

/* ---------- Model auto-discovery ---------- */
const NOT_CHAT = /whisper|tts|orpheus|playai|guard|safeguard|embed|moderation|transcri|speech/i;
const CHAT_PREFERENCE = [/llama-3\.3-70b/i, /gpt-oss-120b/i, /llama-4/i, /kimi/i, /qwen/i, /gpt-oss-20b/i, /llama-3\.1-8b/i, /llama/i];
const STT_PREFERENCE = [/whisper-large-v3-turbo/i, /whisper-large-v3/i, /whisper/i];

const rank = (id, prefs) => { const i = prefs.findIndex(r => r.test(id)); return i === -1 ? prefs.length : i; };

let modelCache = { at: 0, chat: [], stt: [] };
let workingChat = null, workingStt = null;

async function loadModels(force = false) {
  if (!force && Date.now() - modelCache.at < 10 * 60 * 1000 && modelCache.chat.length) return modelCache;
  const r = await fetch(`${GROQ_BASE}/models`, { headers: { Authorization: `Bearer ${GROQ_API_KEY}` } });
  if (!r.ok) {
    const t = await r.text();
    const err = new Error(groqMessage(t)); err.status = r.status; throw err;
  }
  const data = await r.json();
  const list = (data.data || []).filter(m => m.active !== false).map(m => m.id);
  const chat = list.filter(id => !NOT_CHAT.test(id)).sort((x, y) => rank(x, CHAT_PREFERENCE) - rank(y, CHAT_PREFERENCE));
  const stt = list.filter(id => /whisper/i.test(id)).sort((x, y) => rank(x, STT_PREFERENCE) - rank(y, STT_PREFERENCE));
  modelCache = { at: Date.now(), chat, stt };
  return modelCache;
}

// Order of models to try: last one that worked, your optional override, then everything available.
async function candidates(kind) {
  let m;
  try { m = await loadModels(); } catch (e) {
    if (e.status === 401 || e.status === 403) throw e;      // bad key — no point guessing models
    m = { chat: ['llama-3.3-70b-versatile', 'openai/gpt-oss-120b', 'llama-3.1-8b-instant'], stt: ['whisper-large-v3-turbo', 'whisper-large-v3'] };
  }
  const list = kind === 'chat' ? m.chat : m.stt;
  const first = kind === 'chat' ? [workingChat, PREF_CHAT] : [workingStt, PREF_STT];
  return [...new Set([...first.filter(Boolean), ...list])].slice(0, 6);
}

/* ------------------------------------------------------------------ */
/*  Chat: energy assistant (works with or without a selected site)     */
/* ------------------------------------------------------------------ */
const BASE_PROMPT = `You are Sema AI, an expert energy-efficiency and energy-waste consultant built into a product that analyses satellite thermal imagery of buildings and industrial sites.

You answer ANY energy-related question helpfully and accurately: energy waste, heat loss, insulation, HVAC, lighting, motors and industrial processes, building envelopes, thermal imaging, solar and other renewables, batteries, electricity tariffs and bills, demand management, carbon emissions, energy audits, retrofit costs and payback. Use your general expert knowledge; when you give typical figures, say they are typical or approximate.

If a question is clearly not about energy, politely say you focus on energy and invite an energy-related question instead.

Style: your replies may be read aloud, so write plain spoken-style prose — no markdown, no bullet points, no asterisks, no headings. Keep answers to 2-5 sentences unless the person asks for more detail. Be practical and specific, like a friendly consultant.`;

function buildSystemPrompt(site, place) {
  if (site) {
    return `${BASE_PROMPT}

The person has selected a monitored site. For questions about THIS site, use ONLY the data below — never invent readings or numbers for it. If the data includes "power_estimate", that is a modelled electricity-use estimate (not a meter reading): you may quote it and explain its assumptions, always calling it an estimate. General energy questions can still be answered from your own knowledge.

Site data:
${JSON.stringify(site, null, 2)}`;
  }
  if (place) {
    return `${BASE_PROMPT}

The person is looking at a location on the map: ${JSON.stringify(place)}. You do NOT have thermal or energy readings for this location, so never invent any. If asked about it, say so briefly, then give useful general guidance (typical energy issues for that kind of place or climate, what to inspect, how satellite thermal imaging could help).

If the location includes "power_estimate", it is a MODELLED estimate of the building's electricity use (from its OpenStreetMap footprint, type and typical benchmarks), not a meter reading. You may quote its numbers, explain the assumptions it lists, and suggest ways to reduce the usage, but always call it an estimate and mention its confidence level and range. Never claim the figures are measured.\n\nIf the location includes a "note", it is a sample portfolio record you may cite (call it sample data, not a live measurement).\n\nIf the location includes "estimated_hotspots", those are large energy-intensive facilities found nearby on OpenStreetMap (power plants, factories, industrial zones, malls, hospitals, data centres and so on). They are ESTIMATES based on facility type, not measured thermal readings: use words like "likely" or "probably", name the most important ones with rough distances, and explain what typically wastes energy in each type.`;
  }
  return `${BASE_PROMPT}

No site or location is currently selected, so answer from general energy knowledge.`;
}

app.post('/api/chat', async (req, res) => {
  try {
    if (!GROQ_API_KEY) {
      return res.status(500).json({ error: 'GROQ_API_KEY is not set. Add it to backend/.env and restart the server.' });
    }

    const { site, place, question, history } = req.body || {};
    if (!question || typeof question !== 'string') {
      return res.status(400).json({ error: 'Request body must include a "question".' });
    }

    const cleanHistory = (Array.isArray(history) ? history : [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-12)
      .map(m => ({ role: m.role, content: m.content }));

    const messages = [
      { role: 'system', content: buildSystemPrompt(site, place) },
      ...cleanHistory,
      { role: 'user', content: question }
    ];

    let models;
    try { models = await candidates('chat'); }
    catch (e) { return res.status(502).json({ error: `Groq rejected your API key: ${e.message}. Check GROQ_API_KEY in backend/.env.` }); }

    let lastStatus = 0, lastMsg = '';
    for (const model of models) {
      const groqRes = await fetch(`${GROQ_BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
        body: JSON.stringify({ model, messages, temperature: 0.4, max_tokens: 500 })
      });
      if (groqRes.ok) {
        workingChat = model;
        const data = await groqRes.json();
        const answer = data.choices?.[0]?.message?.content?.trim() || "Sorry, I couldn't generate a response.";
        return res.json({ answer, model });
      }
      lastStatus = groqRes.status;
      lastMsg = groqMessage(await groqRes.text());
      console.error(`Groq chat error (model ${model}):`, lastStatus, lastMsg);
      if (workingChat === model) workingChat = null;
      if (lastStatus === 401) break;               // key problem — other models won't help
    }
    return res.status(502).json({ error: `Groq said: ${String(lastMsg).slice(0, 300)}` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/* ------------------------------------------------------------------ */
/*  Speech-to-text: browser records audio, Groq Whisper transcribes it  */
/*  (works in any browser — no dependency on Google's speech service)   */
/* ------------------------------------------------------------------ */
function audioFilename(contentType = '') {
  const t = contentType.toLowerCase();
  if (t.includes('webm')) return 'audio.webm';
  if (t.includes('ogg')) return 'audio.ogg';
  if (t.includes('mp4') || t.includes('m4a') || t.includes('aac')) return 'audio.m4a';
  if (t.includes('wav')) return 'audio.wav';
  if (t.includes('mpeg') || t.includes('mp3')) return 'audio.mp3';
  return 'audio.webm';
}

app.post('/api/transcribe', express.raw({ type: () => true, limit: '25mb' }), async (req, res) => {
  try {
    if (!GROQ_API_KEY) {
      return res.status(500).json({ error: 'GROQ_API_KEY is not set. Add it to backend/.env and restart the server.' });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length < 500) {
      return res.status(400).json({ error: 'No audio received.' });
    }

    // Strip codec parameters ("audio/webm;codecs=opus" -> "audio/webm"): some
    // upstream validators reject the extended form.
    const rawType = req.headers['content-type'] || 'audio/webm';
    const contentType = rawType.split(';')[0].trim() || 'audio/webm';

    let models;
    try { models = await candidates('stt'); }
    catch (e) { return res.status(502).json({ error: `Groq rejected your API key: ${e.message}. Check GROQ_API_KEY in backend/.env.` }); }
    if (!models.length) return res.status(502).json({ error: 'Your Groq account has no speech-to-text model available.' });
    let groqRes = null, lastErr = '';

    for (const model of models) {
      const form = new FormData();
      form.append('file', new Blob([req.body], { type: contentType }), audioFilename(contentType));
      form.append('model', model);
      form.append('temperature', '0');
      form.append('response_format', 'json');

      groqRes = await fetch(`${GROQ_BASE}/audio/transcriptions`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` },
        body: form
      });
      if (groqRes.ok) { workingStt = model; break; }

      lastErr = await groqRes.text();
      console.error(`Groq transcription error (model ${model}, ${req.body.length} bytes, ${contentType}):`, groqRes.status, lastErr);
      if (workingStt === model) workingStt = null;
      if (groqRes.status === 401) break;
    }

    if (!groqRes.ok) {
      let msg = lastErr;
      try { msg = JSON.parse(lastErr).error?.message || lastErr; } catch {}
      return res.status(502).json({ error: `Groq said: ${String(msg).slice(0, 300)}`, detail: lastErr });
    }

    const data = await groqRes.json();
    res.json({ text: (data.text || '').trim() });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

/* ------------------------------------------------------------------ */
/*  Place search: proxies OpenStreetMap Nominatim (free, no API key)    */
/* ------------------------------------------------------------------ */
const geocodeCache = new Map();
let lastGeocodeAt = 0;

app.get('/api/geocode', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.status(400).json({ error: 'Type at least 2 characters.' });

    const key = q.toLowerCase();
    if (geocodeCache.has(key)) return res.json({ results: geocodeCache.get(key) });

    // Nominatim's usage policy allows at most ~1 request per second.
    const wait = Math.max(0, lastGeocodeAt + 1100 - Date.now());
    lastGeocodeAt = Date.now() + wait;
    if (wait) await new Promise(r => setTimeout(r, wait));

    const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({
      q, format: 'jsonv2', limit: '6', addressdetails: '0', dedupe: '1'
    });
    const geoRes = await fetch(url, {
      headers: { 'User-Agent': 'SemaAI/1.0 (local energy-analysis demo)', 'Accept-Language': 'en' }
    });
    if (!geoRes.ok) {
      console.error('Nominatim error:', geoRes.status);
      return res.status(502).json({ error: 'The place-search service is unavailable right now.' });
    }

    const raw = await geoRes.json();
    const results = raw.map(r => ({
      name: r.name || String(r.display_name).split(',')[0],
      display_name: r.display_name,
      lat: parseFloat(r.lat),
      lng: parseFloat(r.lon),
      // Nominatim bbox order: [south, north, west, east]
      bbox: r.boundingbox ? r.boundingbox.map(Number) : null,
      category: r.category,
      type: r.type
    }));
    geocodeCache.set(key, results);
    res.json({ results });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Could not reach the place-search service.' });
  }
});


/* ------------------------------------------------------------------ */
/*  "My location" support: reverse geocode, IP fallback, nearby hotspots */
/* ------------------------------------------------------------------ */
async function nominatimSlot() {
  const wait = Math.max(0, lastGeocodeAt + 1100 - Date.now());
  lastGeocodeAt = Date.now() + wait;
  if (wait) await new Promise(r => setTimeout(r, wait));
}

app.get('/api/reverse', async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'lat and lng are required.' });
    await nominatimSlot();
    const url = 'https://nominatim.openstreetmap.org/reverse?' + new URLSearchParams({
      lat, lon: lng, format: 'jsonv2',
      zoom: String(Math.min(18, Math.max(3, parseInt(req.query.zoom, 10) || 14))), addressdetails: '1'
    });
    const r = await fetch(url, { headers: { 'User-Agent': 'SemaAI/1.0 (local energy-analysis demo)', 'Accept-Language': 'en' } });
    if (!r.ok) return res.status(502).json({ error: 'Reverse geocoding unavailable.' });
    const d = await r.json();
    const a = d.address || {};
    const name = a.suburb || a.neighbourhood || a.village || a.town || a.city_district || a.city || a.county || a.state || 'Your location';
    res.json({
      name, display_name: d.display_name || name,
      place_name: d.name || '', road: a.road || '', house_number: a.house_number || '',
      city: a.city || a.town || a.village || a.county || '', country: a.country || ''
    });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Could not reach the reverse-geocoding service.' });
  }
});

// Approximate location from your internet connection (used if the browser's GPS/Wi-Fi lookup fails).
app.get('/api/iplocate', async (req, res) => {
  const services = [
    async () => { const r = await fetch('https://ipwho.is/'); const d = await r.json(); if (!d.success) throw new Error('ipwho'); return { lat: d.latitude, lng: d.longitude, city: d.city, country: d.country }; },
    async () => { const r = await fetch('https://ipapi.co/json/'); const d = await r.json(); if (d.error) throw new Error('ipapi'); return { lat: d.latitude, lng: d.longitude, city: d.city, country: d.country_name }; }
  ];
  for (const svc of services) {
    try {
      const out = await svc();
      if (Number.isFinite(out.lat) && Number.isFinite(out.lng)) return res.json(out);
    } catch (e) { /* try next */ }
  }
  res.status(502).json({ error: 'Could not determine an approximate location.' });
});

// Facility types that typically dominate an area's energy use, with a rough "waste potential" weight.
const HOTSPOT_TYPES = [
  { key: 'Power plant',           weight: 0.98, test: t => /^(plant|generator)$/.test(t.power || '') },
  { key: 'Data centre',           weight: 0.92, test: t => t.telecom === 'data_center' || t.amenity === 'data_center' || t.building === 'data_center' },
  { key: 'Factory / works',       weight: 0.90, test: t => /^(works)$/.test(t.man_made || '') || t.building === 'factory' },
  { key: 'Wastewater / water plant', weight: 0.78, test: t => /^(wastewater_plant|water_works)$/.test(t.man_made || '') },
  { key: 'Industrial zone',       weight: 0.85, test: t => t.landuse === 'industrial' || t.building === 'industrial' },
  { key: 'Shopping mall',         weight: 0.72, test: t => t.shop === 'mall' },
  { key: 'Hospital',              weight: 0.70, test: t => t.amenity === 'hospital' || t.building === 'hospital' },
  { key: 'Warehouse / cold storage', weight: 0.66, test: t => t.building === 'warehouse' },
  { key: 'University campus',     weight: 0.55, test: t => t.amenity === 'university' || t.building === 'university' },
  { key: 'Large commercial building', weight: 0.52, test: t => /^(commercial|retail|office|hotel)$/.test(t.building || '') }
];

function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const OVERPASS = process.env.OVERPASS_URL ? [process.env.OVERPASS_URL] : [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
];
const nearbyCache = new Map();

async function overpass(query) {
  const errors = [];
  // Two passes over the mirrors: public Overpass servers are often briefly overloaded (429/504).
  for (let pass = 0; pass < 2; pass++) {
    for (const url of OVERPASS) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 15000);
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'SemaAI/1.0 (local energy-analysis demo)' },
          body: 'data=' + encodeURIComponent(query),
          signal: ctl.signal
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json();
        if (data.remark && /runtime error|timed out/i.test(data.remark) && !(data.elements || []).length) throw new Error(data.remark);
        return data;
      } catch (e) {
        const why = e.name === 'AbortError' ? 'timed out after 15s' : (e.cause?.code || e.message);
        errors.push(`${new URL(url).host}: ${why}`);
        console.error(`Overpass mirror failed (${url}):`, why);
      } finally { clearTimeout(timer); }
    }
    if (pass === 0) await new Promise(r => setTimeout(r, 1500));
  }
  const err = new Error(errors.join('; '));
  err.attempts = errors;
  throw err;
}

async function findHotspots(lat, lng, radius) {
  const a = `(around:${radius},${lat},${lng})`;
  const q = `[out:json][timeout:20];(
    nwr${a}["power"~"^(plant|generator)$"];
    nwr${a}["man_made"~"^(works|wastewater_plant|water_works)$"];
    nwr${a}["landuse"="industrial"];
    nwr${a}["telecom"="data_center"];
    nwr${a}["amenity"~"^(hospital|university|data_center)$"];
    nwr${a}["shop"="mall"];
    nwr${a}["building"~"^(industrial|warehouse|factory|hospital|retail|commercial|office|hotel|university|data_center)$"]["name"];
  );out center tags 200;`;
  const data = await overpass(q);
  const seen = new Set(), out = [];
  for (const el of data.elements || []) {
    const t = el.tags || {};
    const c = el.center || (el.lat != null ? { lat: el.lat, lon: el.lon } : null);
    if (!c) continue;
    const type = HOTSPOT_TYPES.find(h => h.test(t));
    if (!type) continue;
    const name = t.name || t['name:en'] || `${type.key} (unnamed)`;
    const dedupe = `${name}|${type.key}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const dist = Math.round(haversine(lat, lng, c.lat, c.lon));
    out.push({ id: `${el.type}/${el.id}`, name, category: type.key, weight: type.weight, lat: c.lat, lng: c.lon, distance_m: dist });
  }
  // Highest waste potential first; nearer wins ties (small nudge for closeness).
  out.sort((x, y) => (y.weight - x.weight) || (x.distance_m - y.distance_m));
  return out.slice(0, 12);
}

app.get('/api/nearby', async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'lat and lng are required.' });
    const key = `${lat.toFixed(3)},${lng.toFixed(3)}`;
    if (nearbyCache.has(key)) return res.json(nearbyCache.get(key));

    let radius = 3000, hotspots = await findHotspots(lat, lng, radius);
    if (hotspots.length < 3) { radius = 10000; hotspots = await findHotspots(lat, lng, radius); }
    const payload = { radius_m: radius, hotspots };
    nearbyCache.set(key, payload);
    res.json(payload);
  } catch (err) {
    console.error('nearby error:', err.message);
    res.status(502).json({
      error: 'The map-data service (OpenStreetMap Overpass) is busy or unreachable. Try again in a moment.',
      detail: err.message
    });
  }
});


/* ------------------------------------------------------------------ */
/*  Building lookup for the power estimator: finds the building at a    */
/*  point on OpenStreetMap and returns footprint, levels and likely use */
/* ------------------------------------------------------------------ */
const buildingCache = new Map();

// Convert lat/lon points to metres east/north of (lat0, lng0).
function toLocalMetres(points, lat0, lng0) {
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110574;
  return points.map(p => [(p.lon - lng0) * kx, (p.lat - lat0) * ky]);
}
function polygonAreaM2(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}
function pointInPolygon(pts, x, y) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function distToPolygonM(pts, x, y) {
  let best = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
    let t = len2 ? ((x - x1) * dx + (y - y1) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    best = Math.min(best, Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy)));
  }
  return best;
}

// Map OSM tags to the estimator's building types. Returns [use, source] or [null, null].
function classifyTags(t) {
  const b = t.building || '', am = t.amenity || '';
  if (t.telecom === 'data_center' || b === 'data_center' || am === 'data_center') return ['data_center', 'OSM tags'];
  if (b === 'hospital' || am === 'hospital' || t.healthcare === 'hospital') return ['hospital', 'OSM tags'];
  if (/^(clinic|doctors|dentist|pharmacy)$/.test(am) || t.healthcare) return ['clinic', 'OSM tags'];
  if (/^(university|college)$/.test(b) || /^(university|college)$/.test(am)) return ['university', 'OSM tags'];
  if (/^(school|kindergarten)$/.test(b) || /^(school|kindergarten)$/.test(am)) return ['school', 'OSM tags'];
  if (t.shop === 'mall' || b === 'mall') return ['mall', 'OSM tags'];
  if (/^(supermarket|department_store|wholesale)$/.test(t.shop || '') || b === 'supermarket') return ['supermarket', 'OSM tags'];
  if (/^(hotel|motel|guest_house|hostel)$/.test(t.tourism || '') || b === 'hotel') return ['hotel', 'OSM tags'];
  if (/^(restaurant|cafe|fast_food|bar|pub|food_court|biergarten)$/.test(am)) return ['restaurant', 'OSM tags'];
  if (/^(church|cathedral|chapel|mosque|temple|synagogue|religious|shrine)$/.test(b) || am === 'place_of_worship') return ['worship', 'OSM tags'];
  if (/^(warehouse|storage|hangar)$/.test(b)) return ['warehouse', 'OSM tags'];
  if (/^(industrial|factory|manufacture)$/.test(b) || t.man_made === 'works') return ['factory', 'OSM tags'];
  if (t.office || /^(office|commercial|government|civic|public)$/.test(b) || /^(bank|townhall|courthouse|police|post_office)$/.test(am)) return ['office', 'OSM tags'];
  if (t.shop || /^(retail|kiosk|shop)$/.test(b) || /^(marketplace|fuel)$/.test(am)) return ['retail', 'OSM tags'];
  if (/^(apartments|dormitory)$/.test(b)) return ['apartments', 'OSM tags'];
  if (/^(house|detached|semidetached_house|terrace|bungalow|static_caravan|hut|cabin|farm|houseboat)$/.test(b)) return ['house', 'OSM tags'];
  if (/^(garage|garages|shed|roof|carport|service|greenhouse|barn|stable|cowshed|container|toilets|transformer_tower|ruins|construction)$/.test(b)) return ['outbuilding', 'OSM tags'];
  return [null, null];
}

const DEFAULT_LEVELS = {
  house: 1, apartments: 4, office: 3, retail: 1, supermarket: 1, mall: 2, hotel: 4, hospital: 4, clinic: 2,
  school: 2, university: 3, restaurant: 1, warehouse: 1, factory: 1, data_center: 2, worship: 1, commercial: 2, outbuilding: 1
};

function parseNum(v) { const n = parseFloat(String(v || '').replace(',', '.')); return Number.isFinite(n) ? n : null; }

async function findBuilding(lat, lng) {
  const q = `[out:json][timeout:20];(
    way(around:35,${lat},${lng})["building"];
    node(around:40,${lat},${lng})[~"^(amenity|shop|office|tourism|healthcare)$"~"."];
  );out tags geom 80;`;
  const data = await overpass(q);

  const ways = [], pois = [];
  for (const el of data.elements || []) {
    if (el.type === 'way' && Array.isArray(el.geometry) && el.geometry.length >= 4 && el.tags?.building) {
      const pts = toLocalMetres(el.geometry, lat, lng);
      ways.push({ el, pts, contains: pointInPolygon(pts, 0, 0), dist: distToPolygonM(pts, 0, 0) });
    } else if (el.type === 'node' && el.tags) {
      pois.push(el);
    }
  }
  if (!ways.length) return { found: false };

  // Prefer the smallest building that contains the point; otherwise the nearest one within 25 m.
  const containing = ways.filter(w => w.contains).sort((a, b) => polygonAreaM2(a.pts) - polygonAreaM2(b.pts));
  const chosen = containing[0] || ways.filter(w => w.dist <= 25).sort((a, b) => a.dist - b.dist)[0];
  if (!chosen) return { found: false };

  const tags = chosen.el.tags;
  const footprint = polygonAreaM2(chosen.pts);

  // Shops/amenities mapped as points inside this building can tell us what it is.
  const inside = pois.filter(p => pointInPolygon(chosen.pts, ...toLocalMetres([{ lat: p.lat, lon: p.lon }], lat, lng)[0]));
  let [use, useSource] = classifyTags(tags);
  let poiName = '';
  if (!use || use === 'outbuilding') {
    for (const p of inside) {
      const [u] = classifyTags({ ...p.tags, building: '' });
      if (u) { use = u; useSource = 'a place mapped inside the building'; poiName = p.tags.name || ''; break; }
    }
  }
  if (!use) {
    // Unspecified "building=yes": guess from size, and say so.
    if (tags.building === 'residential') use = footprint > 400 ? 'apartments' : 'house';
    else use = footprint <= 300 ? 'house' : 'commercial';
    useSource = 'guessed from building size';
  }

  const levelsTag = parseNum(tags['building:levels']);
  const heightTag = parseNum(tags.height);
  let levels, levelsSource;
  if (levelsTag && levelsTag > 0) { levels = Math.max(1, Math.round(levelsTag)); levelsSource = 'OSM building:levels'; }
  else if (heightTag && heightTag > 0) { levels = Math.max(1, Math.round(heightTag / 3.2)); levelsSource = 'OSM height'; }
  else { levels = DEFAULT_LEVELS[use] || 1; levelsSource = 'assumed'; }
  levels = Math.min(levels, 120);

  const flats = parseNum(tags['building:flats']);
  const geom = chosen.el.geometry;
  const step = Math.max(1, Math.ceil(geom.length / 150));
  const polygon = geom.filter((_, i) => i % step === 0 || i === geom.length - 1).map(g => [g.lat, g.lon]);

  return {
    found: true,
    osm_id: `way/${chosen.el.id}`,
    name: tags.name || poiName || '',
    use, use_source: useSource,
    osm_building_tag: tags.building,
    footprint_m2: Math.round(footprint),
    levels, levels_source: levelsSource,
    flats: flats && flats > 0 ? Math.round(flats) : null,
    contains_point: chosen.contains,
    distance_m: Math.round(chosen.dist),
    polygon
  };
}

app.get('/api/building', async (req, res) => {
  try {
    const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: 'lat and lng are required.' });
    }
    const key = `${lat.toFixed(5)},${lng.toFixed(5)}`;
    if (buildingCache.has(key)) return res.json(buildingCache.get(key));
    const out = await findBuilding(lat, lng);
    if (buildingCache.size > 500) buildingCache.clear();
    buildingCache.set(key, out);
    res.json(out);
  } catch (err) {
    console.error('building error:', err.message);
    res.status(502).json({
      error: 'The map-data service (OpenStreetMap Overpass) is busy or unreachable. Try again in a moment.',
      detail: err.message
    });
  }
});


/* ------------------------------------------------------------------ */
/*  Text-to-speech: Groq Orpheus (reliable on every browser/OS)         */
/* ------------------------------------------------------------------ */
const TTS_MODEL = process.env.GROQ_TTS_MODEL || 'canopylabs/orpheus-v1-english';
const TTS_VOICE = process.env.GROQ_TTS_VOICE || 'hannah';   // autumn, diana, hannah, austin, daniel, troy

app.post('/api/speak', async (req, res) => {
  try {
    if (!GROQ_API_KEY) return res.status(500).json({ error: 'GROQ_API_KEY is not set.' });
    let text = String((req.body || {}).text || '').replace(/[*_`#>\[\]<]/g, '').replace(/\s+/g, ' ').trim();
    if (!text) return res.status(400).json({ error: 'No text to speak.' });
    text = text.slice(0, 200);   // Orpheus accepts short inputs; the frontend sends sentence-sized chunks

    const groqRes = await fetch(`${GROQ_BASE}/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
      body: JSON.stringify({ model: TTS_MODEL, voice: TTS_VOICE, input: text, response_format: 'wav' })
    });
    if (!groqRes.ok) {
      const msg = groqMessage(await groqRes.text());
      console.error('Groq TTS error:', groqRes.status, msg);
      return res.status(502).json({ error: `Groq said: ${String(msg).slice(0, 300)}` });
    }
    res.set('Content-Type', 'audio/wav');
    res.send(Buffer.from(await groqRes.arrayBuffer()));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ---------- Google Maps Platform: satellite imagery (Map Tiles API) ----------
// The key stays on the server; the browser only ever talks to /api/map/*.
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || '';
const gSessions = {};   // style -> { token, expires }
const G_STYLES = {
  satellite: { mapType: 'satellite' },
  hybrid:    { mapType: 'satellite', layerTypes: ['layerRoadmap'] }   // imagery + roads/labels
};

async function googleSession(style) {
  const cached = gSessions[style];
  if (cached && cached.expires > Date.now() + 60_000) return cached.token;
  const r = await fetch('https://tile.googleapis.com/v1/createSession?key=' + encodeURIComponent(GOOGLE_MAPS_API_KEY), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...G_STYLES[style], language: 'en-US', region: 'US' })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.session) throw new Error(j.error?.message || ('Google session failed (' + r.status + ')'));
  const expires = Number(j.expiry) ? Number(j.expiry) * 1000 : Date.now() + 6 * 24 * 3600 * 1000;
  gSessions[style] = { token: j.session, expires };
  return j.session;
}

app.get('/api/map/config', (req, res) => {
  res.json({ google: !!GOOGLE_MAPS_API_KEY, styles: GOOGLE_MAPS_API_KEY ? Object.keys(G_STYLES) : [] });
});

app.get('/api/map/tiles/:style/:z/:x/:y', async (req, res) => {
  const { style, z, x, y } = req.params;
  if (!GOOGLE_MAPS_API_KEY || !G_STYLES[style] || ![z, x, y].every(v => /^\d+$/.test(v))) return res.status(404).end();
  try {
    const url = `https://tile.googleapis.com/v1/2dtiles/${z}/${x}/${y}?session=${encodeURIComponent(await googleSession(style))}&key=${encodeURIComponent(GOOGLE_MAPS_API_KEY)}`;
    let r = await fetch(url);
    if (r.status === 400 || r.status === 401 || r.status === 403) {   // session may have expired — retry once with a fresh one
      delete gSessions[style];
      r = await fetch(`https://tile.googleapis.com/v1/2dtiles/${z}/${x}/${y}?session=${encodeURIComponent(await googleSession(style))}&key=${encodeURIComponent(GOOGLE_MAPS_API_KEY)}`);
    }
    if (!r.ok) return res.status(r.status).end();
    res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    console.error('google tile error:', e.message);
    res.status(502).end();
  }
});

app.get('/api/health', async (req, res) => {
  if (!GROQ_API_KEY) return res.json({ ok: false, keyLoaded: false });
  try {
    const m = await loadModels(true);
    res.json({ ok: true, keyLoaded: true, chatModels: m.chat.slice(0, 5), sttModels: m.stt });
  } catch (e) {
    res.json({ ok: false, keyLoaded: true, error: e.message });
  }
});

if (SERVE_FRONTEND) app.get('/', (req, res) => res.sendFile(path.join(frontendDir, 'index.html')));
else app.get('/', (req, res) => res.json({ service: 'sema-ai-backend', ok: true }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Sema AI running at http://localhost:${PORT}  (open this URL in your browser)`);
  console.log(`API key loaded: ${!!GROQ_API_KEY}. Models are auto-detected from your Groq account.`);
  if (GROQ_API_KEY) loadModels(true)
    .then(m => console.log(`Chat model in use: ${m.chat[0] || 'none found'} | Speech model: ${m.stt[0] || 'none found'}`))
    .catch(e => console.error('Could not list Groq models:', e.message, '- check GROQ_API_KEY in backend/.env'));
});
