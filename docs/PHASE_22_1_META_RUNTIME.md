# Fase 22.1 — Rol PostgreSQL de WhatsApp Meta administrado

`ecommerce_runtime_meta` es un login interno y compartido. RLS lo limita al dominio Meta administrado: excluye WasenderAPI, Meta legacy, conexiones sintéticas, solicitudes sin asignación y relaciones inconsistentes. Un login Meta comprometido puede operar sobre todos los tenants Meta administrados usando identificadores consistentes. El webhook necesita resolver Phone Number ID y el worker reclama trabajo globalmente. La firma HMAC y los permisos de usuario se verifican en la aplicación; SQL directo con el login no vuelve a verificar esa autoridad. Para la primera prueba oficial, comprobar que solo esté autorizada la conexión del negocio y número de prueba previstos.

El Prisma general conserva Better Auth, bandeja, WasenderAPI, catálogo, pedidos, numeración e inventario, así como alta, reapertura, aprobación, rotación, desconexión y selección de principal. Para enviar desde la bandeja, el actor viene de la sesión; el Prisma general revalida membresía y lee conversación, contacto, conexión y versión del mismo tenant en `REPEATABLE READ`. Solo proyecta `id`, `revision`, `nodes` y `edges` de la versión y construye una vez el snapshot de borrador y salidas. El navegador selecciona IDs; no proporciona ese snapshot. La plantilla se valida contra el borrador de ese snapshot y el envío persiste la misma revisión aunque la versión editable cambie en paralelo. La reserva revalida conexión, asignación, referencia y destinatario bajo bloqueo; el dispatch comprueba nuevamente esos vínculos. Los reintentos de una operación reservada usan el plan persistido y no repiten un intento ya reclamado. `BUY_NOW` sigue siendo `CHECKOUT_SIMULATED`.

## Matriz de ACL y RLS

[`meta-runtime-provision.sql`](sql/meta-runtime-provision.sql) es la lista exacta de columnas y predicados. `R` indica proyección de fila completa, incluidos los `RETURNING` que emite Prisma; el runtime no recibe `DELETE`, `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN` ni permisos comerciales. Las columnas de default enviadas por Prisma se incluyen expresamente.

| Tabla | Lectura | Columnas `INSERT` | Columnas `UPDATE` y uso | RLS |
|---|---|---|---|---|
| `whatsapp_connections` | `id tenantId provider status verifiedPhone metaSynthetic metaManaged metaAssignment metaWabaId metaPhoneNumberId metaCredentialRef metaCredentialExpiresAt`; sin ciphertext ni hashes | — | `updatedAt`, solo para el `FOR SHARE` de `lockConnection`; `WITH CHECK (false)` | Meta administrada y no sintética con asignación positiva; conserva historial |
| `webhook_events` | R: replay, claim, wake, proyección, ventana | `id tenantId connectionId provider event dedupeKey payload status error createdAt metaAssignment metaAttempts metaAvailableAt` | `metaLeaseUntil metaAttempts metaAvailableAt status error processedAt` para claim, defer y proyección | Conexión y tenant concordantes; el alta normal comprueba asignación/WABA/número actuales, o permite cuarentena de forma fija y sin propietario; la cuarentena es invisible y no reclamable |
| `whatsapp_contacts` | R: upsert de `projectMessage`, relación de conversación | `id tenantId connectionId externalId phone addressingMode createdAt updatedAt` | —; `upsert` con `update: {}` | Conexión administrada del propio tenant |
| `conversations` | R: proyección, preparación y dispatch | `id tenantId connectionId contactId status mode lastMessageAt unreadCount context createdAt updatedAt` | `status mode lastMessage lastMessageAt unreadCount updatedAt` para resumen, handoff y `FOR UPDATE` | Contacto del mismo tenant y conexión; estado y contexto iniciales fijos |
| `conversation_messages` | R: deduplicación, `RETURNING`, estados | `id tenantId connectionId conversationId externalId direction kind content media status eventAt createdAt` | `status providerStatus externalId` para estados y WAMID | Conversación del mismo tenant/conexión; solo actualiza salidas marcadas Meta |
| `conversation_events` | R: `RETURNING` de proyección interactiva | `id tenantId conversationId type description createdAt` | — | Conversación del mismo tenant, actor nulo y tipo `MESSAGE_IN`/`MODE_CHANGED` |
| `outbound_messages` | R: preparación, envío, recuperación, estados y correlación | `id tenantId connectionId conversationId conversationMessageId to text kind status attempts nextAttemptAt createdAt metaSnapshot updatedAt` | `status attempts nextAttemptAt lastError providerMessageId metaConsumedAt updatedAt` para dispatch, recuperación y consumo | Snapshot Meta y mensaje saliente concordantes; el alta exige asignación actual y estado inicial |

