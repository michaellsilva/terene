// On every page and route: no other site shows the app inside a frame (to trick a click on the users
// page, say), the browser does not guess content types, and links to other sites carry no path, where the
// password reset link keeps its token
const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "same-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=()",
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Each lane of `npm test` builds in a folder of its own (tests/lanes.js)
  distDir: process.env.NEXT_DIST_DIR || ".next",
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [{ source: "/(.*)", headers: SECURITY_HEADERS }];
  },
  // The opinion and the audit became tabs of the bot's page: the old addresses, with their filters, go to
  // the tab
  async redirects() {
    return [
      { source: "/parecer", destination: "/bot/parecer", permanent: false },
      { source: "/auditoria", destination: "/bot/auditoria", permanent: false },
      // Sending contracts was the bot's first tab, with filters of its own, until the dashboard took the
      // place: a link with one of them still opens the list it was made from
      ...["status", "parecer"].map((key) => ({
        source: "/bot",
        has: [{ type: "query", key }],
        destination: "/bot/conferir",
        permanent: false,
      })),
      // The same with the reports, tabs of one page
      { source: "/relatorio", destination: "/relatorios", permanent: false },
      {
        source: "/pendencias",
        destination: "/relatorios/pendencias",
        permanent: false,
      },
      {
        source: "/assinaturas",
        destination: "/relatorios/assinaturas",
        permanent: false,
      },
    ];
  },
  // The report images read the Inter font files at runtime (components/report-images.js)
  outputFileTracingIncludes: {
    "/api/v1/report-images/*": [
      "./node_modules/@fontsource/inter/files/inter-latin-{400,600,700,800}-normal.woff",
    ],
  },
};

export default nextConfig;
