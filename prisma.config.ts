import { config } from "dotenv";
import { defineConfig } from "prisma/config";
import { restrictedDeployment } from "./src/lib/deployment";

// Prisma 7 no carga .env automáticamente en el archivo de configuración.
if (!restrictedDeployment()) config({ path: ".env" });

// En Docker los valores llegan como variables de entorno del contenedor.
// El valor alternativo solo permite compilar la imagen sin exponer secretos.
const placeholder = "postgresql://placeholder:placeholder@localhost:5432/placeholder?schema=public";
const databaseUrl = process.env.VERCEL === "1" || restrictedDeployment() ? placeholder
  : process.env.DIRECT_URL || process.env.DATABASE_URL || placeholder;

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  datasource: {
    url: databaseUrl,
  },
});
