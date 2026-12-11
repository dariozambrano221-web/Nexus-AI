// Nexus AI: servidor de IA (Cloudflare Worker).
// Verifica la sesión de Firebase, aplica los cupos en KV y llama a Gemini.
// Secreto en Cloudflare (no va en este archivo): GEMINI_KEY
// Enlace KV (binding): USAGE

const FIREBASE_WEB_KEY = 'AIzaSyApojYRBd-vC934Wec_wjG15G4CNZNfHoo';
const ORIGIN = 'https://nexus-ai-dyr.pages.dev';
const OWNER_UID = 'hqZr0uicRpPGuTCoMhFAeKrLzRl2'; // tu cuenta de dueño: sin límite en el servidor
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];

// Cupos en palabras (cuenta tu mensaje y la respuesta)
const LIM = {
  chat: { semana: 20000, ventana: 1000 },
  tool: { semana: 10000, ventana: 500 },
  yt:   { semana: 5000,  ventana: 250 },
};
const TOTAL_SEMANA = 30000;   // chat + herramientas juntos (YouTube aparte)
const GUEST_SEMANA = 1500;    // invitado: solo chat
const VENTANA_MS = 5 * 3600 * 1000;

const cors = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

// ID de la semana ISO, por ejemplo "2026-W50"
function weekKey(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const n = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - n);
  const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const w = Math.ceil(((t - y) / 86400000 + 1) / 7);
  return t.getUTCFullYear() + '-W' + String(w).padStart(2, '0');
}

// Próximo lunes a las 00:00 UTC (cuando se restablece la semana)
function nextWeekMs(d = new Date()) {
  const dow = (d.getUTCDay() + 6) % 7;
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow + 7);
}

const wordsOf = t => Math.max(1, (t || '').split(/\s+/).filter(Boolean).length);

// { uid, anon } si el token es válido; si no, null. Un anónimo no tiene proveedores vinculados.
async function verifyUser(idToken) {
  if (!idToken) return null;
  const r = await fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_KEY,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) }
  );
  if (!r.ok) return null;
  const d = await r.json();
  const u = d.users && d.users[0];
  if (!u) return null;
  return { uid: u.localId, anon: !(u.providerUserInfo && u.providerUserInfo.length) };
}

const num = async (env, k) => parseInt((await env.USAGE.get(k)) || '0', 10);
const TTL_SEMANA = 60 * 60 * 24 * 40;

