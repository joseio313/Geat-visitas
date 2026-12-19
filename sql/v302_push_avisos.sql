/* ════════════════════════════════════════════════════════════════════════════
   v302 — AVISOS PUSH CON VOZ PARA LA APK DEL CRM
   ESTADO: FASE A APLICADA el 19-dic-2026 (secciones 1-10 y 13, sin triggers ni cron).
   FASE B PENDIENTE de su sí: los CREATE TRIGGER (7 y 8) y los cron.alter_job (11 y 12).

   Qué hace
   - Nada consulta la base cada tanto para "ver si hay algo": los avisos nacen de
     los mismos eventos que hoy ya llenan `notificaciones` (trigger AFTER INSERT)
     y de un trigger nuevo en `leads` (lead asignado a un captador).
   - Lo que depende de la hora (seguimientos del día, visita de mañana, visita en
     una hora, soltar lo retenido de noche) se cuelga de los DOS cron que YA
     existen (8:00 leads fríos y el de cada 15 min del bot). No se crea ningún
     cron nuevo.
   - Reglas para que sea ayuda y no fastidio:
       · lo que uno mismo agenda NO le avisa a él (tipo 'seguimiento' se ignora)
       · seguimientos del día: 1 solo aviso a las 8:00 con la cantidad
       · informativos: 1 resumen diario sin sonido
       · silencio 21:00–07:30 (lo urgente espera y sale agrupado después)
       · tope de 6 avisos con sonido por persona por día; después, en silencio
       · mismo aviso sobre el mismo cliente: no se repite en 2 horas
       · varios leads seguidos: 1 aviso "Te entraron N leads nuevos"
       · José Miguel excluido (app_config.push_excluidos)
   - El envío real lo hace la Edge Function `geat-push` (Firebase Cloud Messaging).
   ════════════════════════════════════════════════════════════════════════════ */

-- 1) Configuración (no pisa valores existentes)
insert into public.app_config(key, value, updated_at) values
  ('push_excluidos', 'José Miguel Gambarte', now()),
  ('push_tope_sonoros', '6', now()),
  ('push_silencio_desde', '21:00', now()),
  ('push_silencio_hasta', '07:30', now()),
  ('push_activo', 'true', now())
on conflict (key) do nothing;

-- 2) Dispositivos (teléfonos con la APK). Solo service_role: RLS sin políticas.
create table if not exists public.push_dispositivos (
  id            bigserial primary key,
  colaborador_id bigint not null,
  colaborador   text not null,
  fcm_token     text not null unique,
  app_version   text,
  activo        boolean not null default true,
  created_at    timestamptz not null default now(),
  last_seen     timestamptz not null default now()
);
create index if not exists push_dispositivos_col_idx on public.push_dispositivos(colaborador) where activo;
alter table public.push_dispositivos enable row level security;

-- 3) Cola de avisos (historial y control de reglas). Solo service_role.
create table if not exists public.push_cola (
  id          bigserial primary key,
  colaborador text not null,
  aviso       text not null,   -- lead_nuevo|leads_nuevos|visita_asignada|visita_1h|seguimientos_hoy|visita_manana|lead_sin_contactar|resumen
  nivel       text not null check (nivel in ('urgente','importante','info')),
  titulo      text not null,
  cuerpo      text,
  lead_id     bigint,
  ref         text,            -- clave anti-repetición
  canal       text,            -- canal Android usado al enviar
  estado      text not null default 'pendiente', -- pendiente|enviado|agrupado|descartado|sin_dispositivo|error
  detalle     text,
  creado      timestamptz not null default now(),
  enviado_at  timestamptz
);
create index if not exists push_cola_pend_idx on public.push_cola(colaborador) where estado = 'pendiente';
create index if not exists push_cola_env_idx  on public.push_cola(colaborador, enviado_at) where estado = 'enviado';
create index if not exists push_cola_ref_idx  on public.push_cola(ref, enviado_at) where ref is not null;
alter table public.push_cola enable row level security;

-- 4) Helpers
create or replace function public.fn_push_cfg(p_key text, p_def text)
returns text language sql stable set search_path = public as $$
  select coalesce((select value from app_config where key = p_key), p_def)
