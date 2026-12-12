export function restrictedDeployment(env: Record<string, string | undefined> = process.env) {
  if (env.ECOMMERCE_OFFLINE_BUILD === "1") return true;
  const { VERCEL, VERCEL_ENV, VERCEL_TARGET_ENV } = env;
  if ([VERCEL, VERCEL_ENV, VERCEL_TARGET_ENV, env.VERCEL_URL, env.VERCEL_PROJECT_PRODUCTION_URL]
    .every(value => value === undefined)) return false;
  return VERCEL !== "1" || VERCEL_ENV !== "production" ||
    (VERCEL_TARGET_ENV !== undefined && VERCEL_TARGET_ENV !== "production");
}

export function assertCommercialRuntime() {
  if (restrictedDeployment()) throw new Error("Operación comercial no disponible en este entorno");
}