// ---- TikTok (Login Kit + Display API). Secretos en Cloudflare: TIKTOK_CLIENT_SECRET y TIKTOK_CLIENT_KEY.
const TT_CORS = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};
async function tiktok(request, env, path) {
  const out = (data, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { ...TT_CORS, 'Content-Type': 'application/json' } });
  if (request.headers.get('Origin') !== ORIGIN) return out({ error: 'origin' }, 403);

  // Clave pública para armar el enlace de inicio de sesión
  if (path === '/tiktok/config' && request.method === 'GET') {
    return out({ client_key: env.TIKTOK_CLIENT_KEY || '' });
  }

  // Cambia el código de TikTok por un token (el secreto nunca sale del servidor)
  if (path === '/tiktok/exchange' && request.method === 'POST') {
    const b = await request.json().catch(() => null);
    if (!b || !b.code || !b.redirect_uri) return out({ ok: false, error: 'Datos incompletos.' }, 400);
    const form = new URLSearchParams({
      client_key: env.TIKTOK_CLIENT_KEY || '',
      client_secret: env.TIKTOK_CLIENT_SECRET || '',
      code: b.code,
      grant_type: 'authorization_code',
      redirect_uri: b.redirect_uri,
    });
    const r = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.access_token) return out({ ok: false, error: 'TikTok no aceptó la conexión. Intenta de nuevo.' }, 400);
    return out({ ok: true, access_token: d.access_token, open_id: d.open_id, expires_in: d.expires_in });
  }

  // Perfil y últimos videos públicos del usuario que inició sesión
  if (path === '/tiktok/me' && request.method === 'GET') {
    const token = (request.headers.get('Authorization') || '').replace(/^Bearer /, '');
    if (!token) return out({ error: 'auth' }, 401);
    const h = { Authorization: 'Bearer ' + token };
    const [u, v] = await Promise.all([
      fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,avatar_url,display_name', { headers: h }),
      fetch('https://open.tiktokapis.com/v2/video/list/?fields=id,title,cover_image_url,embed_link', {
        method: 'POST',
        headers: { ...h, 'Content-Type': 'application/json' },
        body: JSON.stringify({ max_count: 10 }),
      }),
    ]);
    if (!u.ok || !v.ok) return out({ error: 'expired' }, 401);
    const ud = await u.json().catch(() => ({}));
    const vd = await v.json().catch(() => ({}));
    return out({ user: (ud.data && ud.data.user) || {}, videos: (vd.data && vd.data.videos) || [] });
  }
  // Lee título, autor y miniatura de cualquier enlace de TikTok (también los cortos vt.tiktok.com)
  if (path === '/tiktok/oembed' && request.method === 'GET') {
    const raw = new URL(request.url).searchParams.get('url') || '';
    if (!/^https:\/\/([\w-]+\.)?tiktok\.com\//i.test(raw)) return out({ error: 'url' }, 400);
    const UA = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126 Mobile Safari/537.36' };
    let finalUrl = raw;
    let page = '';
    try {
      const r = await fetch(raw, { redirect: 'follow', headers: UA });
      finalUrl = r.url || raw;
      page = await r.text();
    } catch (e) {}
    try {
      const oe = await fetch('https://www.tiktok.com/oembed?url=' + encodeURIComponent(finalUrl));
      if (oe.ok) {
        const d = await oe.json();
        if (d.title) return out({ title: d.title, author: d.author_name || '', thumb: d.thumbnail_url || '' });
      }
    } catch (e) {}
    const grab = (prop) => {
      const m = page.match(new RegExp('<meta[^>]+(?:property|name)=["\\\']' + prop + '["\\\'][^>]+content=["\\\']([^"\\\']*)', 'i'));
      return m ? m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'") : '';
    };
    const title = grab('og:title') || grab('og:description') || grab('description');
    if (!title) return out({ error: 'notfound' }, 404);
    return out({ title, author: '', thumb: grab('og:image') });
  }
  return out({ error: 'route' }, 404);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/tiktok/')) {
      if (request.method === 'OPTIONS') return new Response(null, { headers: TT_CORS });
      return tiktok(request, env, path);
    }
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    if (request.headers.get('Origin') !== ORIGIN) return json({ error: 'origin' }, 403);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'json' }, 400); }

    const who = await verifyUser(body.idToken);
    if (!who) return json({ error: 'auth' }, 401);

    const contents = Array.isArray(body.contents) ? body.contents.slice(-20) : [];
    if (!contents.length) return json({ error: 'empty' }, 400);
    const lastUser = [...contents].reverse().find(m => m.role === 'user');
    const userText = lastUser ? (lastUser.parts || []).map(p => p.text || '').join(' ') : '';
    const kind = ['chat', 'tool', 'yt'].includes(body.kind) ? body.kind : 'tool';

    // Invitados: solo chat, con su propio tope semanal
    if (who.anon && kind !== 'chat') return json({ error: 'plan' }, 403);

    const now = new Date();
    const week = weekKey(now);
    const slot = Math.floor(now.getTime() / VENTANA_MS);
    const kTotal = 'semana:' + who.uid + ':' + week;
    const kKind = kind + ':' + who.uid + ':' + week;
    const kWin = 'ventana-' + kind + ':' + who.uid + ':' + slot;
    const owner = who.uid === OWNER_UID;

    let total = 0, kUsed = 0, win = 0;
    if (!owner) {
      total = await num(env, kTotal);
      if (who.anon) {
        if (total >= GUEST_SEMANA) return json({ error: 'limit', motivo: 'semana', reset: nextWeekMs(now) }, 429);
      } else {
        kUsed = await num(env, kKind);
        win = await num(env, kWin);
        if (kind !== 'yt' && total >= TOTAL_SEMANA) return json({ error: 'limit', motivo: 'semana', reset: nextWeekMs(now) }, 429);
        if (kUsed >= LIM[kind].semana) return json({ error: 'limit', motivo: 'semana', reset: nextWeekMs(now) }, 429);
        if (win >= LIM[kind].ventana) return json({ error: 'limit', motivo: 'ventana', reset: (slot + 1) * VENTANA_MS }, 429);
      }
    }

    const payload = { contents };
    if (body.system) payload.systemInstruction = { parts: [{ text: String(body.system).slice(0, 8000) }] };

    let text = '';
    let status = 0;
    for (const model of MODELS) {
      const g = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
        { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY }, body: JSON.stringify(payload) }
      );
      status = g.status;
      if (!g.ok) continue;
      const gd = await g.json();
      text = (gd.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
      if (text) break;
    }
    if (!text) return json({ error: 'gemini', status }, 502);

    // Cuenta palabras: pedido + respuesta
    if (!owner) {
      const inc = wordsOf(userText) + wordsOf(text);
      if (who.anon) {
        await env.USAGE.put(kTotal, String(total + inc), { expirationTtl: TTL_SEMANA });
      } else {
        await env.USAGE.put(kKind, String(kUsed + inc), { expirationTtl: TTL_SEMANA });
        await env.USAGE.put(kWin, String(win + inc), { expirationTtl: 60 * 60 * 6 });
        if (kind !== 'yt') await env.USAGE.put(kTotal, String(total + inc), { expirationTtl: TTL_SEMANA });
      }
    }
    return json({ text, reset: { semana: nextWeekMs(now), ventana: (slot + 1) * VENTANA_MS } });
  },
};
