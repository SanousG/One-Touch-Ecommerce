# Fase 19: aislamiento de Preview y pedido manual Meta

## Qué bloquea esta versión

El proxy responde `404` sin caché en Preview y entornos Vercel incompletos o no productivos; solo quedan fuera del matcher los archivos estáticos de Next (`/_next/static/`), no el optimizador de imágenes. La verificación de sesión, los clientes Prisma (incluido el pool Meta), Graph, WasenderAPI, Drive, el almacenamiento local y OpenAI tienen también protecciones del lado servidor. Queue, el reconciliador, las pruebas sintéticas y el registro Meta no obtienen un perfil operativo en Preview. `DIRECT_URL` no se usa en la aplicación; Prisma CLI selecciona un DSN ficticio para Vercel o el build aislado.

El detector se basa en las variables de sistema de Vercel (`VERCEL`, `VERCEL_ENV` y, si está presente, `VERCEL_TARGET_ENV`); también detecta metadatos de URL sin el entorno correspondiente. Verificar que estén expuestas al runtime y que el despliegue comercial tenga `VERCEL=1` y `VERCEL_ENV=production`. No asignar DSN, tokens ni credenciales comerciales al ámbito Preview. Cuando no hay ninguna señal de Vercel se conserva el funcionamiento local, lo que permite desarrollo y fixtures pero no sustituye la configuración segura del entorno. `ECOMMERCE_OFFLINE_BUILD=1` solo puede restringir el acceso.

M4.3 (`a5476a5`) bloqueaba dashboard, pedidos y Wasender, pero dejaba pasar los handlers Meta de su Preview sintético. La versión actual bloquea también esos handlers. No adopta el Preview compartido de `93fdc04`/`3eff29d`. Un Preview funcional requeriría autorización separada, datos desechables y un destino de datos aislado del comercial, credenciales sintéticas, sin Graph real ni WhatsApp comercial, y verificación del artefacto y de la privacidad de Queue. No se provisionó ese entorno.

## Permisos efectivos: qué está comprobado y qué falta

| Superficie | Protección en el repositorio | Verificación pendiente en el entorno alojado |
|---|---|---|
| Autenticación y rutas privadas | Better Auth lee la sesión en servidor; el negocio activo y la membresía se resuelven en la base. El acceso al catálogo comercial, las conversaciones y el inventario filtra `tenantId`. El pedido vuelve a comprobar conexión, contacto y variante relacionados con ese tenant. | Rol efectivo de Better Auth/Prisma, fuentes de sesión, permisos CRUD de autenticación, acceso a tablas por Data API y ausencia de membresías inesperadas. Un solo cliente Prisma no equivale a un rol por tenant. |
| Ruta pública | El slug público resuelve el negocio; catálogo y carrito restringen por ese ID y visibilidad. | Probar lectura pública y navegación con los roles reales; no reutilizar una política de usuario autenticado para tienda pública. |
| Webhooks, Queue y reconciliador | Wasender resuelve credenciales por conexión y valida la firma. Meta valida el perfil, la firma y el binding WABA/número; la proyección usa tenant, conexión y versión de asignación. El wake está firmado y el SQL conserva el trabajo. | Comprobar que la función Queue es privada, OIDC, grants efectivos del worker, identidad de cada DSN, reintentos, permisos y políticas de cada tabla escrita. |
| Roles PostgreSQL y pool | El perfil Meta alojado comprueba referencia, rol, marcador, TLS `verify-full`, esquema `public` y puerto transaccional `6543`. La transacción rechaza privilegios directos peligrosos y fija parámetros con `SET LOCAL`; el pedido usa bloqueos transaccionales. El Prisma general usa el DSN de aplicación. | Propietarios incluso por roles heredados, `BYPASSRLS`, `FORCE ROW LEVEL SECURITY`, `PUBLIC`, grants por columna, funciones `SECURITY DEFINER`, exposición de `anon`/`authenticated` y comportamiento con Supavisor. Un chequeo de identidad del perfil Meta no demuestra aislamiento RLS. |
| Credenciales por número | La credencial Meta se cifra y valida ligada a tenant, conexión y referencia; la aprobación verifica el WABA y el activo. El número registrado sin verificar no permite pedidos Meta. No requiere secretos por tenant en variables individuales. | Auditar privilegios del rol runtime sobre el material cifrado y rotación de claves/grants. Una revocación externa aún no reflejada en la base solo puede comprobarse mediante operación autorizada con Meta. |

El diseño M4.5/M4.6 aplicaba políticas a siete tablas: `whatsapp_connections`, `whatsapp_contacts`, `conversations`, `conversation_messages`, `conversation_events`, `webhook_events` y `outbound_messages`. Activar RLS en tablas hoy abiertas también puede filtrar filas para el login de Production. Un propietario normalmente omite RLS si no hay `FORCE`, y `BYPASSRLS` prevalece aun con `FORCE`. La evidencia de fixtures de M4.6 no prueba la situación en Supabase. No se propone activar RLS, cambiar ownership ni emitir grants con la información actual; tampoco se necesita una migración nueva para esta fase.

