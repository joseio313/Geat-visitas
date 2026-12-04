-- Atribución de anuncios — APLICADO el 3-dic-2026 con OK del CEO.
-- anon/authenticated: SOLO lectura sobre anuncios_campana (sin insert/update ni
-- secuencia). Los anuncios se cargan por SQL o por service_role.
-- Las políticas insert/update existen pero están inertes: no hay GRANT.

create table if not exists public.anuncios_campana (
  id serial primary key,
  campana_id integer not null references public.campanas(id),
  nombre text not null,
  activo boolean not null default true,
  created_at timestamptz default now()
);
alter table public.anuncios_campana enable row level security;
revoke all on public.anuncios_campana from anon, authenticated;
revoke all on sequence public.anuncios_campana_id_seq from anon, authenticated;

drop policy if exists anuncios_campana_select on public.anuncios_campana;
create policy anuncios_campana_select on public.anuncios_campana for select using (true);
drop policy if exists anuncios_campana_insert on public.anuncios_campana;
create policy anuncios_campana_insert on public.anuncios_campana for insert with check (true);
drop policy if exists anuncios_campana_update on public.anuncios_campana;
create policy anuncios_campana_update on public.anuncios_campana for update using (true) with check (true);

grant select on public.anuncios_campana to anon, authenticated;

alter table public.leads
  add column if not exists anuncio_id integer references public.anuncios_campana(id);
grant select (anuncio_id) on public.leads to anon;

-- ── ROLLBACK (en este orden; borra los anuncios y la atribución cargada) ──
-- alter table public.leads drop column if exists anuncio_id;
-- drop table if exists public.anuncios_campana;