$$;

create or replace function public.fn_push_en_silencio()
returns boolean language plpgsql stable set search_path = public as $$
declare
  h  time := (now() at time zone 'America/La_Paz')::time;
  d  time := fn_push_cfg('push_silencio_desde','21:00')::time;
  a  time := fn_push_cfg('push_silencio_hasta','07:30')::time;
begin
  return h >= d or h < a;
end $$;

create or replace function public.fn_push_excluido(p_col text)
returns boolean language sql stable set search_path = public as $$
  select p_col is null or p_col = '' or
         p_col = any (string_to_array(fn_push_cfg('push_excluidos',''), ','))
$$;

create or replace function public.fn_push_canal(p_aviso text)
returns text language sql immutable as $$
  select case p_aviso
    when 'lead_nuevo'         then 'geat_lead_nuevo'
    when 'leads_nuevos'       then 'geat_leads_nuevos'
    when 'visita_asignada'    then 'geat_visita_asignada'
    when 'visita_1h'          then 'geat_visita_1h'
    when 'seguimientos_hoy'   then 'geat_seguimientos_hoy'
    when 'visita_manana'      then 'geat_visita_manana'
    when 'lead_sin_contactar' then 'geat_lead_sin_contactar'
    else 'geat_info' end
$$;

-- 5) Encolar (no envía; despachar decide cuándo y cómo)
create or replace function public.fn_push_encolar(
  p_col text, p_aviso text, p_nivel text, p_titulo text, p_cuerpo text,
  p_lead_id bigint, p_ref text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if fn_push_cfg('push_activo','true') <> 'true' or fn_push_excluido(p_col) then return; end if;
  insert into push_cola(colaborador, aviso, nivel, titulo, cuerpo, lead_id, ref)
  values (p_col, p_aviso, p_nivel, left(p_titulo,120), left(p_cuerpo,240), p_lead_id, p_ref);
end $$;

-- 6) Despachar: aplica las reglas y manda lo que corresponde a geat-push
create or replace function public.fn_push_despachar(p_col text)
returns int language plpgsql security definer set search_path = public, extensions as $$
declare
  v_tokens   text[];
  v_msgs     jsonb := '[]'::jsonb;
  v_tope     int := fn_push_cfg('push_tope_sonoros','6')::int;
  v_sonoros  int;
  v_hoy      date := (now() at time zone 'America/La_Paz')::date;
  v_n        int;
  v_nombres  text;
  v_ids      bigint[];
  v_lead     bigint;
  r          record;
  v_canal    text;
  v_enviados int := 0;