### Auditoría SQL separada (solo lectura; no ejecutada)

Usar una identidad autorizada, confirmar el proyecto por un canal independiente y sustituir los roles de ejemplo por los roles efectivos. El SQL de inventario de M4.6 sigue disponible en `git show 3eff29d:docs/sql/meta-m46-audit.sql`; sus scripts de preparación y reversión quedan como referencia histórica, no para aplicar sobre el candidato. Como primer paso, después de autorización:

```sql
BEGIN READ ONLY;
SELECT current_database(), session_user, current_user, current_schemas(true);
SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
FROM pg_roles
WHERE rolname IN (session_user, current_user, 'APP_RUNTIME_ROLE', 'META_RUNTIME_ROLE', 'anon', 'authenticated');
SELECT pg_get_userbyid(m.member) AS member, pg_get_userbyid(m.roleid) AS granted_role,
       m.inherit_option, m.set_option
FROM pg_auth_members m
WHERE pg_get_userbyid(m.member) IN ('APP_RUNTIME_ROLE', 'META_RUNTIME_ROLE', 'anon', 'authenticated');
SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname;
SELECT schemaname, tablename, policyname, permissive, roles, cmd
FROM pg_policies WHERE schemaname = 'public' ORDER BY tablename, policyname;
ROLLBACK;
```

Completar la matriz por rol con privilegios efectivos (incluidos `PUBLIC`, grants por columna y alcanzables por herencia o `SET ROLE`), ACL de rutinas como `next_order_number`, exposición Data API y privilegios de Auth. Hacer comprobaciones de identidad por cada DSN. La consulta no cambia estado y `ROLLBACK` cierra el diagnóstico; no requiere revertir permisos. Si se detecta un cambio necesario, diseñarlo y ensayarlo en una fixture PostgreSQL aislada con los roles y el pooler equivalentes. Una propuesta de escritura debe tener su propio diff y reversión exacta; no se debe restaurar un snapshot completo ni conceder `BYPASSRLS` para superar las pruebas. El pool transaccional exige contexto por transacción (`SET LOCAL`) o filtros de consulta, nunca un `SET` de sesión para el tenant. La conexión de sesión o directa para una futura operación de esquema debe verificarse y autorizarse aparte.

## Pedido manual desde Meta

La bandeja ofrece la acción a `OWNER` y `OPERATOR` elegibles, incluso con `context` vacío. Carga el catálogo al abrir; los productos sugeridos se cruzan con los disponibles. Precio y stock se muestran como referencia; el pedido usa el precio vigente y el stock bloqueado del servidor. Se conserva el vínculo con la conversación y, por ella, con el contacto; el teléfono proviene de ese contacto. Se bloquean identidades sin teléfono válido y conexiones pendientes, desconectadas, sintéticas o con autorización vencida. La clave de idempotencia se mantiene al reintentar el formulario y se acota al tenant y a la conversación; la reserva, los movimientos y los eventos los crea la transacción comercial existente. Un replay devuelve el pedido ya registrado sin volver a reservar. No se convierte `BUY_NOW` en checkout ni se habilitan envíos.

## Build aislado y límites de publicación

Desde la carpeta original en Windows, con Node 26 y dependencias instaladas, ejecutar `.\scripts\check-isolated-build.ps1 -NodeExe <ruta-absoluta-a-node.exe>`. El script no mueve los archivos de entorno: mantiene bloqueos exclusivos durante el build, verifica sus huellas, lanza Next con entorno mínimo y permisos Node sin red, y comprueba las trazas y el standalone. Los subprocesos se limitan al mismo ejecutable Node, en el directorio del proyecto y con la misma restricción de red. Usa Webpack con el loader Tailwind instalado porque el build normal con Turbopack requiere sockets para el IPC de CSS; no equivale a validar el artefacto final de Vercel. Los workers de build y el SWC instalado localmente son necesarios; el permiso Node limita las API Node, no es un sandbox para binarios nativos arbitrarios. No usar un SWC descargable ni dependencias sin verificar para esta comprobación. No iniciar el servidor del artefacto contra un DSN comercial.

Antes de publicar: verificar la migración 18 en una fixture, cotejar historial y permisos alojados bajo autorización, probar los recorridos comerciales con PostgreSQL y revisar el artefacto desplegable y el alcance real de variables Vercel. Para WhatsApp oficial quedan la autorización de One Touch Connect/WABA, webhook real firmado, Queue privada, recepción/envío consentidos y conciliación, además de Embedded Signup, rotación operativa y la paridad comercial necesaria para un cambio de canal principal. WasenderAPI sigue disponible.
