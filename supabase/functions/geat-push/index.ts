import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

/* geat-push — v302 · avisos push de la APK del CRM (Firebase Cloud Messaging HTTP v1)
   ESTADO: DESPLEGADO 19-dic-2026 (fase de prueba), verify_jwt = false.
   Acciones:
     registrar  (desde la APK) { token: sesión geat-auth, fcm_token, app_version }
     baja       (desde la APK) { fcm_token }
     enviar     (desde la base, fn_push_despachar) header x-geat-key = app_config.sheet_sync_key
                { tokens: [...], mensajes: [{cola_id, canal, titulo, cuerpo, lead_id, aviso}] }
   Secreto necesario (lo carga José Miguel en Supabase > Edge Functions > Secrets):
     FCM_SERVICE_ACCOUNT = JSON de la cuenta de servicio de Firebase
   La identidad del que registra NO viene del cliente: se toma del token de sesión
   firmado por geat-auth (mismo HMAC con la service_role key). */

const SB_URL = Deno.env.get('SUPABASE_URL')!;
const SR_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const sb = createClient(SB_URL, SR_KEY);

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-geat-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });

/* ── sesión (copia exacta de la validación de geat-auth) ── */
let _hk: CryptoKey | null = null;
async function firmar(p: string) {
  if (!_hk) _hk = await crypto.subtle.importKey('raw', new TextEncoder().encode(SR_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', _hk, new TextEncoder().encode(p));
  return btoa(String.fromCharCode(...new Uint8Array(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function validarToken(t: string) {
  const p = (t || '').split('.');
  if (p.length !== 3) return null;
  const [id, exp, sig] = p;
  if (!/^\d+$/.test(id) || Date.now() > Number(exp)) return null;
  if (await firmar(`${id}.${exp}`) !== sig) return null;
  const { data } = await sb.from('colaboradores').select('id,nombre,activo').eq('id', Number(id)).eq('activo', true).maybeSingle();
  return data || null;
}

/* ── OAuth de Google para FCM (JWT RS256 con la cuenta de servicio) ── */
let _sa: any = null;
let _tok: { v: string; exp: number } | null = null;
const b64u = (b: Uint8Array | string) =>
  btoa(typeof b === 'string' ? b : String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function accessToken(): Promise<string> {
  if (_tok && Date.now() < _tok.exp - 60000) return _tok.v;
  if (!_sa) _sa = JSON.parse(Deno.env.get('FCM_SERVICE_ACCOUNT') || 'null');
  if (!_sa?.private_key) throw new Error('Falta el secreto FCM_SERVICE_ACCOUNT');
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({
    iss: _sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  }));
  const pem = _sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${claim}`)));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64u(sig)}` }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('OAuth FCM: ' + JSON.stringify(j).slice(0, 200));
  _tok = { v: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return _tok.v;
}

const SILENCIOSOS = new Set(['geat_info', 'geat_silencioso']);

async function enviarUno(token: string, m: any) {
  const at = await accessToken();
  const urgente = !SILENCIOSOS.has(m.canal);
  const body = {
    message: {
      token,
      notification: { title: String(m.titulo || 'GEAT'), body: String(m.cuerpo || '') },
      data: { lead_id: m.lead_id ? String(m.lead_id) : '', aviso: String(m.aviso || ''), canal: String(m.canal || '') },
      android: {
        priority: urgente ? 'HIGH' : 'NORMAL',
        ttl: '21600s',
        notification: { channel_id: m.canal, tag: m.aviso === 'resumen' ? 'geat_resumen' : undefined },
      },
    },
  };
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${_sa.project_id}/messages:send`, {
    method: 'POST', headers: { Authorization: `Bearer ${at}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (r.ok) return { ok: true };
  const t = await r.text();
  return { ok: false, status: r.status, invalido: r.status === 404 || /UNREGISTERED/.test(t), error: t.slice(0, 300) };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
  if (req.method !== 'POST') return json({ ok: false, error: 'Method not allowed' }, 405);
  let b: any;
  try { b = await req.json(); } catch { return json({ ok: false, error: 'JSON inválido' }, 400); }
  const action = String(b?.action || '');

  try {
    if (action === 'registrar') {
      const col = await validarToken(String(b.token || ''));
      if (!col) return json({ ok: false, error: 'Sesión expirada' }, 401);
      const fcm = String(b.fcm_token || '').trim();
      if (fcm.length < 20 || fcm.length > 4096) return json({ ok: false, error: 'Token inválido' }, 400);
      const { error } = await sb.from('push_dispositivos').upsert({
        colaborador_id: col.id, colaborador: col.nombre, fcm_token: fcm,
        app_version: String(b.app_version || '').slice(0, 30), activo: true, last_seen: new Date().toISOString(),
      }, { onConflict: 'fcm_token' });
      if (error) throw error;
      return json({ ok: true });
    }

    if (action === 'baja') {
      const fcm = String(b.fcm_token || '').trim();
      if (fcm) await sb.from('push_dispositivos').update({ activo: false }).eq('fcm_token', fcm);
      return json({ ok: true });
    }

    if (action === 'enviar') {
      const { data: k } = await sb.from('app_config').select('value').eq('key', 'sheet_sync_key').maybeSingle();
      if (!k?.value || req.headers.get('x-geat-key') !== k.value) return json({ ok: false, error: 'No autorizado' }, 403);
      const tokens: string[] = Array.isArray(b.tokens) ? b.tokens : [];
      const msgs: any[] = Array.isArray(b.mensajes) ? b.mensajes : [];
      const malos = new Set<string>();
      let ok = 0;
      for (const m of msgs) {
        const errores: string[] = [];
        for (const t of tokens) {
          if (malos.has(t)) continue;
          const r = await enviarUno(t, m);
          if (r.ok) ok++;
          else { errores.push(String(r.error)); if (r.invalido) malos.add(t); }
        }
        if (errores.length && m.cola_id) {
          await sb.from('push_cola').update({ estado: errores.length >= tokens.length ? 'error' : 'enviado', detalle: errores[0].slice(0, 300) }).eq('id', m.cola_id);
        }
      }
      if (malos.size) await sb.from('push_dispositivos').update({ activo: false }).in('fcm_token', [...malos]);
      return json({ ok: true, enviados: ok, tokens_dados_de_baja: malos.size });
    }

    return json({ ok: false, error: 'Acción desconocida' }, 400);
  } catch (e: any) {
    return json({ ok: false, error: e?.message || 'Error interno' }, 500);
  }
});
