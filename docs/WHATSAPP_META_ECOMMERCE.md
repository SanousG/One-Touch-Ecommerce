# WhatsApp Meta en One Touch Ecommerce

Para el alta habitual por negocio, seguir [Meta comercial](WHATSAPP_META_MANAGED.md). Los pasos y las variables `META_M42_TEST_*` de este documento pertenecen al piloto aislado.

El candidato usa las conexiones, contactos, conversaciones, mensajes y flujos del Ecommerce. Wasender conserva su QR, callback y trabajador actuales. Configuración → WhatsApp permite a un `OWNER` registrar Meta cuando el alta está habilitada para su negocio. La bandeja permite elegir una conexión; en una conexión sintética puede simular texto o un bloque del borrador guardado. El editor admite texto, hasta tres botones, listas y nombre/idioma de una plantilla oficial sin parámetros. La plantilla solo sale si coincide con la aprobada y fijada en el servidor.

Meta queda apagado por defecto. `BUY_NOW` registra la transición al bloque Checkout existente y el simulador permite recorrer el bloque sin cobros, pedidos ni reservas. `MORE_INFO` pasa al bloque configurado, con una vista previa en el historial cuando el destino es texto Meta. `HUMAN_AGENT` puede pasar a atención humana. Los flujos Meta se guardan como borradores: el motor publicado de Wasender no ejecuta bloques Meta y la bandeja de una conexión oficial no abre el envío general. La primera operación oficial la realiza el operador autorizado, con un solo UUID por autorización.

Para repetir las pruebas locales, usar Node 26 y una fixture PostgreSQL desechable en `127.0.0.1`, con usuario `meta_m4` y base `one_touch_meta_m4`. `DATABASE_URL` debe apuntar solo a esa fixture, sin parámetros adicionales; no cargar el `.env` del Ecommerce. Definir `META_M4_MODE=synthetic`, dos secretos `synthetic-…` distintos para HMAC y challenge y una clave de cifrado local. Ejecutar `npm ci`, `npm run db:migrate:deploy` contra la fixture, `npm run lint`, `npm run build`, `npm run typecheck`, `npm run test:meta` y `npm run test:meta:artifact`. La suite inicia Next y stubs Graph/Queue en loopback; `test:meta:pool` usa la fixture PgBouncer local con `META_M42_POOL_TEST_URL` y `META_M42_POOL_TEST_CA`. Docker es opcional para las fixtures locales.

## 1. Verificar Supabase y respaldar, cuando se autorice

Usar el Supabase existente y verificar su *project ref* con el de las DSN desplegadas. En el pooler, el host y la base `postgres` pueden ser comunes a varios proyectos: el sufijo de usuario también debe coincidir. El propietario debe confirmar que las filas son de prueba y que no se interfiere con tráfico comercial. Ninguna de las consultas ni comandos de esta sección se ejecuta contra Supabase en esta fase.

