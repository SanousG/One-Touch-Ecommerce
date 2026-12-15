export const metaTemplateCategories = ["UTILITY", "MARKETING"] as const;
export const metaTemplateBodyLimit = 1024;

export type MetaTemplateInput = {
  name: string;
  category: (typeof metaTemplateCategories)[number];
  language: string;
  body: string;
};

export type OfficialMetaTemplate = {
  id: string;
  name: string;
  category: string;
  language: string;
  status: string;
  body: string | null;
};

export type MetaTemplatePage = {
  templates: OfficialMetaTemplate[];
  nextCursor: string | null;
};

export type MetaTemplateSubmission = {
  template: OfficialMetaTemplate;
  existing: boolean;
};
