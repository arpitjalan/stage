import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import lucode from "lucode-starlight";

export default defineConfig({
  site: "https://nikok6.github.io",
  output: "static",
  integrations: [
    // Marketing: src/pages/index.astro at "/". Docs: src/content/docs/* at root paths.
    starlight({
      // Document <title> suffix; header wordmark is restyled to "stage" in CSS.
      title: "stage docs",
      favicon: "/favicon.svg",
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/nikok6/stage" },
      ],
      customCss: ["./src/styles/docs-overrides.css"],
      plugins: [lucode()],
      sidebar: [
        { label: "Start here", items: [{ label: "Getting started", link: "/getting-started/" }] },
        { label: "Guides", items: [{ autogenerate: { directory: "guides" } }] },
      ],
    }),
  ],
});