Las FK e índices no requieren grants al rol sobre `tenants` ni sobre otras tablas. `pg_advisory_xact_lock(bigint)` y `hashtextextended` son funciones del sistema ya usadas por la aplicación. Los triggers de inmutabilidad de las migraciones 17/18 siguen instalados; las funciones de trigger no necesitan `EXECUTE` directo para el login. No se concede acceso a secuencias, a `order_number_sequences` ni a los datos que utiliza `next_order_number(text)` (`SECURITY INVOKER`). El código usa lecturas históricas para terminar leases viejos y recuperar `SENDING` vencidos tras desconexión. Un callback de la asignación anterior no se proyecta después de cambiar la asignación; no se promete reconciliación retroactiva de ese callback.

## Procedimiento para una ventana posterior autorizada

1. **Inventario y línea base.** Confirmar proyecto, endpoint, base `postgres`, roles efectivos y las 18 migraciones. Ejecutar [`meta-runtime-verify.sql`](sql/meta-runtime-verify.sql) usando `psql -X -v ON_ERROR_STOP=1` desde una sesión administrativa autenticada y con TLS; guardar el resultado previo sin credenciales. Confirmar propietarios `postgres`, RLS activa y no forzada, cero políticas en las siete tablas y que el login no existe. Revisar ACL de base, esquema, tabla, columna y default, `PUBLIC`, roles que puedan alcanzar el login, Data API y rutinas que puedan ampliar acceso. Revisar también `CONNECT` a otras bases y privilegios concedidos a `PUBLIC` como `TEMP`: el script no altera permisos globales. Si hay una rutina `SECURITY DEFINER` accesible o privilegios ajenos sin resolver, detenerse antes de crear la credencial. La fixture PostgreSQL no reproduce las extensiones, funciones privilegiadas ni los grants internos de Supabase.
2. **Crear con contraseña nula.** Ejecutar `psql -X -v ON_ERROR_STOP=1 -f docs/sql/meta-runtime-provision.sql` por la sesión administrativa aprobada. El script rechaza rol previo, ownership/RLS inesperados y grants efectivos que ampliarían el acceso. Repetir inventario, comprobar las políticas, confirmar que el Prisma general sigue intacto y revisar el acceso efectivo al nivel de columnas. No usar el proyecto de Vercel ni el DSN general para ejecutar DDL.
3. **Establecer contraseña.** Generarla en el gestor autorizado, exclusiva de ese login. En `psql` interactivo usar `\password ecommerce_runtime_meta` con SCRAM (`SHOW password_encryption;`). No pasar la contraseña por argv, SQL plano, historial, logs, archivos `.env` o Git. Guardar el resultado solo en el gestor y en el destino autorizado para el DSN. URL-encodear la contraseña solo al construir la URI.
4. **Marcador independiente.** El inventario devuelve `shobj_description(oid,'pg_database')` para `postgres`. Guardar el comentario exacto, incluyendo la distinción entre `NULL` y `''`. Un marcador previo puede estar en uso: detenerse si no existe aprobación para reemplazarlo. Con la ventana coordinada sin otro escritor del comentario, comparar el valor esperado y aplicar el bloque siguiente. `new_comment` será `ecommerce-meta-managed:<uuid-en-minúsculas>`. Para revertir, usar el mismo bloque con el marcador emitido como `expected_comment` y el valor previo exacto como `new_comment`/`new_is_null`; si la comparación falla, no sobrescribirlo.

