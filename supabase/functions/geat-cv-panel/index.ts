// geat-cv-panel v12 (GEAT v305): el CEO (colaboradores.id 1, José Miguel Gambarte)
// entra al panel con su TOKEN de sesion, sin PIN (orden del CEO, 26-dic-2026).
// Solo los ids de SIN_PIN_IDS: el resto sigue igual, con PIN validado aca.
// El token es el mismo de geat-auth (`id.exp.HMAC`), validado con validarToken().
//
// geat-cv-panel v11 (GEAT v254): 'procesar' falla VISIBLE si el Apps Script no
// responde JSON. Desde el 4-sep-2026 el Web App de talentos@ devolvia 403
// "Acceso denegado" (HTML de Google) y esta funcion lo envolvia en {ok:true, raw}:
// el panel mostraba "0 procesados" y la ingesta estuvo caida 26 dias sin aviso.
//
// geat-cv-panel v10 (GEAT v245): el panel entero acepta rol 'tecnico'.
// Carolina administra las pruebas tecnicas: v9 le dio permiso para abrir el PDF
// pero el listado seguia exigiendo PIN admin/ceo, asi que no llegaba al boton.
// Ahora ROLES_PANEL (admin, ceo, tecnico) gatea las dos puertas: la accion
// cv_archivo (por token) y el resto del panel (por PIN). En el front va con
// _cvPuedePanel() y _SCREEN_ROLES['screen-reclutamiento'].
//
// geat-cv-panel v9 (GEAT v244): accion 'cv_archivo' — el PDF del CV se sirve
// DESDE EL SERVIDOR, nunca por un link publico.
//
// POR QUE: los 193 CVs viven en Drive (geat-cvs-drive los subio con la credencial
// google_oauth_json = cuenta registrograbaciones2026) y son PRIVADOS de esa cuenta:
// anonimo da 401 y otra cuenta de Google da "no encontrado". Hasta v8 el panel
// abria cv_drive_url directo, asi que al admin le aparecia la pantalla
// "Necesitas acceso" de Google salvo que el navegador estuviera logueado con esa
// cuenta. v9 baja el archivo con el token del servidor y lo devuelve al navegador.
//
// REGLA (orden del CEO, 11-sep-2026): los CVs NO se hacen publicos NUNCA — tienen
// datos personales de terceros. Nada de "cualquiera con el link" en Drive ni de
// bucket publico. El mismo criterio vale para los audios de Drive: si alguna vez
// se abren desde el CRM, van por el servidor.
//
// Permiso de esta accion: por TOKEN de sesion (no por PIN), rol admin o tecnico
// (Carolina administra las pruebas tecnicas y tiene que poder abrir los CVs).
//
// geat-cv-panel v8 (GEAT v236): el listado incluye cv_drive_url.
// archivo_url apunta al bucket rec-archivos; los 12 que solo tienen ese siguen
// respondiendo 200 (el bucket NO esta vacio: conserva 137 objetos). El PDF vive
// en Drive desde v175. El front (_cvUrlCV) prefiere Drive y deja archivo_url de
// respaldo, pero hasta v7 esta funcion NO devolvia la columna.
//
// geat-cv-panel v7: agrega acciones 'rubrica_get', 'rubrica_set' y 'marcar_repuntar'
// para el editor de Criterios de evaluacion del panel (GEAT v171).
// Las tablas rec_campanas / cv_postulaciones tienen RLS solo para 'authenticated'
// y el front entra como anon: TODO acceso a la rubrica pasa por aca, con el PIN
// validado server-side, igual que el resto del panel.
// v6 (GEAT v163): el listado ahora incluye analisis_profundo y analisis_en
// para que el panel pueda mostrar el analisis profundo sin otra llamada.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SHARED_SECRET = Deno.env.get("GEAT_CV_SECRET") ?? "";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ESTADOS_VALIDOS = ["nuevo","contactado","entrevista","prueba_tecnica","oferta","contratado","descartado"];

/* ═══ v9: sesion por token ═══
   Mismo esquema que geat-auth: `id.exp.HMAC(id.exp)` firmado con el service_role. */
