import "server-only";
import { checkServerIdentity, type PeerCertificate } from "node:tls";

export function databasePoolConfig(connectionString: string, ca?: string) {
  const limits = { max: 1, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 10_000 };
  if (!ca) return { connectionString, ...limits };
  const url = new URL(connectionString);
  if (url.searchParams.get("sslmode") !== "verify-full" ||
      [...url.searchParams.keys()].some(key => key.startsWith("ssl") && key !== "sslmode") ||
      url.searchParams.getAll("sslmode").length !== 1 || !ca.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error("DATABASE_CA_CERT requires a verified TLS connection");
  }
  // pg's connection-string parser otherwise replaces the explicit TLS options.
  url.searchParams.delete("sslmode");
  return {
    connectionString: url.toString(),
    ...limits,
    ssl: {
      ca, rejectUnauthorized: true,
      checkServerIdentity: (_hostname: string, certificate: PeerCertificate) => checkServerIdentity(url.hostname, certificate),
    },
  };
}
