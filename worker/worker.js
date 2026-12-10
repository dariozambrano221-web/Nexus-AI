// Nexus AI: servidor de IA (Cloudflare Worker).
// Verifica la sesión de Firebase, cuenta las palabras por semana en KV y llama a Gemini.
// Secreto en Cloudflare (no va en este archivo): GEMINI_KEY
// Enlace KV (binding): USAGE

const FIREBASE_WEB_KEY = 'AIzaSyApojYRBd-vC934Wec_wjG15G4CNZNfHoo';
const ORIGIN = 'https://nexus-ai-dyr.pages.dev';
// Mismos modelos que CONFIG.models en la app, en el mismo orden de respaldo.
const MODELS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'];
// Límites semanales en palabras, iguales a la app: plan gratis e invitado.
const LIMIT_SIGNED = 20000;
const LIMIT_GUEST = 1500;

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

const wordsOf = t => Math.max(1, (t || '').split(/\s+/).filter(Boolean).length);

// Devuelve { uid, anon } si el token es válido; si no, null.
// Un usuario anónimo (invitado) no tiene proveedores vinculados.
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

export default {
  async fetch(request, env) {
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

    // Límite semanal guardado en el servidor: el celular no puede borrarlo
    const limit = who.anon ? LIMIT_GUEST : LIMIT_SIGNED;
    const key = 'palabras:' + who.uid + ':' + weekKey();
    const used = parseInt((await env.USAGE.get(key)) || '0', 10);
    if (used >= limit) return json({ error: 'limit', used, limit }, 429);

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

    // Cuenta palabras igual que la app: pedido + respuesta
    const inc = wordsOf(userText) + wordsOf(text);
    const newUsed = used + inc;
    await env.USAGE.put(key, String(newUsed), { expirationTtl: 60 * 60 * 24 * 40 });
    return json({ text, used: newUsed, limit });
  },
};
