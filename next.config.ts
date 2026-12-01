import path from "path";
import type { NextConfig } from "next";
import { IMAGE_CONTENT_SECURITY_POLICY } from "./lib/social/avatar";

const nextConfig: NextConfig = {
  turbopack: {
    root: path.join(__dirname),
  },
  // What's new, the home page's release note and the profile read CHANGELOG.md at runtime.
  outputFileTracingIncludes: {
    "/whats-new": ["./CHANGELOG.md"],
    "/home": ["./CHANGELOG.md"],
    "/profile": ["./CHANGELOG.md"],
  },
  // Social pages are members-only and personal: never indexed, archived or
  // shown as snippets, whatever a crawler is told by the page itself.
  // REC-02: images only from the app itself and the sign-in providers.
  async headers() {
    const noIndex = [{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive, nosnippet" }];
    return [
      ...["/feed/:path*", "/people/:path*", "/posts/:path*", "/profile/:path*"].map((source) => ({
        source,
        headers: noIndex,
      })),
      // Images load only from the app and the sign-in providers' picture hosts,
      // redirects included, on every page that could show a member's picture.
      { source: "/:path*", headers: [{ key: "Content-Security-Policy", value: IMAGE_CONTENT_SECURITY_POLICY }] },
    ];
  },
};

export default nextConfig;
