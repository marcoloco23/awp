import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@agent-workspace/core", "@agent-workspace/utils", "@agent-workspace/agent"],
  serverExternalPackages: ["@agent-workspace/store", "pg"],
};

export default nextConfig;
