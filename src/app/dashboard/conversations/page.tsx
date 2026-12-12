import { InboxView } from "@/components/whatsapp/inbox-view";
import { getPrisma } from "@/lib/db/prisma";
import { listTemplates } from "@/lib/flows/service";
import { metaDraftReady } from "@/lib/flows/meta-preview";
import { normalizeDiagram } from "@/lib/flows/validation";
import { getConversation, listConversations, requireInboxActor } from "@/lib/whatsapp/conversations";
import { listConnections } from "@/lib/whatsapp/service";

export const dynamic = "force-dynamic";

type Search = { conversation?: string; status?: string; q?: string; connection?: string };

export default async function ConversationsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const actor = await requireInboxActor();
  const filters = await searchParams;
  const [conversations, connections, templates, memberships] = await Promise.all([
    listConversations(actor, filters.status, filters.q, filters.connection),
    listConnections(actor),
    listTemplates(actor),
    getPrisma().tenantMembership.findMany({
      where: { tenantId: actor.tenantId },
      include: { user: { select: { id: true, name: true } } },
    }),
  ]);
  const primary = connections.find(connection => connection.id === filters.connection) ??
    connections.find(connection => connection.isPrimary) ?? connections[0];
  let detail = null;
  if (filters.conversation) {
    try { detail = await getConversation(actor, filters.conversation); } catch { detail = null; }
  }
  const metaFlows = (detail?.metaSimulation || detail?.metaSending ||
      conversations.some(conversation => conversation.metaSimulation || conversation.metaSending))
    ? await getPrisma().salesFlow.findMany({
      where: { tenantId: actor.tenantId, draftVersionId: { not: null } },
      select: { name: true, draft: { select: { id: true, nodes: true, edges: true } } },
      orderBy: { name: "asc" },
    }) : [];
  const metaMessages = metaFlows.flatMap(({ name, draft }) => draft
    ? normalizeDiagram(draft).nodes.flatMap(node => {
      const message = node.config.metaDraft;
      return message && metaDraftReady(message)
        ? [{ flowVersionId: draft.id, messageNode: node.id, label: `${name} · ${node.config.label} (${message.type})`,
          template: message.type === "template" }] : [];
    }) : []);

  return (
    <InboxView
      conversations={conversations}
      detail={detail}
      connection={{ hasConfiguredConnection: !!primary, status: primary?.status ?? "NOT_CONFIGURED", verified: primary?.status === "CONNECTED" }}
      connections={connections.map(({ id, name, providerLabel }) => ({ id, name, providerLabel }))}
      metaMessages={metaMessages}
      templates={templates}
      users={memberships.map((membership) => membership.user)}
    />
  );
}
