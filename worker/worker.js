// Nexus AI: servidor de IA (Cloudflare Worker).
// Verifica la sesión de Firebase, cuenta el uso en KV y llama a Gemini.
// Secretos que se configuran en Cloudflare (no van en este archivo):
//   GEMINI_KEY  -> clave de Gemini creada en Google AI Studio
// Enlace KV (binding): USAGE

const FIREBASE_WEB_KEY = 'AIzaSyApojYRBd-vC934Wec_wjG15G4CNZNfHoo'; // clave pública de Firebase (la misma que está en la app)
const ORIGIN = 'https://nexus-ai-dyr.pages.dev';
const ALLOWED_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
// Límite semanal de mensajes del plan gratis. Debe coincidir con PLANS en la app.
const FREE_WEEKLY_CHAT = 30; // TODO: confirmar el número exacto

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

// Devuelve el uid de Firebase si el token es válido; si no, null
async function verifyUser(idToken) {
  if (!idToken) return null;
  const r = await fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_KEY,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken }) }
  );
  if (!r.ok) return null;
  const d = await r.json();
  return d.users && d.users[0] ? d.users[0].localId : null;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    if (request.headers.get('Origin') !== ORIGIN) return json({ error: 'origin' }, 403);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'json' }, 400); }

    const uid = await verifyUser(body.idToken);
    if (!uid) return json({ error: 'auth' }, 401);

    const model = ALLOWED_MODELS.includes(body.model) ? body.model : ALLOWED_MODELS[0];
    const contents = Array.isArray(body.contents) ? body.contents.slice(-20) : [];
    if (!contents.length) return json({ error: 'empty' }, 400);

    // Cuenta el uso en el servidor: el celular no puede borrarlo
    const key = 'chat:' + uid + ':' + weekKey();
    const used = parseInt((await env.USAGE.get(key)) || '0', 10);
    if (used >= FREE_WEEKLY_CHAT) return json({ error: 'limit', used, limit: FREE_WEEKLY_CHAT }, 429);
    await env.USAGE.put(key, String(used + 1), { expirationTtl: 60 * 60 * 24 * 40 });

    const payload = { contents };
    if (body.system) payload.systemInstruction = { parts: [{ text: String(body.system).slice(0, 8000) }] };

    const g = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
      { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY }, body: JSON.stringify(payload) }
    );
    if (!g.ok) return json({ error: 'gemini', status: g.status }, 502);
    const gd = await g.json();
    const text = (gd.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    return json({ text, used: used + 1, limit: FREE_WEEKLY_CHAT });
  },
};
