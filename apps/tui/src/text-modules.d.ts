// `import … with { type: "text" }` is a bun bundler feature; TypeScript has no
// built-in declaration for it, so the one text import we make needs this.
declare module "*.md" {
  const contents: string;
  export default contents;
}
