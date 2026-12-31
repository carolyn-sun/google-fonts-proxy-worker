# Google Fonts Proxy Worker

A Cloudflare Worker that proxies Google Fonts requests to improve performance and privacy. Also, consider you may have visitors from China, where Google services are blocked.

## Environment Variables

- `CACHE_PURGE_KEY`: A secret key required to authorize cache purge requests.
- `PROXY_DOMAIN`: The domain (or origin, e.g. `https://fonts.example.com`) used for proxying requests (default: the original request's origin).
- `ALLOWED_ORIGINS`: A comma-separated list of allowed origins for access control (supports subdomains and `*.domain` wildcards). The proxy domain itself is always allowed by default. Note: if your site uses `Referrer-Policy: no-referrer`, add `crossorigin` to `<link rel="stylesheet" crossorigin ...>` so the browser sends an `Origin` header.

## Cache Purging

Send a `POST` request to `/purge-cache?url=<encoded-full-url>` with `CACHE_PURGE_KEY` provided via the `X-Purge-Key` or `Authorization: Bearer <key>` header. Purging a CSS URL automatically clears all User-Agent format buckets (`woff2`, `woff`, `ttf`).

## Development

```bash
npm run typecheck
npm run test:run
```

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fcarolyn-sun%2Fgoogle-fonts-proxy-worker)
