import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import lucode from "lucode-starlight";

export default defineConfig({
  site: "https://nikok6.github.io",
  output: "static",
  integrations: [
    // Docs live at root-level paths (e.g. /getting-started, /guides/*).
    // The hand-built marketing site stays at "/" via src/pages/index.astro —
    // Starlight only owns routes generated from src/content/docs.
    starlight({
      title: "stage",
      // the stage symbol renders beside the "stage" wordmark; the whole title
      // anchor links to siteTitleHref ("/") — i.e. back to the marketing landing.
      logo: { src: "./src/assets/stage-symbol.svg", alt: "stage" },
      // GitHub renders as a social icon beside the theme toggle (SocialIcons
      // sits next to ThemeSelect in lucode's Header). No nav "Docs" link — this
      // IS the docs.
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/nikok6/stage" },
      ],
      // your overrides load AFTER the theme's CSS, so they win without a
      // component override — see src/styles/docs-overrides.css
      customCss: ["./src/styles/docs-overrides.css"],
      plugins: [lucode()],
      sidebar: [
        { label: "Start here", items: [{ label: "Getting started", link: "/getting-started/" }] },
        { label: "Guides", items: [{ autogenerate: { directory: "guides" } }] },
      ],
    }),
  ],
});
