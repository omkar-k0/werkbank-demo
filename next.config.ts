import type { NextConfig } from "next";
import { BASE_PATH } from "./src/lib/base-path";

const APP_URL = process.env.APP_URL?.replace(/\/+$/, "");

const nextConfig: NextConfig = {
  basePath: BASE_PATH || undefined,
  // PGlite ships a WASM build of Postgres; keep it out of the bundler.
  serverExternalPackages: ["@electric-sql/pglite"],
  outputFileTracingIncludes: { "/**": ["./node_modules/@electric-sql/pglite/dist/**"] },
  // Old links to the site root (werkbank-gamma.vercel.app/...) go to the public address.
  async redirects() {
    if (!BASE_PATH || !APP_URL) return [];
    const base = BASE_PATH.slice(1);
    return [
      { source: `/:path((?!${base}(?:/|$)).*)`, destination: `${APP_URL}/:path`, basePath: false, permanent: false },
    ];
  },
};

export default nextConfig;
