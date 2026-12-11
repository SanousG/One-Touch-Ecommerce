import "server-only";
import { Prisma } from "@prisma/client";
import { getPrisma } from "../db/prisma";
import { assertTenantOwner, getActiveTenantForUser, ValidationError } from "./service";
import { ForbiddenError } from "../auth/guards";

export type CheckoutSettingsDTO = {
  codPolicy: "IMMEDIATE" | "OPTIONAL" | "REQUIRED";
  codAdvanceType: "FIXED" | "PERCENTAGE";
  codAdvanceValue: string;
  provisionalReservationMinutes: number;
  agencies: string[];
  paymentMethods: string[];
};

const DEFAULT_PAYMENT_METHODS = ["Yape", "Plin", "Transferencia bancaria"];

function uniqueNames(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new ValidationError(`${label} no es válido`);
  const names = value.map((item) => typeof item === "string" ? item.trim() : "");
  if (names.some((item) => item.length < 2 || item.length > 80)) {
    throw new ValidationError(`Cada elemento de ${label} debe tener entre 2 y 80 caracteres`);
  }
  return [...new Set(names.map((item) => item.toLocaleLowerCase()))]
    .map((lower) => names.find((item) => item.toLocaleLowerCase() === lower)!)
    .slice(0, 30);
}

export async function getTenantCheckoutSettings(tenantId: string): Promise<CheckoutSettingsDTO> {
  const [settings, agencies, methods] = await Promise.all([
    getPrisma().tenantCheckoutSettings.findUnique({ where: { tenantId } }),
    getPrisma().shippingAgency.findMany({
      where: { tenantId, isActive: true },
      orderBy: { name: "asc" },
      select: { name: true },
    }),
    getPrisma().tenantPaymentMethod.findMany({
      where: { tenantId, isActive: true, kind: "DIGITAL" },
      orderBy: { name: "asc" },
      select: { name: true },
    }),
  ]);
  return {
    codPolicy: settings?.codPolicy === "IMMEDIATE" || settings?.codPolicy === "OPTIONAL"
      ? settings.codPolicy
      : "REQUIRED",
    codAdvanceType: settings?.codAdvanceType === "PERCENTAGE" ? "PERCENTAGE" : "FIXED",
    codAdvanceValue: (settings?.codAdvanceValue ?? new Prisma.Decimal(20)).toFixed(2),
    provisionalReservationMinutes: settings?.provisionalReservationMinutes ?? 30,
    agencies: agencies.map((item) => item.name),
    paymentMethods: methods.length ? methods.map((item) => item.name) : DEFAULT_PAYMENT_METHODS,
  };
}

export async function getActiveTenantCheckoutSettings(userId: string) {
  const active = await getActiveTenantForUser(userId);
  if (!active) throw new ForbiddenError("Seleccione un negocio");
  return getTenantCheckoutSettings(active.id);
}

export async function updateActiveTenantCheckoutSettings(
  userId: string,
  input: Record<string, unknown>,
): Promise<CheckoutSettingsDTO> {
  const active = await getActiveTenantForUser(userId);
  if (!active) throw new ForbiddenError("Seleccione un negocio");
  await assertTenantOwner(userId, active.id);
  const type = input.codAdvanceType === "PERCENTAGE" ? "PERCENTAGE" : "FIXED";
  const policy = input.codPolicy === "IMMEDIATE" || input.codPolicy === "OPTIONAL"
    ? input.codPolicy
    : "REQUIRED";
  const value = Number(input.codAdvanceValue);
  if (!Number.isFinite(value) || value <= 0 || (type === "PERCENTAGE" && value > 100) || value > 100000) {
    throw new ValidationError(type === "PERCENTAGE"
      ? "El porcentaje debe ser mayor que 0 y máximo 100"
      : "El adelanto fijo debe ser mayor que 0");
  }
  const agencies = uniqueNames(input.agencies, "agencias");
  const provisionalReservationMinutes = Number(input.provisionalReservationMinutes);
  if (!Number.isInteger(provisionalReservationMinutes) || provisionalReservationMinutes < 5 || provisionalReservationMinutes > 1440) {
    throw new ValidationError("La reserva provisional debe durar entre 5 y 1440 minutos");
  }
  const paymentMethods = uniqueNames(input.paymentMethods, "métodos de pago");
  if (!paymentMethods.length) throw new ValidationError("Agregue al menos un método de pago digital");

  await getPrisma().$transaction(async (tx) => {
    await tx.tenantCheckoutSettings.upsert({
      where: { tenantId: active.id },
      create: {
        tenantId: active.id,
        codPolicy: policy,
        codAdvanceType: type,
        codAdvanceValue: value,
        provisionalReservationMinutes,
      },
      update: {
        codPolicy: policy,
        codAdvanceType: type,
        codAdvanceValue: value,
        provisionalReservationMinutes,
      },
    });
    await tx.shippingAgency.deleteMany({ where: { tenantId: active.id } });
    if (agencies.length) {
      await tx.shippingAgency.createMany({
        data: agencies.map((name) => ({ tenantId: active.id, name })),
      });
    }
    await tx.tenantPaymentMethod.deleteMany({ where: { tenantId: active.id } });
    await tx.tenantPaymentMethod.createMany({
      data: paymentMethods.map((name) => ({ tenantId: active.id, name, kind: "DIGITAL" })),
    });
  }, { maxWait: 15_000, timeout: 20_000 });
  return getTenantCheckoutSettings(active.id);
}