begin
  perform pg_advisory_xact_lock(hashtext('geat_push:' || p_col));

  select array_agg(fcm_token) into v_tokens
    from push_dispositivos where colaborador = p_col and activo;
  if v_tokens is null then
    update push_cola set estado = 'sin_dispositivo'
     where colaborador = p_col and estado = 'pendiente';
    return 0;
  end if;

  if fn_push_en_silencio() then return 0; end if;  -- queda pendiente; lo suelta el cron de 15 min

  select count(*) into v_sonoros from push_cola
   where colaborador = p_col and estado = 'enviado'
     and canal not in ('geat_info','geat_silencioso')
     and (enviado_at at time zone 'America/La_Paz')::date = v_hoy;

  -- 6a) Leads nuevos: agrupados. Si ya salió uno en los últimos 10 min, se espera.
  select count(*), array_agg(id order by id), string_agg(left(titulo,40), ', ' order by id),
         min(lead_id)
    into v_n, v_ids, v_nombres, v_lead
    from push_cola where colaborador = p_col and estado = 'pendiente' and aviso = 'lead_nuevo';
  if v_n > 0 and not exists (
       select 1 from push_cola where colaborador = p_col and estado = 'enviado'
          and aviso in ('lead_nuevo','leads_nuevos') and enviado_at > now() - interval '10 minutes') then
    v_canal := case when v_sonoros >= v_tope then 'geat_silencioso'
                    else fn_push_canal(case when v_n = 1 then 'lead_nuevo' else 'leads_nuevos' end) end;
    v_msgs := v_msgs || jsonb_build_object(
      'cola_id', v_ids[1], 'canal', v_canal,
      'titulo', case when v_n = 1 then 'Te entró un lead nuevo' else 'Te entraron ' || v_n || ' leads nuevos' end,
      'cuerpo', left(v_nombres, 200),
      'lead_id', case when v_n = 1 then v_lead end,
      'aviso', case when v_n = 1 then 'lead_nuevo' else 'leads_nuevos' end);
    update push_cola set estado = 'enviado', enviado_at = now(), canal = v_canal where id = v_ids[1];
    update push_cola set estado = 'agrupado', enviado_at = now() where id = any (v_ids[2:]);
    if v_canal <> 'geat_silencioso' then v_sonoros := v_sonoros + 1; end if;
  end if;

  -- 6b) El resto, uno por uno
  for r in select * from push_cola
            where colaborador = p_col and estado = 'pendiente' and aviso <> 'lead_nuevo'
            order by case nivel when 'urgente' then 1 when 'importante' then 2 else 3 end, id
  loop
    if r.ref is not null and exists (
         select 1 from push_cola where ref = r.ref and estado = 'enviado'
            and enviado_at > now() - interval '2 hours') then
      update push_cola set estado = 'descartado', detalle = 'repetido < 2h' where id = r.id;
      continue;
    end if;
    v_canal := fn_push_canal(r.aviso);
    if v_canal <> 'geat_info' and v_sonoros >= v_tope then v_canal := 'geat_silencioso'; end if;
    v_msgs := v_msgs || jsonb_build_object('cola_id', r.id, 'canal', v_canal, 'titulo', r.titulo,
                                           'cuerpo', r.cuerpo, 'lead_id', r.lead_id, 'aviso', r.aviso);
    update push_cola set estado = 'enviado', enviado_at = now(), canal = v_canal where id = r.id;
    if v_canal not in ('geat_info','geat_silencioso') then v_sonoros := v_sonoros + 1; end if;
  end loop;

  v_enviados := jsonb_array_length(v_msgs);
  if v_enviados > 0 then
    perform net.http_post(
      url := 'https://jsacnpgpnvoslrpurfxc.supabase.co/functions/v1/geat-push',
      headers := jsonb_build_object('Content-Type','application/json',
                                    'x-geat-key', fn_push_cfg('sheet_sync_key','')),
      body := jsonb_build_object('action','enviar','tokens', to_jsonb(v_tokens), 'mensajes', v_msgs),
      timeout_milliseconds := 15000);
  end if;
  return v_enviados;
end $$;

-- 7) Desde `notificaciones` (lo que el CRM ya genera)
create or replace function public.fn_push_desde_notificacion()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_nombre text := regexp_replace(coalesce(NEW.titulo,''), '^[^:]*:\s*', '');
begin
  -- recordatorios a futuro: los cubre el resumen de las 8:00 y el aviso de 1 hora
  if NEW.fecha_programada is not null and NEW.fecha_programada > now() + interval '2 minutes' then
    return NEW;
  end if;

  if NEW.tipo in ('visita','lead_asignado')
     or (NEW.tipo = 'evento_grupal'
         and (NEW.titulo like '📌 Nueva visita%' or NEW.titulo like '🔄 Visita reagendada%')
         and (NEW.mensaje like 'Sos responsable%' or NEW.mensaje like 'Para tu conocimiento%')) then
    perform fn_push_encolar(NEW.destinatario, 'visita_asignada', 'urgente',
      case when NEW.titulo like '🔄%' then 'Te reagendaron una visita' else 'Te agendaron una visita' end,
      v_nombre || coalesce(' · ' || split_part(NEW.mensaje, chr(10), 1), ''),
      NEW.lead_id, 'visita:' || coalesce(NEW.lead_id::text, NEW.id::text) || ':' || NEW.destinatario);
    perform fn_push_despachar(NEW.destinatario);
  end if;
  -- 'seguimiento' (lo que uno mismo agenda) y el aviso general al equipo: sin push.
  return NEW;
exception when others then
  return NEW;  -- un aviso que falla nunca puede voltear la operación del CRM
