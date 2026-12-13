-- Read-only inventory. Run before/after as the administrator, then as the real
-- runtime login through the transactional endpoint. No application rows.
\set ON_ERROR_STOP on
BEGIN READ ONLY;
SET LOCAL search_path TO pg_catalog, public;
SET LOCAL statement_timeout TO '5s';

SELECT current_database(), session_user, current_user, current_schemas(true),
       current_setting('server_version') AS server_version,
       shobj_description(d.oid, 'pg_database') AS database_comment
FROM pg_database d WHERE datname = current_database();

SELECT rolname, rolcanlogin, rolinherit, rolsuper, rolbypassrls,
       rolcreatedb, rolcreaterole, rolreplication
FROM pg_roles WHERE rolname IN ('postgres','ecommerce_runtime_meta',session_user,current_user);

SELECT pg_get_userbyid(member) AS member, pg_get_userbyid(roleid) AS granted_role,
       pg_get_userbyid(grantor) AS grantor, admin_option, inherit_option, set_option
FROM pg_auth_members
WHERE to_regrole('ecommerce_runtime_meta') IN (member,roleid);

SELECT r.rolname,
       pg_has_role(t.oid,r.oid,'MEMBER') AS member,
       pg_has_role(t.oid,r.oid,'USAGE') AS inherits,
       pg_has_role(t.oid,r.oid,'SET') AS can_set,
       pg_has_role(r.oid,t.oid,'SET') AS can_assume_meta
FROM pg_roles r CROSS JOIN pg_roles t
WHERE t.rolname = 'ecommerce_runtime_meta' AND t.oid <> r.oid
  AND (pg_has_role(t.oid,r.oid,'MEMBER') OR pg_has_role(t.oid,r.oid,'USAGE')
       OR pg_has_role(t.oid,r.oid,'SET') OR pg_has_role(r.oid,t.oid,'SET'));

SELECT d.datname, d.datacl, has_database_privilege(t.oid,d.oid,'CONNECT') AS connect,
       has_database_privilege(t.oid,d.oid,'CREATE') AS create,
       has_database_privilege(t.oid,d.oid,'TEMP') AS temp
FROM pg_database d LEFT JOIN pg_roles t ON t.rolname = 'ecommerce_runtime_meta'
WHERE d.datallowconn ORDER BY d.datname;

SELECT n.nspname, n.nspacl, has_schema_privilege(t.oid,n.oid,'USAGE') AS usage,
       has_schema_privilege(t.oid,n.oid,'CREATE') AS create
FROM pg_namespace n LEFT JOIN pg_roles t ON t.rolname = 'ecommerce_runtime_meta'
ORDER BY n.nspname;

SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity,
       c.relforcerowsecurity, row_security_active(c.oid) AS rls_for_current_user, c.relacl
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')
ORDER BY c.relname;

SELECT schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
FROM pg_policies ORDER BY schemaname, tablename, policyname;

SELECT n.nspname, c.relname, a.attname, p.priv AS effective_column_privilege, a.attacl
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
CROSS JOIN pg_roles t
CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('REFERENCES')) p(priv)
WHERE t.rolname = 'ecommerce_runtime_meta' AND c.relkind IN ('r','p','v','m','f')
  AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
  AND has_column_privilege(t.oid,c.oid,a.attnum,p.priv)
ORDER BY 1,2,3,4;

SELECT n.nspname, c.relname, p.priv AS unexpected_table_privilege
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
CROSS JOIN pg_roles t CROSS JOIN (VALUES ('DELETE'),('TRUNCATE'),('TRIGGER'),('MAINTAIN')) p(priv)
WHERE t.rolname = 'ecommerce_runtime_meta' AND c.relkind IN ('r','p','v','m','f')
  AND has_table_privilege(t.oid,c.oid,p.priv);

SELECT n.nspname, c.relname, c.relacl AS accessible_sequence_acl
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN pg_roles t
WHERE t.rolname = 'ecommerce_runtime_meta' AND c.relkind = 'S'
  AND has_sequence_privilege(t.oid,c.oid,'SELECT,USAGE,UPDATE');

-- Before the role exists, inventory routines executable by PUBLIC. After
-- creation, also include access effective through ACL or membership.
SELECT n.nspname, p.oid::regprocedure AS routine, p.prosecdef,
       pg_get_userbyid(p.proowner) AS owner,
       EXISTS (SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
               WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute,
       has_schema_privilege(t.oid,n.oid,'USAGE') AS meta_schema_usage,
       has_function_privilege(t.oid,p.oid,'EXECUTE') AS meta_execute
FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
LEFT JOIN pg_roles t ON t.rolname = 'ecommerce_runtime_meta'
WHERE p.prosecdef OR n.nspname NOT IN ('pg_catalog','information_schema')
ORDER BY 1,2;

SELECT pg_get_userbyid(d.defaclrole) AS owner, n.nspname, d.defaclobjtype, d.defaclacl
FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
ORDER BY 1,2,3;

SELECT extname, extversion FROM pg_extension ORDER BY extname;
SELECT has_table_privilege('public._prisma_migrations','SELECT') AS can_read_ledger
\gset
\if :can_read_ledger
SELECT count(*) AS completed_migrations FROM public._prisma_migrations
WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
\gset
\echo Completed Prisma migrations: :completed_migrations
\endif
ROLLBACK;