Con la conexión directa o de sesión aprobada, TLS verificado y credenciales fuera del historial de comandos (por ejemplo, servicio libpq `ecommerce-review` y archivo de contraseña protegido), inventariar:

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SELECT current_database(), current_user, current_schema(), current_schemas(true);
SELECT migration_name, checksum, started_at, finished_at, rolled_back_at
FROM public._prisma_migrations ORDER BY started_at;
SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;
SELECT tablename, policyname, roles, cmd FROM pg_policies
WHERE schemaname = 'public' ORDER BY tablename, policyname;
SELECT grantee, table_name, privilege_type FROM information_schema.table_privileges
WHERE table_schema = 'public' AND table_name IN (
  'whatsapp_connections', 'whatsapp_contacts', 'conversations', 'conversation_messages',
  'conversation_events', 'webhook_events', 'outbound_messages', 'sales_flow_versions'
) ORDER BY table_name, grantee, privilege_type;
ROLLBACK;
```

Comparar las migraciones existentes y sus checksums con Git y `prisma migrate status` desde la estación de operación. Revisar las políticas y privilegios **efectivos**, incluido acceso API de `anon`/`authenticated`, propiedad, herencias y grupos. El único SQL nuevo de Prisma es [`20261212000000_meta_ecommerce/migration.sql`](../prisma/migrations/20261212000000_meta_ecommerce/migration.sql): estados, columnas, índices, check y trigger de asignación. SHA-256 registrado en la fixture: `69e77e915432a0e1315ca777eea32360890d9139adc13dbe264337db092c3cb2`. No agrega tablas, grants ni políticas RLS. Hay ocho migraciones comerciales posteriores a `main` y anteriores a Meta en el candidato; solo el historial alojado puede confirmar cuáles ya existen. Si faltan o hay deriva, revisar el SQL comercial por separado antes de autorizar `migrate deploy`, que aplica **todas** las pendientes.

Antes de aplicar, crear y verificar un respaldo de datos de prueba. Usar una versión de `pg_dump` compatible con el servidor y una pausa de escrituras si se necesita comparar conteos exactos. Guardar el archivo fuera del repo y con acceso restringido:

```powershell
$backup = Join-Path $env:LOCALAPPDATA "Temp\opencode\ecommerce-pre-meta.dump"
pg_dump --dbname="service=ecommerce-review" --format=custom --file="$backup"
if ($LASTEXITCODE) { throw "pg_dump falló" }
pg_restore --list "$backup"
if ($LASTEXITCODE) { throw "No se puede leer el respaldo" }
Get-FileHash "$backup" -Algorithm SHA256
```

Restaurar en una instancia local desechable con las extensiones y roles que referencie el esquema de Supabase mediante `pg_restore --no-owner --no-privileges --exit-on-error --dbname="service=ecommerce-restore-loopback" "$backup"`. Verificar que el servicio de restauración apunta a loopback, que el historial y los conteos de las tablas de prueba coinciden y que se pueden leer las filas esperadas. No restaurar sobre Supabase durante el ensayo. Si alguien autoriza posteriormente la migración, ejecutar `prisma migrate deploy` fuera de Vercel con `DIRECT_URL` a ese destino verificado; comprobar de nuevo historial y esquema.

El perfil alojado exige identidad del rol/DB, esquema `public`, TLS `verify-full` y comentario de identificación `ecommerce-meta-m42:<modo>:<UUID>`. Registrar el comentario existente y aprobar este cambio de metadatos por separado antes de fijar el marcador. Usar un rol Meta sin DDL ni `BYPASSRLS` que ya tenga los permisos efectivos necesarios o someter sus grants mínimos a revisión; no relajar las políticas. Si el rol no tiene acceso autorizado a las filas de prueba, Meta permanece apagado. La aplicación general puede conservar su DSN con `META_DATABASE_URL` configurada para el mismo proyecto, base y esquema.

## 2. Autorizar publicación y ensayo sintético en Vercel

1. Aprobar el SHA candidato y el procedimiento de publicación en `one-touch-ecommerce` (rama de producción `main`). Confirmar Node `26.x`, proyecto/host, región, límites y permisos para Queue. Inspeccionar el artefacto vinculado: las cuatro Functions Meta son Node, `maxDuration=30`, no hay copia vendorizada de `cross-spawn` y el consumidor Queue no se expone por HTTP público. El perfil alojado requiere `VERCEL_ENV=production`; no adjuntar secretos reales ni el dominio público a una rama de Preview. Si no se puede abrir una ventana de prueba aprobada en el entorno existente, detenerse.
2. Publicar únicamente con autorización, inicialmente con las tres flags apagadas. Comprobar login, bandeja, tienda y Wasender. El webhook de Meta, el operador y la reconciliación responden `404` con Meta apagado.
3. Autorizar `hosted-synthetic` para un tenant, conexión y destinatario de prueba fijados en el servidor. Usar IDs sintéticos y flags de ingreso/procesamiento; mantener `META_M42_APPROVE_ONE_SEND=false`. Verificar alta, challenge, POST firmado, duplicados, aislamiento, cola privada/OIDC y la reconciliación por `GET` o `POST /api/internal/meta/reconcile` con `Authorization: Bearer <CRON_SECRET>`. Verificar una entrega real por Queue y una negativa por URL pública. Probar la pérdida de señal y una lease vencida. No hay horarios activados en Git; antes de operación continua, autorizar una reconciliación independiente con frecuencia acorde al uso.

El webhook confirma PostgreSQL antes de devolver `200`; si SQL no confirma, devuelve `503`. `after()` envía una señal firmada, con vencimiento y sin datos de negocio; SQL conserva eventos, `SKIP LOCKED`, leases, reintentos y la correlación. El conciliador recupera trabajo aunque se pierda la señal. La cola nunca despacha una llamada oficial a Graph. Un envío ambiguo se conserva como `UNCONFIRMED`: verificar `STATUS` firmado antes de cualquier nueva operación.

## 3. Variables y primera prueba oficial

**Solo registro:** en Vercel Production, configurar `META_REGISTRATION_ENABLED=true` (deshabilitado por defecto) y completar la asignación con `META_M42_TEST_TENANT_ID`, `META_M42_TEST_CONNECTION_ID` (ID interno reservado para la conexión), `META_M42_TEST_WABA_ID` y `META_M42_TEST_PHONE_NUMBER_ID`. Para IDs oficiales, dejar `META_M42_MODE` vacío o usar `official-test`. El `OWNER` del negocio asignado introduce el nombre y los dos IDs de Meta en Configuración → WhatsApp → Registrar Meta. El alta usa `DATABASE_URL` y el cifrado existentes del Ecommerce. Guarda la conexión como **Registrada · Pendiente de verificación**; una asignación guardada no verifica el número ni lo marca **Conectada**. Para registrar, mantener `META_M42_ENABLE_INGRESS`, `META_M42_ENABLE_PROCESSING` y `META_M42_APPROVE_ONE_SEND` en `false`. El alta no requiere token de Graph ni la DSN de operación Meta.

| Uso | Variables (sin valores privados) |
|---|---|
| Local sin credenciales reales | `DATABASE_URL` de la fixture loopback, `META_M4_MODE`, `META_M4_APP_SECRET`, `META_M4_VERIFY_TOKEN`, `WHATSAPP_ENCRYPTION_KEY`, variables de Better Auth. `META_M42_TEST_WAKE_URL` solo para el stub de cola local. |
| Activación y entorno Vercel | `META_M42_MODE`, `META_M42_ENABLE_INGRESS`, `META_M42_ENABLE_PROCESSING`, `META_M42_PROJECT_HOST`, `VERCEL`, `VERCEL_ENV`, `VERCEL_PROJECT_PRODUCTION_URL` (las tres últimas son del sistema Vercel). |
| PostgreSQL, Queue y reconciliación | `DATABASE_URL` existente, `META_DATABASE_URL` (preferir DSN dedicada transaccional al mismo Supabase), `META_DATABASE_CA_CERT`, `META_M42_DB_HOST`, `META_M42_DB_USER`, `META_M42_DB_MARKER`, `META_QUEUE_SIGNING_SECRET`, `CRON_SECRET`. `DIRECT_URL` solo en estación de migración. |
| Webhook y asignación | `META_APP_ID` (oficial), `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `META_M42_TEST_TENANT_ID`, `META_M42_TEST_CONNECTION_ID`, `META_M42_TEST_WABA_ID`, `META_M42_TEST_PHONE_NUMBER_ID`, `META_M42_TEST_RECIPIENT`, `META_M42_TEST_BSUID` (opcional), `WHATSAPP_WEBHOOK_BASE_URL` para mostrar el callback. |
| Operación oficial | `META_GRAPH_VERSION`, `META_GRAPH_TOKEN`, `META_M42_CREDENTIAL_REF`, `META_M42_TEST_OWNER_ID`, `META_M42_TEST_OPERATION_ID`, `META_M42_OPERATOR_SECRET`, `META_M42_APPROVE_ONE_SEND`. Plantilla estática opcional: `META_M42_TEMPLATE_NAME`, `META_M42_TEMPLATE_LANGUAGE`. |

