import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  webpack(config, { isServer }) {
    // @anchor-lang/core's browser build references Node-only modules on code paths we never hit.
    if (!isServer) {
      config.resolve.fallback = { ...config.resolve.fallback, fs: false, path: false, os: false };
    }
    return config;
  },
};

export default nextConfig;
