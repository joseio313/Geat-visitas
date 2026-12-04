# GEAT CRM Development Guardian

## REGLA #1: NUNCA entregar sin verificar
Cada cambio DEBE pasar por este ciclo: EDITAR → VALIDAR JS → VERIFICAR FUNCIONALIDAD → COMMIT → PUSH

## REGLA #2: PUSH AUTOMÁTICO tras cada commit exitoso (autorizado, sin preguntar)
Después de CADA commit que haya pasado validación JS y con index_v52.html sincronizado
con index.html: ejecutar `git push origin main` automáticamente, sin pedir confirmación.
Luego verificar que quedó en producción con:
  curl -s https://raw.githubusercontent.com/joseio313/Geat-visitas/main/version.json
Reportar al usuario el version.json que devuelve ese curl (no alcanza con el archivo local
o con `git log`) — esa es la confirmación de que el push realmente llegó a GitHub.
Si el curl no coincide con la versión recién commiteada: reintentar el push y avisar,
NUNCA reportar éxito sin esa verificación remota.

## ARCHIVO DE PRODUCCIÓN
El archivo es **index.html** (SIN tilde/acento). `indice.html` no existe. Confirmado: 95 commits, URL https://joseio313.github.io/Geat-visitas/ da 200 OK.

## ANTES de editar:
1. git pull origin main
2. wc -l index.html — debe tener 6000+ líneas
3. grep "GEAT CRM" index.html | head -1 — confirmar título correcto

## AL editar:
1. NUNCA reconstruir — solo editar secciones con grep -n para ubicar
2. NUNCA borrar funciones existentes
3. NUNCA usar .catch() encadenado a sb.from().insert/update/delete
4. SIEMPRE usar try/catch o .then() para Supabase
5. CSS: usar SOLO clases que existan de verdad en el bloque `<style>` (líneas 16-650).
   Las correctas, verificadas en v173:
   - inputs, selects y textareas → `form-control`  (+ `form-label`, `form-group`, `form-row`, `form-help`)
   - botones → `btn-primary`, `btn-ghost`, `btn-secondary`
   - títulos de sección → `section-title`
   OJO: `finput`, `fselect`, `ftextarea` y `btn-red` **NO existen** (la versión vieja de
   esta regla las nombraba; un formulario que las use sale sin estilo). `btn-sm` tampoco
   está definida: se usa 82 veces pero no hace nada — el tamaño chico se logra con
   `style="font-size:11px"`, que es lo que hace todo el código.
   Ante la duda, confirmar antes de usar una clase:
     grep -c '\.nombreclase{' index.html

## DESPUÉS de CADA edición — VALIDAR JS:
El bloque grande abre con `<script>` pelado (NO `<script charset`), así que el comando
viejo (`sed -n '/<script charset/,...'`) extraía **0 líneas** y `node --check` daba "OK"
sobre un archivo vacío: nunca validó nada. Además `<(...)` no funciona en Windows
(node intenta abrir `C:\proc\<pid>\fd\N`). Usar el rango real + archivo temporal:

    A=$(grep -n '^<script>$' index.html | head -1 | cut -d: -f1)
    B=$(grep -n '^</script>$' index.html | tail -1 | cut -d: -f1)
    sed -n "$((A+1)),$((B-1))p" index.html > /tmp/check.js
    wc -l /tmp/check.js      # DEBE dar miles de líneas — si da 0, la validación es falsa
    node --check /tmp/check.js

1. El `wc -l` es parte de la validación, no un extra: sin él, un "JS OK" no prueba nada.
2. Si falla: git checkout index.html y reportar error ANTES de seguir

## ANTES de commit — VERIFICACIÓN OBLIGATORIA:
Para CADA función nueva o modificada, ejecutar grep para confirmar que:
1. La función existe: grep -c "function nombreFuncion" index.html
2. Si inserta en Supabase: NO tiene .catch() directo, SÍ tiene try/catch
3. Si modifica calendario: tiene "await cargarAgendaPersonal()" Y "renderInicioCal()" después del insert
4. Si modifica agenda grupal: tiene "renderCalendario()" después del insert
5. Si modifica leads: tiene "renderLeads()" o "loadLeads()" después del update
6. Todas las funciones async que guardan datos tienen refreshes al final

## CHECKLIST POST-GUARDADO (verificar para CADA función que guarda datos):
grep -A 5 "función que guarda" index.html debe contener:
- [ ] try{ await sb.from(...) }catch(e){toast('Error: '+e.message,'error')}
- [ ] await cargarAgendaPersonal() (si toca agenda)
- [ ] renderInicioCal() (si toca calendario)
- [ ] renderCalendario() (si toca agenda grupal)
- [ ] toast de confirmación
- [ ] NO tiene .catch(function(){}) encadenado

## TIMEZONE — REGLA CRÍTICA
Bolivia es UTC-4. Para fechas de DISPLAY o COMPARACIÓN de calendario, SIEMPRE usar:
  ymdLocal(d) — función definida en index.html cerca de toast()
  → ymdLocal(new Date())  en lugar de  new Date().toISOString().slice(0,10)
  → ymdLocal(algFecha)    en lugar de  algFecha.toISOString().slice(0,10)
Solo dejar toISOString() SIN .slice(0,10) para timestamps completos guardados en Supabase.

