import "server-only";
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { databasePoolConfig } from "../../db/pool";
import { getPrisma } from "../../db/prisma";
import { assertCommercialRuntime } from "../../deployment";
import { metaProfile, type MetaProfile } from "./profile";

const globalForMeta = globalThis as typeof globalThis & { metaPrisma?: PrismaClient };

export async function verifyMetaDatabase(tx: Prisma.TransactionClient, profile: MetaProfile) {
  const expected = profile.database;
  if (!expected) return;
  const [identity] = await tx.$queryRaw<{ name: string; role: string; marker: string | null; path: string[]; privileged: boolean }[]>`
    SELECT pg_catalog.current_database()::text AS name, current_user::text AS role,
      pg_catalog.shobj_description(d.oid, 'pg_database') AS marker, pg_catalog.current_schemas(true)::text[] AS path,
      (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR pg_catalog.has_schema_privilege('public', 'CREATE'))
        AS privileged
    FROM pg_catalog.pg_database d JOIN pg_catalog.pg_roles r ON r.rolname = current_user
    WHERE d.datname = pg_catalog.current_database()
  `;
  if (identity?.name !== expected.name || identity.role !== expected.role || identity.marker !== expected.marker) {
    throw new Error("Meta database identity mismatch");
  }
  if (identity.privileged || identity.path.join(",") !== "pg_catalog,public") {
    throw new Error("Meta database schema or role mismatch");
  }
}

export function metaTransaction<T>(action: (tx: Prisma.TransactionClient) => Promise<T>) {
  assertCommercialRuntime();
  const profile = metaProfile();
  if (!profile) throw new Error("Meta database profile unavailable");
  const hostedUrl = profile.database ? (process.env.META_DATABASE_URL || process.env.DATABASE_URL) : undefined;
  const prisma = hostedUrl
    ? globalForMeta.metaPrisma ??= new PrismaClient({
      adapter: new PrismaPg(databasePoolConfig(hostedUrl, process.env.META_DATABASE_CA_CERT || process.env.DATABASE_CA_CERT), { schema: "public" }),
    })
    : getPrisma();
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL search_path TO pg_catalog, public`;
    await tx.$executeRaw`SET LOCAL statement_timeout = '3000ms'`;
    await tx.$executeRaw`SET LOCAL synchronous_commit = on`;
    return action(tx);
  }, { maxWait: 1200, timeout: 3800 });
}

// Queries using this predicate join whatsapp_connections as c.
export function metaScope(profile: MetaProfile) {
  const binding = profile.binding;
  return Prisma.sql`c.provider = 'META' AND c."metaSynthetic" = ${profile.synthetic}
    AND c."metaManaged" = ${profile.kind === "managed"}
    ${binding ? Prisma.sql`AND c.id = ${binding.connectionId} AND c."tenantId" = ${binding.tenantId}` : Prisma.empty}`;
}
