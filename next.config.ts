import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async headers() {
    return [
      {
        source: "/dashboard/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store, private" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
  output: "standalone",
  ...(process.env.ECOMMERCE_OFFLINE_BUILD === "1" ? {
    experimental: { workerThreads: true, webpackBuildWorker: false },
    webpack(config) {
      // Turbopack's CSS loader uses socket IPC, which the offline build denies.
      for (const group of config.module.rules) {
        for (const rule of group?.oneOf ?? []) {
          if (rule.test instanceof RegExp && rule.test.test("globals.css") && Array.isArray(rule.use) &&
              rule.use.some((entry: { loader?: string } | string) =>
                typeof entry === "object" && entry.loader?.includes("postcss-loader"))) {
            rule.use.push({ loader: "@tailwindcss/turbopack" });
          }
        }
      }
      return config;
    },
  } : {}),
  outputFileTracingExcludes: {
    // The production server trace also sees Next CLI/build helpers.
    "next-server": ["**/next/dist/compiled/cross-spawn/**"],
    "/*": ["./.env", "./.env.*"],
  },
  reactStrictMode: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