## BAJA DE UNA FILA DE agenda_personal — REGLA CRÍTICA
Dar de baja una tarea o visita es **SOLO `activo=false`**. NUNCA `completada=true`.
`completada=true` significa "ocurrió" y dispara en la base `fn_registrar_visita_atendida`:
el lead pasa a `visita_realizada`, y si el tipo empieza con "Visita oficina" además
`visito_oficina=true` y `fecha_visita_oficina=hoy`.
Pasó el 20-ago-2026 limpiando el duplicado del lead 7414: marcó como asistida una
visita del día siguiente y hubo que revertir el lead a mano.
Vale igual para el código y para la limpieza a mano desde el SQL editor.
El aviso está en index.html (bloque v208, arriba de la sección de visitas) y como
COMMENT en la tabla y en las columnas `completada` / `activo`.

## MONTOS — REGLA VIGENTE DESDE EL 8-SEP-2026 (v237)
La regla vieja era "al equipo se le muestra m2, nunca dinero". **Ya no.** Los montos
SI se muestran en los paneles de equipo, y en toda metrica de ventas el orden es
fijo: **monto -> m2 -> precio/m2**. Aplicado en Mis numeros, Reportes
(KPI + resumen por vendedor + reporte por vendedor) y celebraciones.

Lo que **no** cambio es por donde viaja el dinero:
- `leads.monto_contrato` y `monto_reserva` siguen SIN SELECT para anon (v202b/v203).
  Un `curl` con la anon key sigue devolviendo 42501. **No revertir ese GRANT.**
- Todo monto que ve el front pasa por **geat-montos**, que revalida el token de
  sesion y recorta el alcance con el nombre del TOKEN, nunca con el del body.
- Tampoco se copia un monto a una tabla que anon pueda leer (`celebraciones` tiene
  la columna `monto` y sigue sin escribirse: el importe se pide con la accion
  `montos_de_leads`).
- Cambiar QUIEN ve un monto = tocar la lista de acciones de geat-montos.
  Nunca el GRANT de la columna.

`monto_contrato` esta en **Bs** (medido: 559.384 por 174,5 m2 = 3.206/m2).
**Bs es la moneda principal de todo el CRM** y el equivalente en USD va entre
parentesis, con `app_config.tipo_cambio_usd_bs` y NUNCA una constante:
- `fmtBsUsd(n,dec)` / `fmtBsUsdTxt(n,dec)` — formateadores globales (v239).
- El TC se lee UNA vez en `loadCatalogs` y queda en `_TC`. **Sin fallback**: si no
  se pudo leer, `_TC` es null y no se muestra equivalente. No inventar una
  cotizacion. (Cuidado: hasta v239 `_cobTC()` decia leerlo de app_config pero el
  `.like('key','cobranza%')` nunca lo traia y usaba el 6.96 del fallback.)
- En Cobranzas: lo de UN contrato va en la moneda del contrato; **todo agregado
  que cruce contratos se normaliza a Bs primero** (`_cobABs`/`_cobSumaBs`).
  Hay contratos en USD (OJ-2026-006).

## CIERRES: SIEMPRE POR fecha_contrato (v240)
La carga retroactiva de contratos es correcta y va a seguir pasando. **Todo
reporte mensual de cierres se corta por `fecha_contrato`, nunca por
`created_at`.** Aplica a Gerencia (`_gerMes`, sin fallback), al KPI y al resumen
por vendedor de Reportes, al reporte por vendedor del modal, a Mis numeros y a la
tabla de productividad de Admin. `reportes_leads` de geat-montos devuelve las dos
cohortes por separado: `leads` (creados) y `cierres` (firmados).

**La excepcion es el EMBUDO** (`renderFunnel` y el de Mis numeros): un embudo
sigue a UNA cohorte de leads a lo largo de su vida, asi que ahi "Ganados" va por
cohorte de creacion. No "arreglarlo".

## VISITA QUE NO OCURRIO (v239)
El chip "🚫 No asistio" de `modalResultadoVisita` es la unica salida correcta:
`resultado_estado='no_asistio'`, `visito_oficina=false`, `estado='en_seguimiento'`
y la fila de agenda **solo `activo=false`**. Ver la regla de baja mas arriba.

**Excepcion (4-dic-2026, v295, autorizada por el CEO):** si el lead esta reservado o
ya visito, "No asistio" SOLO da de baja la cita: no vuelve a seguimiento ni se borra
`visito_oficina`. Todo resultado de visita (Asistio / No asistio / Reprogramo) pasa
por `_visRegistrar` / `visReprogramar`, que nunca usan `completada=true`.

## RESULTADO DE VISITA: DOS EFECTOS CONOCIDOS Y ACEPTADOS (4-dic-2026, v295-v297)
- **"Asistio" cierra mas que la cita.** Si el lead pasa al cerrador, la base
  (`fn_tarea_para_nuevo_cerrador`) completa las tareas abiertas que no son de visita,
  incluso las futuras de la captadora (ej.: una Indagacion). Aceptado por el CEO: no
  tocar el trigger sin orden.
- **Desde una tarea de visita no se marca ganado ni perdido.** La ficha muestra solo
  Asistio / No asistio / Reprogramo; ganado/perdido se marca desde la tarea que queda.
- El selector Estado (`#fin-estado`) no ofrece las opciones "Visita ..." (v297): no
  volver a agregarlas, completar una tarea con ese tipo marca la visita como asistida.
- `historial_lead.etapa` es NOT NULL: todo insert la lleva y revisa `error`.

## NUNCA:
- Hardcodear API keys
- Devolverle a anon el SELECT de monto_contrato / monto_reserva (ver la regla de montos)
- Dejar console.log en producción
- Usar .catch() directo en sb.from()
- Usar new Date().toISOString().slice(0,10) para comparar/mostrar fechas — usar ymdLocal()
- Entregar sin verificar que los refreshes están presentes
- Decir "listo" sin confirmar que grep muestra las líneas correctas