end $$;

drop trigger if exists trg_push_notificacion on public.notificaciones;
create trigger trg_push_notificacion after insert on public.notificaciones
  for each row execute function public.fn_push_desde_notificacion();

-- 8) Lead asignado a un captador (hoy no genera ningún aviso)
create or replace function public.fn_push_lead_asignado()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if NEW.captador is null or NEW.captador = '' or coalesce(NEW.archivado,false) then return NEW; end if;
  if TG_OP = 'UPDATE' and OLD.captador is not distinct from NEW.captador then return NEW; end if;
  perform fn_push_encolar(NEW.captador, 'lead_nuevo', 'urgente',
    coalesce(nullif(trim(NEW.nombre),''), 'Cliente sin nombre'), null, NEW.id, 'lead:' || NEW.id);
  perform fn_push_despachar(NEW.captador);
  return NEW;
exception when others then
  return NEW;
end $$;

drop trigger if exists trg_push_lead_asignado on public.leads;
create trigger trg_push_lead_asignado after insert or update of captador on public.leads
  for each row execute function public.fn_push_lead_asignado();

-- 9) Resumen de las 8:00 (se agrega al cron existente de leads fríos)
create or replace function public.fn_push_resumen_diario()
returns void language plpgsql security definer set search_path = public as $$
declare
  c record;
  v_hoy    date := (now() at time zone 'America/La_Paz')::date;
  v_seg    int; v_vis int; v_frio2 int; v_frio_viejo int; v_eq int;
begin
  if fn_push_cfg('push_activo','true') <> 'true' then return; end if;
  for c in select distinct colaborador from push_dispositivos where activo loop
    continue when fn_push_excluido(c.colaborador);

    -- seguimientos de hoy: tareas de su agenda + próximos contactos de sus leads
    select count(distinct coalesce(x.lead_id::text, x.k)) into v_seg from (
      select lead_id::bigint, 'a' || id as k from agenda_personal
       where colaborador = c.colaborador and coalesce(activo,true) and not coalesce(completada,false)
         and (fecha_programada at time zone 'America/La_Paz')::date = v_hoy
      union all
      select id, 'l' || id from leads
       where captador = c.colaborador and not coalesce(archivado,false)
         and coalesce(estado,'') not in ('cerrado_ganado','cerrado_perdido')
         and (proximo_contacto at time zone 'America/La_Paz')::date = v_hoy
    ) x;
    if v_seg > 0 then
      perform fn_push_encolar(c.colaborador, 'seguimientos_hoy', 'importante',
        'Tenés ' || v_seg || case when v_seg = 1 then ' seguimiento' else ' seguimientos' end || ' para hoy',
        'Abrí Mi agenda para verlos', null, 'seg:' || v_hoy || ':' || c.colaborador);
    end if;

    select count(*) into v_vis from agenda_grupal
     where (captador = c.colaborador or cerrador = c.colaborador)
       and (tipo like 'visita%' or tipo = 'reagendo')
       and (fecha_inicio at time zone 'America/La_Paz')::date = v_hoy + 1;
    if v_vis > 0 then
      perform fn_push_encolar(c.colaborador, 'visita_manana', 'importante',
        case when v_vis = 1 then 'Mañana tenés una visita' else 'Mañana tenés ' || v_vis || ' visitas' end,
        null, null, 'vman:' || v_hoy || ':' || c.colaborador);
    end if;

    select count(*) filter (where titulo like '%(2 días)%'),
           count(*) filter (where titulo not like '%(2 días)%')
      into v_frio2, v_frio_viejo
      from notificaciones
     where destinatario = c.colaborador and tipo = 'lead_frio'
       and (created_at at time zone 'America/La_Paz')::date = v_hoy;
    if v_frio2 > 0 then
      perform fn_push_encolar(c.colaborador, 'lead_sin_contactar', 'importante',
        case when v_frio2 = 1 then 'Tenés un lead sin contactar' else 'Tenés ' || v_frio2 || ' leads sin contactar' end,
        'Llevan 2 días sin primer contacto', null, 'frio:' || v_hoy || ':' || c.colaborador);
    end if;

    select count(*) into v_eq from agenda_grupal
     where (tipo like 'visita%' or tipo = 'reagendo')
       and (fecha_inicio at time zone 'America/La_Paz')::date = v_hoy;
    if v_frio_viejo > 0 or v_eq > 0 then
      perform fn_push_encolar(c.colaborador, 'resumen', 'info', 'Resumen del día',
        concat_ws(' · ',
          case when v_eq > 0 then v_eq || ' visitas del equipo hoy' end,
          case when v_frio_viejo > 0 then v_frio_viejo || ' leads fríos de 7 o 30 días' end),
        null, 'res:' || v_hoy || ':' || c.colaborador);
    end if;

    perform fn_push_despachar(c.colaborador);
  end loop;
