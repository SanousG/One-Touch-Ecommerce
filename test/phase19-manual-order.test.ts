import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Prisma, type PrismaClient, type WhatsAppConnection } from "@prisma/client";
import { createOrder, listMetaOrderVariants } from "../src/lib/commerce/service";
import type { Actor, CreateOrderInput } from "../src/lib/commerce/types";
import { metaManualOrderBlock } from "../src/lib/whatsapp/order-conversation";

const a: Actor = { tenantId: "tenant-a", userId: "owner-a", role: "OWNER" };
const b: Actor = { tenantId: "tenant-b", userId: "owner-b", role: "OWNER" };
const operator: Actor = { ...a, userId: "operator-a", role: "OPERATOR" };
const official = {
  id: "meta-a", tenantId: a.tenantId, provider: "META", status: "CONNECTED",
  metaManaged: true, metaSynthetic: false, metaAssignment: 1, metaPhoneNumberId: "123",
  metaWabaId: "321", metaCredentialRef: "credential-ref", verifiedPhone: "15555550001",
  metaCredentialExpiresAt: null,
} as WhatsAppConnection;
const phone = "15555550002";

test("el pedido manual no requiere contexto de ventas, pero sí conexión oficial vigente y teléfono", () => {
  assert.equal(metaManualOrderBlock(official, phone), null);
  for (const connection of [
    { ...official, status: "PENDING" as const },
    { ...official, status: "DISCONNECTED" as const },
    { ...official, metaCredentialRef: null },
    { ...official, metaCredentialExpiresAt: new Date(0) },
    { ...official, metaSynthetic: true },
  ]) assert.match(metaManualOrderBlock(connection, phone) ?? "", /verificada y activa/);
  assert.match(metaManualOrderBlock(official, null) ?? "", /teléfono válido/);
  assert.match(metaManualOrderBlock(official, "bsuid-only") ?? "", /teléfono válido/);
});

test("pedido Meta reusa catálogo e inventario de su negocio; reintentar no añade reservas", async t => {
  const global = globalThis as unknown as { prisma?: PrismaClient };
  const prior = global.prisma;
  t.after(() => { global.prisma = prior; });
  const context = { conversationId: "chat-a", metaManual: true as const };
  const purchase = {
    customerName: "Cliente de prueba", customerPhone: "telefono-manipulado", deliveryMode: "PICKUP",
    paymentMethod: "CASH_ON_DELIVERY", items: [{ variantId: "variant-a", quantity: 2, unitPrice: 1 }],
  } satisfies Omit<CreateOrderInput, "items"> & { items: Array<CreateOrderInput["items"][number] & { unitPrice: number }> };
  const variant = {
    id: "variant-a", sku: "SKU-A", name: "Azul", product: { name: "Producto visible en el catálogo interno" },
    stockPhysical: 3, stockReserved: 0, price: new Prisma.Decimal(20), isActive: true,
  };
  let created = 0;
  let reserved = 0;
  let order: (Record<string, unknown> & { id: string; tenantId: string; idempotencyKey: string; conversationId: string }) | null = null;
  let orderLines: Array<{ unitPrice: Prisma.Decimal; lineTotal: Prisma.Decimal }> = [];
  const tx = {
    $queryRaw: async (parts: TemplateStringsArray, ...args: unknown[]) => {
      const sql = parts.join("?");
      if (sql.includes("FROM product_variants")) {
        assert.match(sql, /FOR UPDATE/);
        assert.deepEqual(args, [variant.id, a.tenantId]);
        return [{ ...variant, price: new Prisma.Decimal(25), stockReserved: reserved }];
      }
      if (sql.includes("next_order_number")) return [{ next_order_number: 1 }];
      if (sql.includes("FROM whatsapp_connections")) assert.match(sql, /FOR SHARE OF w/);
      else assert.match(sql, /pg_advisory_xact_lock/);
      return [];
    },
    conversation: {
      findFirst: async ({ where }: { where: { id: string; tenantId: string; contact: { tenantId: string }; connection: { tenantId: string } } }) => {
        assert.deepEqual(where.contact, { tenantId: where.tenantId });
        assert.deepEqual(where.connection, { tenantId: where.tenantId });
        return where.tenantId === a.tenantId && where.id === context.conversationId
          ? { id: where.id, connectionId: official.id, connection: official, contact: { phone, connectionId: official.id }, context: {} }
          : null;
      },
    },
    productVariant: {
      findMany: async ({ where }: { where: { tenantId: string; product: { tenantId: string }; id?: { in: string[] } } }) => {
        assert.equal(where.product.tenantId, where.tenantId);
        if (where.tenantId !== a.tenantId || (where.id && !where.id.in.includes(variant.id))) return [];
        return [variant];
      },
      update: async ({ data }: { data: { stockReserved: { increment: number } } }) => { reserved += data.stockReserved.increment; },
    },
    order: {
      findUnique: async ({ where: { tenantId_idempotencyKey: key } }: {
        where: { tenantId_idempotencyKey: { tenantId: string; idempotencyKey: string } };
      }) => order?.tenantId === key.tenantId && order.idempotencyKey === key.idempotencyKey ? order : null,
      create: async ({ data }: { data: NonNullable<typeof order> }) => {
        created++;
        order = { ...data, id: "order-a", confirmedAt: new Date(), advancePaid: new Prisma.Decimal(0) };
        return order;
      },
      findFirst: async ({ where }: { where: { id: string; tenantId: string } }) => {
        if (order?.id !== where.id || order.tenantId !== where.tenantId) return null;
        return { ...order, items: orderLines, events: [], vouchers: [] };
      },
    },
    orderItem: { createMany: async ({ data }: { data: typeof orderLines }) => { orderLines = data; } },
    stockReservation: { create: async () => null },
    inventoryMovement: { create: async () => null },
    orderEvent: { create: async () => null },
  };
  global.prisma = { ...tx, $transaction: async (run: (transaction: typeof tx) => unknown) => run(tx) } as unknown as PrismaClient;
  assert.deepEqual((await listMetaOrderVariants(a)).map(v => [v.variantId, v.price, v.available]), [[variant.id, "20.00", 3]]);
  assert.deepEqual(await listMetaOrderVariants(b), []);
  await assert.rejects(listMetaOrderVariants({ ...a, role: "VIEWER" } as unknown as Actor), { name: "ForbiddenError" });
  await assert.rejects(createOrder(b, purchase, randomUUID(), context), /Conversación no encontrada/);
  await assert.rejects(createOrder(operator, { ...purchase, items: [{ variantId: "variant-b", quantity: 1 }] },
    randomUUID(), context), /catálogo del negocio/);
  await assert.rejects(createOrder(a, purchase, undefined, context), /clave de idempotencia/);
  const key = randomUUID();
  const first = await createOrder(operator, purchase, key, context);
  assert.equal(first.customerPhone, phone);
  assert.equal(first.total, "50.00");
  assert.equal(first.items[0].unitPrice, "25.00");
  assert.equal((await createOrder(a, purchase, key, context)).id, first.id);
  await assert.rejects(createOrder(a, purchase, randomUUID(), context), /Stock insuficiente/);
  assert.equal(created, 1);
  assert.equal(reserved, 2);
});
