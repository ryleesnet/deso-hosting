import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["novnc-next"],
  serverExternalPackages: ["node-appwrite"],
};

export default nextConfig;
