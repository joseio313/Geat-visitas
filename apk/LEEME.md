# APK del CRM GEAT (v302) — en preparación, NO publicado

La APK abre el CRM publicado (https://joseio313.github.io/Geat-visitas/), así que
cada mejora del CRM llega sola, sin reinstalar. Lo único propio de la APK son los
avisos push con voz.

## Piezas
| Pieza | Dónde | Estado |
|---|---|---|
| App Android (Capacitor 9) | `apk/` | lista en esta rama |
| Registro del teléfono + canales con voz | `index.html` (bloque v302) | en esta rama, no en main |
| Reglas de avisos (tablas, triggers, resumen 8:00) | `sql/v302_push_avisos.sql` | escrito, NO aplicado |
| Envío por Firebase | `supabase/functions/geat-push` | escrito, NO desplegado |
| Build automático | `.github/workflows/apk.yml` | corre en cada push a esta rama |
| Audios de voz (OpenAI, voz coral) | `apk/android/app/src/main/res/raw/` y `sonidos/` | listos |

## Pasos de Firebase (los hace José Miguel, una sola vez)
1. Entrar a https://console.firebase.google.com con la cuenta de Google de la empresa → **Crear proyecto** → nombre `GEAT CRM` → Analytics desactivado.
2. En el proyecto: **Agregar app → Android** → nombre del paquete `com.geatconsulting.crm` → Registrar → **descargar google-services.json**.
3. Ese archivo va como secreto del repo: GitHub → Geat-visitas → Settings → Secrets and variables → Actions → New repository secret → nombre `GOOGLE_SERVICES_JSON`, pegar el contenido.
4. Firebase → ⚙ Configuración del proyecto → **Cuentas de servicio** → Generar nueva clave privada (descarga un .json).
5. Ese .json va en Supabase → proyecto del CRM → Edge Functions → Secrets → nombre `FCM_SERVICE_ACCOUNT`, pegar el contenido.

Ninguna de esas claves se sube al repo (el repo es público).

## Para publicar (con el sí de José Miguel)
1. Aplicar `sql/v302_push_avisos.sql` en Supabase.
2. Desplegar la Edge Function `geat-push` (verify_jwt = false).
3. Pasar el bloque v302 de `index.html` a main (+ carpeta `sonidos/`).
4. Bajar la APK del run de Actions y pasarla por WhatsApp. En el teléfono: permitir "instalar apps desconocidas" y aceptar los avisos.

## Apagar todo
`update app_config set value='false' where key='push_activo';`
