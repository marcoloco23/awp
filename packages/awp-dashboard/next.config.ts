import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@agent-workspace/core", "@agent-workspace/utils", "@agent-workspace/agent"],
  // The gate's backend is loaded as Node loads it, with the store it shares
  serverExternalPackages: ["@agent-workspace/store", "@agent-workspace/cli", "pg"],
};

export default nextConfig;
