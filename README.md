# Google Fonts Proxy Worker

A Cloudflare Worker that proxies Google Fonts requests to improve performance and privacy. Also, consider you may have visitors from China, where Google services are blocked.

## Environment Variables

- `CACHE_PURGE_KEY`: A secret key required to authorize cache purge requests.
- `PROXY_DOMAIN`: The domain used for proxying requests (default: the original request's host).
- `ALLOWED_ORIGINS`: A comma-separated list of allowed origins for access control (supports subdomains and `*.domain` wildcards). The proxy domain itself is always allowed by default.

## Cache Purging

Send a `GET` or `POST` request to `/purge-cache?url=<encoded-full-url>` with `CACHE_PURGE_KEY` provided via the `X-Purge-Key` header, `Authorization: Bearer <key>`, or the `key` query parameter.

## Development

```bash
npm run typecheck
npm run test:run
```

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Fcarolyn-sun%2Fgoogle-fonts-proxy-worker)