const ROLES_PANEL = ["admin", "ceo", "tecnico"];   // v10: vale para todo el panel
const SIN_PIN_IDS = [1];   // v12: colaboradores que entran con su token, sin PIN (solo el CEO)
const jsonR = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

let _hmac: CryptoKey | null = null;
async function hmacKey(): Promise<CryptoKey> {
  if (!_hmac) {
    _hmac = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(SERVICE_ROLE),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }
  return _hmac;
}
async function firmar(payload: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(), new TextEncoder().encode(payload));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function validarToken(sb: any, token: string) {
  const partes = String(token || "").split(".");
  if (partes.length !== 3) return null;
  const [id, exp, sig] = partes;
  if (!/^\d+$/.test(id) || Date.now() > Number(exp)) return null;
  if (await firmar(id + "." + exp) !== sig) return null;
  const { data } = await sb.from("colaboradores").select("id, nombre, rol, activo")
    .eq("id", Number(id)).eq("activo", true).maybeSingle();
  return data || null;
}

/* ═══ v9: credencial de Google (la misma que uso geat-cvs-drive para subirlos) ═══
   Vive en app_config.google_oauth_json, EXCLUIDA de la policy de lectura publica:
   app_config se lee publico y la anon key esta en el repo, asi que el secreto no
   puede pasar por el navegador. Aca se lee con service_role. */
let _gtok: { t: string; exp: number } | null = null;
async function tokenGoogle(sb: any): Promise<string> {
  const ahora = Math.floor(Date.now() / 1000);
  if (_gtok && _gtok.exp > ahora + 60) return _gtok.t;
  const { data } = await sb.from("app_config").select("value")
    .eq("key", "google_oauth_json").maybeSingle();
  if (!data || !data.value) throw new Error("Google Drive no esta configurado");
  const o = JSON.parse(data.value);
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: o.client_id, client_secret: o.client_secret,
      refresh_token: o.refresh_token, grant_type: "refresh_token" }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    throw new Error(j.error === "invalid_grant"
      ? "el refresh_token de Drive vencio o fue revocado"
      : ("Google rechazo la credencial: " + (j.error_description || j.error || r.status)));
  }
  _gtok = { t: j.access_token, exp: ahora + (Number(j.expires_in) || 3600) };
  return j.access_token;
}

