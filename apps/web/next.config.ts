import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // An unset variable would stay a runtime lookup and keep the demo accounts in the bundle.
  env: { NEXT_PUBLIC_DEMO_LOGIN: process.env.NEXT_PUBLIC_DEMO_LOGIN || "false" },
};

export default nextConfig;
