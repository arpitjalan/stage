import { defineCollection } from "astro:content";
import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
// ExtendDocsSchema adds lucode's splash-hero / announcement frontmatter fields
// with type checking. Drop it if you never use lucode's splash layouts.
import { ExtendDocsSchema } from "lucode-starlight/schema";

export const collections = {
  docs: defineCollection({
    loader: docsLoader(),
    schema: docsSchema({ extend: ExtendDocsSchema }),
  }),
};
