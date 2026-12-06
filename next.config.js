/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // The report images read the Inter font files at runtime (components/report-images.js)
  outputFileTracingIncludes: {
    "/api/v1/report-images/*": [
      "./node_modules/@fontsource/inter/files/inter-latin-{400,600,700,800}-normal.woff",
    ],
  },
};

export default nextConfig;
