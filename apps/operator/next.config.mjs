/** @type {import('next').NextConfig} */
const nextConfig = {
  // The operator app is entirely dynamic: every page is scoped to
  // the signed-in staff member's tenant, so nothing here may be
  // statically rendered and cached across users.
  experimental: {},
  poweredByHeader: false,
};

export default nextConfig;