end $$;

-- 10) Cada 15 min (se agrega al cron existente del bot): visita en 1 hora + soltar retenidos
create or replace function public.fn_push_cada_15()
returns void language plpgsql security definer set search_path = public as $$
declare
  v record;
  c record;
begin
  if fn_push_cfg('push_activo','true') <> 'true' then return; end if;
  for v in
    select g.id, g.titulo, g.fecha_inicio, u.col
      from agenda_grupal g
      cross join lateral (values (g.captador), (g.cerrador)) as u(col)
     where g.fecha_inicio > now() + interval '40 minutes'
       and g.fecha_inicio <= now() + interval '60 minutes'
       and (g.tipo like 'visita%' or g.tipo = 'reagendo')
       and u.col is not null and u.col <> ''
  loop
    if not exists (select 1 from push_cola where ref = 'v1h:' || v.id || ':' || v.col) then
      perform fn_push_encolar(v.col, 'visita_1h', 'urgente', 'Tenés una visita en una hora',
        regexp_replace(coalesce(v.titulo,''), '^[^:]*:\s*', '') || ' · ' ||
          to_char(v.fecha_inicio at time zone 'America/La_Paz', 'HH24:MI'),
        null, 'v1h:' || v.id || ':' || v.col);
    end if;
  end loop;

  for c in select distinct colaborador from push_cola where estado = 'pendiente' loop
    perform fn_push_despachar(c.colaborador);
  end loop;
end $$;

-- 11) Colgar de los cron que YA existen (no se crea ninguno nuevo)
select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'notificar-leads-frios-diario'),
  command := 'SELECT public.notificar_leads_frios(); SELECT public.fn_push_resumen_diario();');
-- bot-recordatorios: se conserva su comando y se le suma la línea de avisos
select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'bot-recordatorios'),
  command := (select rtrim(command, E' \n;') || '; select public.fn_push_cada_15();'
                from cron.job where jobname = 'bot-recordatorios'));

-- 12) Limpieza: la cola guarda 30 días (se suma al archivado semanal existente)
select cron.alter_job(job_id := (select jobid from cron.job where jobname = 'archivar-notificaciones-semanal'),
  command := 'SELECT public.fn_archivar_notificaciones(30); DELETE FROM public.push_cola WHERE creado < now() - interval ''30 days'';');


-- 13) Las funciones de push no se exponen por la API (anon/authenticated)
revoke all on function public.fn_push_despachar(text), public.fn_push_encolar(text,text,text,text,text,bigint,text),
  public.fn_push_resumen_diario(), public.fn_push_cada_15(), public.fn_push_cfg(text,text),
  public.fn_push_en_silencio(), public.fn_push_excluido(text) from public, anon, authenticated;

/* ── REVERSIÓN (si hay que apagar todo) ──────────────────────────────────────
   update app_config set value = 'false' where key = 'push_activo';   -- apagado inmediato
   -- o desarmar:
   drop trigger if exists trg_push_notificacion on public.notificaciones;
   drop trigger if exists trg_push_lead_asignado on public.leads;
   select cron.alter_job(job_id := (select jobid from cron.job where jobname='notificar-leads-frios-diario'),
     command := 'SELECT public.notificar_leads_frios();');
   (bot-recordatorios y archivar-notificaciones: quitar la línea agregada)
   ─────────────────────────────────────────────────────────────────────────── */
