import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const nextConfig: NextConfig = {
  // No remote image hosts yet. When real images are hosted
  // (e.g. Supabase storage) add their domains to images.remotePatterns here.

  // Which deploy a page came from (see lib/buildVersion). Vercel sets the SHA
  // during its build; anywhere else this is "dev", which never auto-reloads.
  env: {
    NEXT_PUBLIC_BUILD_VERSION: process.env.VERCEL_GIT_COMMIT_SHA || "dev",
  },

  // Signed-in and sign-in pages may only be framed by this site, so another
  // site can't load them in a hidden frame and trick staff into clicking
  // (clickjacking). Deliberately NOT on the public read-only pages (/, /dashboard,
  // /information): the wall TVs' Yodeck players may show those inside a frame.
  // "/x/:path*" also matches "/x" itself.
  async headers() {
    const noForeignFraming = [
      { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
    ];
    return ["/manage/:path*", "/admin/:path*", "/schedule/:path*", "/login", "/signup"].map(
      (source) => ({ source, headers: noForeignFraming }),
    );
  },
};

// Wires next-intl's request config (locale + messages) into the app.
const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

export default withNextIntl(nextConfig);