```sql
-- Entradas psql: expected_comment, expected_is_null, new_comment, new_is_null.
-- Para representar NULL, usar true en el booleano y '' en la variable de texto.
\set ON_ERROR_STOP on
BEGIN;
SELECT 1 / ((
  current_database() = 'postgres'
  AND shobj_description((SELECT oid FROM pg_database WHERE datname = 'postgres'),
                         'pg_database') IS NOT DISTINCT FROM
      (CASE WHEN :'expected_is_null'::boolean THEN NULL ELSE :'expected_comment' END)
)::int);
SELECT format('COMMENT ON DATABASE postgres IS %L;',
  CASE WHEN :'new_is_null'::boolean THEN NULL ELSE :'new_comment' END)
\gexec
COMMIT;
```

5. **Autenticar por Supavisor transaccional.** Usar el hostname exacto que entrega Supabase, puerto `6543`, base `postgres`, usuario `ecommerce_runtime_meta.<project-ref>` y la CA esperada. Probar `sslmode=verify-full` con la cadena de confianza y hostname correcto; probar también rechazo de CA no confiable o hostname incorrecto. Ejecutar el inventario con el login real, sin `SET ROLE`. Esperar `current_user = ecommerce_runtime_meta`, RLS activa en las siete tablas, alcance exacto, ningún rol alcanzable, sin `CREATE public` y sin acceso a tablas ajenas. Para el adapter, usar `new PrismaClient({adapter: new PrismaPg(databasePoolConfig(dsn, pem), {schema: "public"})})` desde un entorno autorizado servidor. En una transacción, aplicar los tres `SET LOCAL` de `metaTransaction` y llamar a `verifyMetaDatabase` con perfil `managed`, base, rol efectivo y `ecommerce-meta-managed:<uuid>` esperados. Hacer varias transacciones sobre el pool y comprobar errores ante rol/marcador incorrectos. No invocar Graph, webhook de trabajo ni worker para esta comprobación.
6. **Vercel Production.** Tras todas las comprobaciones y la autorización correspondiente, cargar:

   | Variable | Formato |
   |---|---|
   | `META_DB_HOST` | `<host-exacto-del-pooler>.pooler.supabase.com` sin protocolo, puerto ni ruta |
   | `META_DB_USER` | `ecommerce_runtime_meta.<project-ref>` |
   | `META_DATABASE_URL` | `postgresql://ecommerce_runtime_meta.<project-ref>:<password-percent-encoded>@<host-exacto-del-pooler>.pooler.supabase.com:6543/postgres?sslmode=verify-full` |
   | `META_DB_MARKER` | UUID en minúsculas, sin prefijo |
   | `META_DATABASE_CA_CERT` | Contenido PEM con saltos de línea reales y delimitadores `BEGIN CERTIFICATE` / `END CERTIFICATE` |

   `profile.ts` requiere que el `DATABASE_URL` general coincida en hostname, ruta `/postgres`, referencia y esquema `public` (explícito o implícito). Si el runtime general usa un host distinto, incluso del mismo proyecto, detenerse: no cambiar `DATABASE_URL` para superar el validador. Omitir parámetros DSN opcionales salvo necesidad; solo acepta `schema=public` y `pgbouncer` además de un único `sslmode=verify-full`. Mantener apagados los flags de ingreso, procesamiento, envío y piloto. Las comprobaciones de Queue privada/OIDC y el ensayo con el número de prueba pertenecen a otra autorización.
7. **Revertir si se cancela la operación.** Desconectar el uso desde Vercel, confirmar `ALTER ROLE ecommerce_runtime_meta NOLOGIN` en una transacción separada y drenar solo el pool del rol Meta. Ejecutar [`meta-runtime-revert.sql`](sql/meta-runtime-revert.sql), con `ON_ERROR_STOP`, solo si el inventario coincide con lo instalado. Si aparecen dependencias nuevas, parar; no usar `DROP OWNED` ni cascadas. Restaurar el comentario con la comparación anterior si se cambió. Confirmar ACL, RLS y funcionamiento del Prisma general contra la línea base.
