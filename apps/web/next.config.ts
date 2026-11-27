import path from 'node:path';
import type { NextConfig } from 'next';

const apiInternalUrl = process.env['API_INTERNAL_URL'] ?? 'http://localhost:4000';

const nextConfig: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: path.resolve(import.meta.dirname, '../..'),
  transpilePackages: ['@pikapi/core'],
  poweredByHeader: false,
  compress: false,
  experimental: {
    // Allow slow noVNC re-auth RPC startups (up to 60s on API) to complete through /api rewrites.
    proxyTimeout: 75_000,
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
        ],
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${apiInternalUrl}/api/:path*`,
      },
      {
        source: '/healthz',
        destination: `${apiInternalUrl}/healthz`,
      },
      {
        source: '/readyz',
        destination: `${apiInternalUrl}/readyz`,
      },
    ];
  },
};

export default nextConfig;