Tras aprobar la prueba sintética, autorizar por separado el uso de activos Meta de prueba: WABA, número, destinatario registrado, token con permisos de mensajería y suscripción `messages` al callback HTTPS `/api/webhooks/meta/whatsapp`. Con `official-test`, verificar challenge y recibir primero un mensaje del destinatario para abrir la ventana de 24 h. Guardar un borrador con los tres botones `BUY_NOW`, `MORE_INFO`, `HUMAN_AGENT` y sus salidas de Decisión. Fijar el OWNER, un UUID y el destinatario de prueba. Solo cuando se autorice el envío, activar `META_M42_APPROVE_ONE_SEND` para ese UUID.

Con la sesión OWNER fijada, `Origin: https://<META_M42_PROJECT_HOST>` y `Authorization: Bearer <META_M42_OPERATOR_SECRET>`, usar `POST /api/internal/meta/operator` con `{"action":"prepare","conversationId":"…","flowVersionId":"…","messageNode":"…"}` y luego `{"action":"dispatch"}`. Verificar el WAMID y estados firmados antes de tocar una opción. Comprobar el ID real de la respuesta y una transición registrada (sin pedidos ni cobros), incluso ante un replay. Para probar las otras dos elecciones de punta a punta, repetir con **un nuevo UUID y autorización por envío**; el primero consume su transición. Ante timeout no despachar un UUID nuevo sin conciliar el anterior.

Al cerrar, apagar envío, ingreso y procesamiento en la versión efectiva y detener cualquier reconciliación que se hubiese autorizado. En Vercel las variables se aplican por despliegue: comprobar que la URL de callback no mantiene activo un despliegue previo. Conservar los mensajes y la cola; un rollback de código no requiere borrar la migración aditiva.
