import createMDX from "@next/mdx";

/** @type {import("next").NextConfig} */
const nextConfig = {
  pageExtensions: ["ts", "tsx", "mdx"],
};

// remark-gfm renders the docs' tables. Named as a string so Turbopack can load it.
export default createMDX({ options: { remarkPlugins: ["remark-gfm"] } })(nextConfig);
