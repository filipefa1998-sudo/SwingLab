// SwingLab AI coaching Worker (Cloudflare Workers, module syntax)
//
// Flow: SwingLab page → POST {metrics} + "Authorization: Bearer <Firebase ID token>"
//       → this Worker checks origin + verifies the token + daily cap → builds the prompt itself
//       → calls the Claude API with YOUR key (never sent to the browser) → returns {text}
//
// Settings (Cloudflare dashboard → Worker → Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY   (Secret)  your Claude API key
//   FIREBASE_PROJECT_ID (Text)    swinglab-15a28
//   ALLOWED_ORIGINS     (Text)    https://YOUR-GITHUB-USERNAME.github.io   (comma-separate more than one)
//   DAILY_LIMIT         (Text, optional)  requests per signed-in browser per day, default 25
//   MODEL               (Text, optional)  default claude-sonnet-5-5
//   RATE                (KV namespace binding, optional) enables the daily limit

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const DEFAULT_MODEL = 'claude-sonnet-5-5';
let jwksCache = { keys: null, exp: 0 };

const SYSTEM = `You are an experienced baseball/softball hitting coach reviewing numbers from a markerless (single phone camera) swing analysis.
Write for the hitter and their coach in plain language. Structure:
1. One- or two-sentence read on the swing overall.
2. The two highest-leverage fixes, each with why it matters for bat speed or consistency.
3. One drill per fix, with sets/reps.
4. One simple feel cue to take into the cage.
Rules: use only the metrics given; never invent numbers. Rotation-based metrics are estimates from depth, so speak about them as tendencies.
If captureFps is under 60 or trackingConfidence is under 0.7, add one short line saying the timing numbers are approximate and suggesting slow-motion, side-on filming.
Plain text, no markdown headings or tables, under 220 words.`;

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
    const okOrigin = allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : (allowed[0] || 'null'),
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin',
    };
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (req.method === 'OPTIONS') return new Response(null, { status: okOrigin ? 204 : 403, headers: cors });
    if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
    if (!okOrigin) return json({ error: 'Origin not allowed' }, 403);
    if (!env.ANTHROPIC_API_KEY) return json({ error: 'Worker is missing ANTHROPIC_API_KEY' }, 500);

    // 1) Who is calling? Verify the Firebase ID token the page signed in with.
    const m = (req.headers.get('Authorization') || '').match(/^Bearer\s+(.+)$/);
    if (!m) return json({ error: 'Missing sign-in token' }, 401);
    let claims;
    try { claims = await verifyFirebaseToken(m[1], env.FIREBASE_PROJECT_ID); }
    catch (e) { return json({ error: 'Invalid sign-in token' }, 401); }

    // 2) Daily cap per signed-in browser (only if a KV namespace is bound as RATE).
    if (env.RATE) {
      const key = `ai:${claims.sub}:${new Date().toISOString().slice(0, 10)}`;
      const used = parseInt((await env.RATE.get(key)) || '0', 10);
      const cap = parseInt(env.DAILY_LIMIT || '25', 10);
      if (used >= cap) return json({ error: 'Daily limit reached' }, 429);
      ctx.waitUntil(env.RATE.put(key, String(used + 1), { expirationTtl: 60 * 60 * 36 }));
    }

    // 3) Accept only a small, known set of metric fields — the Worker writes the prompt, not the browser.
    const raw = await req.text();
    if (raw.length > 8000) return json({ error: 'Payload too large' }, 413);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: 'Bad JSON' }, 400); }
    const metrics = sanitize(body && body.metrics);
    if (!metrics) return json({ error: 'Missing metrics' }, 400);

    // 4) Ask Claude.
    let r, data;
    try {
      r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: env.MODEL || DEFAULT_MODEL,
          max_tokens: 700,
          system: SYSTEM,
          messages: [{ role: 'user', content: 'Swing metrics (JSON):\n' + JSON.stringify(metrics, null, 2) }],
        }),
      });
      data = await r.json().catch(() => ({}));
    } catch (e) {
      return json({ error: 'Could not reach the Claude API' }, 502);
    }
    if (!r.ok) return json({ error: `Claude API error ${r.status}` + (data?.error?.message ? `: ${data.error.message}` : '') }, 502);
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
    return json({ text: text || '(no response)' });
  },
};

/* ---------- input whitelist ---------- */
function sanitize(m) {
  if (!m || typeof m !== 'object') return null;
  const num = (x, lo, hi) => (typeof x === 'number' && isFinite(x) ? Math.min(hi, Math.max(lo, x)) : undefined);
  const str = (x, n) => (typeof x === 'string' ? x.slice(0, n) : undefined);
  const dims = Array.isArray(m.dimensions)
    ? m.dimensions.slice(0, 12).map(d => ({ name: str(d?.name, 60), value: str(d?.value, 30), score: num(d?.score, 0, 100) }))
    : [];
  if (!dims.length) return null;
  return {
    composite: num(m.composite, 0, 100),
    bats: m.bats === 'L' ? 'L' : 'R',
    dimensions: dims,
    sequence: str(m.sequence, 80),
    separationDeg: num(m.separationDeg, 0, 180),
    timeToContactMs: num(m.timeToContactMs, 0, 3000),
    captureFps: num(m.captureFps, 0, 2000),
    trackingConfidence: num(m.trackingConfidence, 0, 1),
  };
}

/* ---------- Firebase ID token verification (RS256 against Google's public keys) ---------- */
function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}
const decodePart = s => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function getJwks(force) {
  if (!force && jwksCache.keys && Date.now() < jwksCache.exp) return jwksCache.keys;
  const r = await fetch(JWKS_URL);
  if (!r.ok) throw new Error('jwks fetch failed');
  const j = await r.json();
  const maxAge = +(((r.headers.get('Cache-Control') || '').match(/max-age=(\d+)/) || [])[1] || 3600);
  jwksCache = { keys: j.keys, exp: Date.now() + maxAge * 1000 };
  return j.keys;
}

async function verifyFirebaseToken(token, projectId) {
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID not set');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed');
  const [h, p, sig] = parts;
  const header = decodePart(h), payload = decodePart(p);
  if (header.alg !== 'RS256' || !header.kid) throw new Error('bad header');
  let jwk = (await getJwks()).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await getJwks(true)).find(k => k.kid === header.kid);   // keys rotate
  if (!jwk) throw new Error('unknown key');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(sig), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new Error('bad signature');
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new Error('aud');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('iss');
  if (!(payload.exp > now) || payload.iat > now + 300) throw new Error('expired');
  if (!payload.sub) throw new Error('sub');
  return payload;
}