/* El id del archivo sale de cv_drive_id; si faltara, se extrae de la URL. */
function driveIdDe(c: any): string {
  const directo = String(c?.cv_drive_id || "").trim();
  if (directo) return directo;
  const m = String(c?.cv_drive_url || "").match(/\/file\/d\/([^/?#]+)/);
  return m ? m[1] : "";
}
/* Content-Disposition no admite acentos: se cae a un nombre ASCII. */
function nombreAscii(s: string): string {
  const base = String(s || "cv").replace(/[^A-Za-z0-9 ._-]+/g, "_").trim();
  return base || "cv.pdf";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    const { pin, token, campana, accion, id, nuevo_estado, nota, campana_id, rubrica } = await req.json();
    const supabase = createClient(SUPABASE_URL, SERVICE_ROLE);

    /* ═══ v9: servir el PDF del CV ═══
       Va ANTES del gate de PIN porque se autentica por token de sesion. */
    if (accion === "cv_archivo") {
      const u = await validarToken(supabase, String(token || ""));
      if (!u) return jsonR({ error: "sesion invalida" }, 401);
      if (!ROLES_PANEL.includes(String(u.rol))) return jsonR({ error: "sin permiso" }, 403);
      if (!id) return jsonR({ error: "falta id" }, 400);

      const { data: c } = await supabase.from("cv_postulaciones")
        .select("id, nombre, cv_filename, cv_drive_id, cv_drive_url")
        .eq("id", id).maybeSingle();
      if (!c) return jsonR({ error: "postulacion no encontrada" }, 404);

      const fid = driveIdDe(c);
      if (!fid) return jsonR({ error: "esta postulacion no tiene el CV en Drive" }, 404);

      let tk: string;
      try { tk = await tokenGoogle(supabase); }
      catch (e) { return jsonR({ error: String((e as Error).message) }, 502); }

      const r = await fetch(
        "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fid) +
        "?alt=media&supportsAllDrives=true",
        { headers: { Authorization: "Bearer " + tk } });
      if (!r.ok) {
        const t = await r.text().catch(() => "");
        let det = "";
        try { det = JSON.parse(t)?.error?.message || ""; } catch { det = t.slice(0, 200); }
        return jsonR({ error: "Drive rechazo el archivo: " + (det || ("HTTP " + r.status)) }, 502);
      }

      return new Response(r.body, {
        status: 200,
        headers: {
          ...cors,
          "Content-Type": r.headers.get("content-type") || "application/pdf",
          "Content-Disposition": 'inline; filename="' + nombreAscii(c.cv_filename || ("CV " + c.id + ".pdf")) + '"',
          "Cache-Control": "private, no-store",
        },
      });
    }

    /* v12: sin PIN, solo para los ids de SIN_PIN_IDS y con token de sesion valido.
       Cualquier otro caso sigue por el PIN, igual que hasta v11. */
    let user: any = null;
    if (!pin && token) {
      const u = await validarToken(supabase, String(token));
      if (!u) return jsonR({ error: "sesion invalida" }, 401);
      if (!SIN_PIN_IDS.includes(Number(u.id))) return jsonR({ error: "falta pin" }, 400);
      user = { nombre: u.nombre, rol: u.rol, activo: u.activo };
    } else {
      if (!pin) {
        return new Response(JSON.stringify({ error: "falta pin" }), {
          status: 400, headers: { ...cors, "Content-Type": "application/json" } });
      }

      const { data: porPin } = await supabase
        .from("colaboradores").select("nombre, rol, activo")
        .eq("pin", String(pin)).eq("activo", true).maybeSingle();
      user = porPin;

      if (!user) {
        return new Response(JSON.stringify({ error: "pin invalido" }), {
          status: 401, headers: { ...cors, "Content-Type": "application/json" } });
      }
    }
    if (!ROLES_PANEL.includes(String(user.rol))) {   // v10: + tecnico
      return new Response(JSON.stringify({ error: "sin permiso" }), {
        status: 403, headers: { ...cors, "Content-Type": "application/json" } });
    }

    const json = (b: any, s = 200) =>
      new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

    // NUEVO: disparar el procesamiento de Gmail via Apps Script webapp
    if (accion === "procesar") {
      const { data: cfg } = await supabase.from("app_config").select("value").eq("key", "cv_webapp_url").single();
      if (!cfg?.value) {
        return new Response(JSON.stringify({ error: "webapp_url no configurada" }), {
          status: 500, headers: { ...cors, "Content-Type": "application/json" } });
      }
      const waResp = await fetch(cfg.value, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: SHARED_SECRET }),
        redirect: "follow",
      });
      const txt = await waResp.text();
      let parsed: any = null;
      try { parsed = JSON.parse(txt); } catch { /* HTML de Google: acceso denegado, login, etc. */ }
      if (!waResp.ok || !parsed || typeof parsed !== "object") {
        const titulo = (txt.match(/<title>([^<]*)/i) || [])[1] || "";
        return json({ error: `el Apps Script de talentos@ no respondio (HTTP ${waResp.status}${titulo ? ": " + titulo.trim() : ""})` }, 502);
      }
      return new Response(JSON.stringify({ ok: true, ...parsed }), {
        headers: { ...cors, "Content-Type": "application/json" } });
    }

    // -- v7: editor de criterios --------------------------------
    // Lee la rubrica vigente de una campana + sus versiones anteriores.
    if (accion === "rubrica_get") {
      if (!campana_id) return json({ error: "falta campana_id" }, 400);
      const { data: c } = await supabase
        .from("rec_campanas").select("id, codigo, nombre, rubrica")
        .eq("id", campana_id).maybeSingle();
      if (!c) return json({ error: "campana no encontrada" }, 404);
      const { data: h } = await supabase
        .from("rec_campanas_historial").select("id, rubrica, editado_por, created_at")
        .eq("campana_id", campana_id)
        .order("created_at", { ascending: false }).limit(20);
      return json({ ok: true, campana: c, historial: h ?? [] });
    }

    // Guarda una rubrica nueva. SIEMPRE archiva la vigente antes de pisarla.
    if (accion === "rubrica_set") {
      if (!campana_id) return json({ error: "falta campana_id" }, 400);
      const nueva = String(rubrica ?? "").trim();
      if (!nueva) return json({ error: "la rubrica no puede quedar vacia" }, 400);

      const { data: prev } = await supabase
        .from("rec_campanas").select("rubrica").eq("id", campana_id).maybeSingle();
      if (!prev) return json({ error: "campana no encontrada" }, 404);
      if (String(prev.rubrica ?? "") === nueva) return json({ ok: true, sin_cambios: true });

      // 1) snapshot de la vigente ANTES de sobrescribir
      if (prev.rubrica) {
        const { error: hErr } = await supabase.from("rec_campanas_historial")
          .insert({ campana_id, rubrica: prev.rubrica, editado_por: user.nombre });
        if (hErr) return json({ error: "no se pudo archivar la version anterior", detalle: hErr.message }, 500);
      }
      // 2) recien ahora sobrescribe
      const { error: uErr } = await supabase.from("rec_campanas")
        .update({ rubrica: nueva }).eq("id", campana_id);
      if (uErr) return json({ error: "no se pudo guardar", detalle: uErr.message }, 500);

      const { data: h } = await supabase
        .from("rec_campanas_historial").select("id, rubrica, editado_por, created_at")
        .eq("campana_id", campana_id)
        .order("created_at", { ascending: false }).limit(20);
      return json({ ok: true, historial: h ?? [] });
    }

    // Marca los CVs de una campana para que el batch de geat-cv-analisis los rehaga.
    if (accion === "marcar_repuntar") {
      if (!campana_id) return json({ error: "falta campana_id" }, 400);
      const { count, error: mErr } = await supabase.from("cv_postulaciones")
        .update({ bandera: "repuntuar", analisis_profundo: null, analisis_en: null }, { count: "exact" })
        .eq("campana_id", campana_id);
      if (mErr) return json({ error: "no se pudo marcar", detalle: mErr.message }, 500);
      return json({ ok: true, marcados: count ?? 0 });
    }
    // -- fin v7 -------------------------------------------------

    if (accion === "estado" && id && nuevo_estado) {
      if (!ESTADOS_VALIDOS.includes(nuevo_estado)) {
        return new Response(JSON.stringify({ error: "estado invalido" }), {
          status: 400, headers: { ...cors, "Content-Type": "application/json" } });
      }
      await supabase.from("cv_postulaciones").update({ estado: nuevo_estado }).eq("id", id);
      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...cors, "Content-Type": "application/json" } });
    }

    if (accion === "nota" && id) {
      await supabase.from("cv_postulaciones").update({ notas: nota ?? "" }).eq("id", id);
      return new Response(JSON.stringify({ ok: true }), {
        headers: { ...cors, "Content-Type": "application/json" } });
    }

    let q = supabase.from("cv_postulaciones")
      .select("id, nombre, email, telefono, ciudad, anos_obra, perfil, ejecuto_obra, puntaje, bandera, pretension_bs, resumen, estado, cv_filename, cuerpo_correo, links_detectados, gmail_link, notas, archivo_url, cv_drive_url, campana_id, created_at, analisis_profundo, analisis_en")
      .order("puntaje", { ascending: false });

    if (campana) {
      const { data: c } = await supabase.from("rec_campanas").select("id").eq("codigo", campana).maybeSingle();
      if (c) q = q.eq("campana_id", c.id);
    }

    const { data: cvs } = await q;
    const { data: campanas } = await supabase.from("rec_campanas").select("id, codigo, nombre, activa");

    return new Response(JSON.stringify({ ok: true, usuario: user.nombre, rol: user.rol, cvs: cvs ?? [], campanas: campanas ?? [] }), {
      headers: { ...cors, "Content-Type": "application/json" } });

  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500, headers: { ...cors, "Content-Type": "application/json" } });
  }
});
