import Link from "next/link";
import { MetaTemplateManager } from "@/components/flows/meta-template-manager";
import { TemplateManager } from "@/components/flows/template-manager";
import { listTemplateTypes, listTemplates, requireFlowActor } from "@/lib/flows/service";
import { listTemplateConnections } from "@/lib/whatsapp/meta/official-templates";

export const dynamic = "force-dynamic";

export default async function TemplatesPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const actor = await requireFlowActor();
  const official = (await searchParams).tab === "meta";
  const tabs = [
    { label: "Plantillas internas", href: "/dashboard/templates", active: !official },
    { label: "Plantillas oficiales Meta", href: "/dashboard/templates?tab=meta", active: official },
  ];
  let content;
  if (official) {
    const connections = await listTemplateConnections(actor);
    content = <MetaTemplateManager key={actor.tenantId} connections={connections} canCreate={actor.role === "OWNER"} />;
  } else {
    const [templates, templateTypes] = await Promise.all([listTemplates(actor), listTemplateTypes(actor)]);
    content = <TemplateManager templates={templates} templateTypes={templateTypes} />;
  }
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
      <nav aria-label="Catálogos de plantillas" className="flex flex-wrap gap-2 border-b border-border">
        {tabs.map(tab => (
          <Link key={tab.href} href={tab.href} prefetch={false} aria-current={tab.active ? "page" : undefined}
            className={`border-b-2 px-3 py-2 text-sm font-semibold ${tab.active ? "border-primary text-primary" : "border-transparent text-muted hover:text-foreground"}`}>
            {tab.label}
          </Link>
        ))}
      </nav>
      {content}
    </div>
  );
}
