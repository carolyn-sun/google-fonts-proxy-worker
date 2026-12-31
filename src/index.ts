export interface Env {
  PROXY_DOMAIN?: string;
  CACHE_PURGE_KEY?: string;
  ALLOWED_ORIGINS?: string; // csv of allowed origins for CORS
}

const GITHUB_REPO_URL = 'https://github.com/carolyn-sun/google-fonts-proxy-worker';
const CSS_PATH_PATTERN = /^\/(css2?|icon|earlyaccess)(\/|$)/;
const FONT_ASSET_PATH_PATTERN = /^\/(s|l|ea)\//;

const UA_BUCKETS = ['woff2', 'woff', 'ttf'] as const;
type UaBucket = (typeof UA_BUCKETS)[number];

const CANONICAL_USER_AGENTS: Record<UaBucket, string> = {
  woff2:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  woff: 'Mozilla/5.0 (Windows NT 6.1; Trident/7.0; rv:11.0) like Gecko',
  ttf: 'Mozilla/5.0',
};

const textEncoder = new TextEncoder();

/**
 * Classify a client User-Agent into a bounded font format capability bucket.
 * This prevents cache explosion and avoids leaking raw User-Agent fingerprints to Google.
 */
function classifyUserAgent(ua: string | null): UaBucket {
  if (!ua) {
    return 'ttf';
  }
  if (/Trident\/|MSIE (9|10)\./i.test(ua)) {
    return 'woff';
  }
  if (/Chrome|Chromium|CriOS|Firefox|FxiOS|Edg|OPR|Safari/i.test(ua)) {
    return 'woff2';
  }
  return 'ttf';
}

/**
 * Constant-time string comparison using SHA-256 digests so neither content nor length is leaked.
 */
async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(a)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(aHash, bHash);
}

/**
 * Normalize a domain or origin string to a lowercase hostname without protocol, wildcard, path, or port.
 */
function normalizeHostname(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^\*\./, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '');
}

/**
 * Normalize PROXY_DOMAIN into an origin string while preserving scheme and port if provided.
 */
function normalizeProxyOrigin(input: string): string {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return new URL(trimmed).origin;
  }
  return `https://${trimmed.replace(/\/.*$/, '')}`;
}

interface OriginValidationResult {
  error: Response | null;
  corsOrigin: string;
  varyOrigin: boolean;
}

/**
 * Validate the request's Origin or Referer against ALLOWED_ORIGINS and the proxy domain.
 */
function validateOrigin(request: Request, env: Env, url: URL): OriginValidationResult {
  const allowedOrigins = env.ALLOWED_ORIGINS?.trim();
  if (!allowedOrigins) {
    return { error: null, corsOrigin: '*', varyOrigin: false };
  }

  let requestOrigin = request.headers.get('Origin');
  if (!requestOrigin) {
    const referer = request.headers.get('Referer');
    if (referer) {
      try {
        requestOrigin = new URL(referer).origin;
      } catch {
        return {
          error: new Response('Access denied: Invalid origin format', {
            status: 403,
            headers: { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Origin' },
          }),
          corsOrigin: '',
          varyOrigin: true,
        };
      }
    }
  }

  if (!requestOrigin) {
    return {
      error: new Response('Access denied: Direct access not allowed', {
        status: 403,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Origin' },
      }),
      corsOrigin: '',
      varyOrigin: true,
    };
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(requestOrigin);
  } catch {
    return {
      error: new Response('Access denied: Invalid origin format', {
        status: 403,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Origin' },
      }),
      corsOrigin: '',
      varyOrigin: true,
    };
  }

  const hostname = parsedOrigin.hostname.toLowerCase();
  if (!hostname) {
    return {
      error: new Response('Access denied: Invalid origin format', {
        status: 403,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Origin' },
      }),
      corsOrigin: '',
      varyOrigin: true,
    };
  }

  const proxyHostname = normalizeHostname(env.PROXY_DOMAIN || url.hostname);
  const allowedList = allowedOrigins.split(',').map(normalizeHostname).filter(Boolean);

  const isAllowed =
    hostname === proxyHostname ||
    allowedList.some(
      (allowedDomain) => hostname === allowedDomain || hostname.endsWith(`.${allowedDomain}`)
    );

  if (!isAllowed) {
    return {
      error: new Response('Access denied: Origin not allowed', {
        status: 403,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Origin' },
      }),
      corsOrigin: '',
      varyOrigin: true,
    };
  }

  return { error: null, corsOrigin: parsedOrigin.origin, varyOrigin: true };
}

/**
 * Apply Access-Control-Allow-Origin and merged Vary headers.
 */
function applyCorsAndVary(
  headers: Headers,
  corsOrigin: string,
  varyOrigin: boolean,
  isCssTarget: boolean
): void {
  headers.set('Access-Control-Allow-Origin', corsOrigin);

  const varyValues = new Set(
    (headers.get('Vary') || '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  );
  if (varyOrigin) {
    varyValues.add('Origin');
  }
  if (isCssTarget) {
    varyValues.add('User-Agent');
  }
  if (varyValues.size > 0) {
    headers.set('Vary', Array.from(varyValues).join(', '));
  }
}

/**
 * Extract the purge key from X-Purge-Key or Authorization Bearer header.
 */
function extractPurgeKey(request: Request): string | null {
  const headerKey = request.headers.get('X-Purge-Key')?.trim();
  if (headerKey) {
    return headerKey;
  }

  const authHeader = request.headers.get('Authorization');
  const bearerMatch = authHeader?.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) {
    const token = bearerMatch[1].trim();
    return token || null;
  }

  return null;
}

/**
 * Handle POST /purge-cache requests authenticated by CACHE_PURGE_KEY.
 */
async function handlePurgeCache(request: Request, env: Env, url: URL): Promise<Response> {
  const baseHeaders = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };

  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { ...baseHeaders, Allow: 'POST' },
    });
  }

  const providedKey = extractPurgeKey(request);
  const requiredKey = env.CACHE_PURGE_KEY?.trim();

  if (!requiredKey || !providedKey || !(await timingSafeEqualString(providedKey, requiredKey))) {
    return new Response('Unauthorized', {
      status: 401,
      headers: baseHeaders,
    });
  }

  const targetUrl = url.searchParams.get('url');
  if (!targetUrl) {
    return new Response(
      'Please specify a full cached URL via the "url" query parameter to purge. Example: POST /purge-cache?url=https...',
      { status: 400, headers: baseHeaders }
    );
  }

  let parsedTargetUrl: URL;
  try {
    parsedTargetUrl = new URL(targetUrl);
  } catch {
    return new Response('Invalid "url" query parameter', {
      status: 400,
      headers: baseHeaders,
    });
  }

  if (parsedTargetUrl.protocol !== 'http:' && parsedTargetUrl.protocol !== 'https:') {
    return new Response('Invalid "url" protocol; only http and https are allowed', {
      status: 400,
      headers: baseHeaders,
    });
  }

  const allowedTargetHosts = new Set([url.hostname.toLowerCase()]);
  if (env.PROXY_DOMAIN) {
    allowedTargetHosts.add(normalizeHostname(env.PROXY_DOMAIN));
  }
  if (!allowedTargetHosts.has(parsedTargetUrl.hostname.toLowerCase())) {
    return new Response('Invalid "url" host; must match this proxy domain', {
      status: 400,
      headers: baseHeaders,
    });
  }

  const cache = caches.default;
  let deleted = false;

  if (CSS_PATH_PATTERN.test(parsedTargetUrl.pathname)) {
    const deletePromises = UA_BUCKETS.map((bucket) => {
      const bucketUrl = new URL(parsedTargetUrl.toString());
      bucketUrl.searchParams.set('ua', bucket);
      return cache.delete(bucketUrl.toString());
    });
    deletePromises.push(cache.delete(parsedTargetUrl.toString()));
    const results = await Promise.all(deletePromises);
    deleted = results.some(Boolean);
  } else {
    deleted = await cache.delete(parsedTargetUrl.toString());
  }

  return new Response(
    deleted
      ? `Cache cleared for: ${parsedTargetUrl.toString()}`
      : `Cache entry not found for: ${parsedTargetUrl.toString()}`,
    { headers: baseHeaders }
  );
}

/**
 * Rewrite Google Fonts URLs inside CSS responses to point at this proxy and normalize headers.
 */
async function buildProxyResponse(
  response: Response,
  isCssTarget: boolean,
  isHead: boolean,
  env: Env,
  url: URL,
  corsOrigin: string,
  varyOrigin: boolean
): Promise<Response> {
  let proxyResponse: Response;

  if (isHead) {
    await response.body?.cancel();
    proxyResponse = new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
    if (isCssTarget) {
      proxyResponse.headers.set('Content-Type', 'text/css; charset=utf-8');
      proxyResponse.headers.delete('Content-Encoding');
      proxyResponse.headers.delete('Content-Length');
      proxyResponse.headers.delete('ETag');
    }
  } else if (isCssTarget) {
    const cssText = await response.text();
    const proxyOrigin = env.PROXY_DOMAIN ? normalizeProxyOrigin(env.PROXY_DOMAIN) : url.origin;

    const modifiedCss = cssText.replace(
      /https?:\/\/(fonts\.gstatic\.com|fonts\.googleapis\.com)/g,
      proxyOrigin
    );

    proxyResponse = new Response(modifiedCss, {
      status: response.status,
      statusText: response.statusText,
      headers: new Headers(response.headers),
    });
    proxyResponse.headers.set('Content-Type', 'text/css; charset=utf-8');
    // Body was decompressed and rewritten; upstream encoding/length/etag are no longer valid
    proxyResponse.headers.delete('Content-Encoding');
    proxyResponse.headers.delete('Content-Length');
    proxyResponse.headers.delete('ETag');
  } else {
    proxyResponse = new Response(response.body, response);
  }

  // Font binaries are versioned and immutable; CSS varies by UA and may update over time
  if (isCssTarget) {
    proxyResponse.headers.set('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
  } else {
    proxyResponse.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  }

  applyCorsAndVary(proxyResponse.headers, corsOrigin, varyOrigin, isCssTarget);
  proxyResponse.headers.set('X-Content-Type-Options', 'nosniff');

  // Strip unnecessary or privacy-sensitive upstream headers
  proxyResponse.headers.delete('X-Frame-Options');
  proxyResponse.headers.delete('X-XSS-Protection');
  proxyResponse.headers.delete('Set-Cookie');

  return proxyResponse;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/') {
      return Response.redirect(GITHUB_REPO_URL, 302);
    }

    if (url.pathname === '/purge-cache') {
      return handlePurgeCache(request, env, url);
    }

    const { error: originError, corsOrigin, varyOrigin } = validateOrigin(request, env, url);
    if (originError) {
      return originError;
    }

    if (request.method === 'OPTIONS') {
      const headers = new Headers({
        'Access-Control-Allow-Origin': corsOrigin,
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Max-Age': '86400',
      });
      if (varyOrigin) {
        headers.set('Vary', 'Origin');
      }
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { Allow: 'GET, HEAD, OPTIONS' },
      });
    }

    const isCssTarget = CSS_PATH_PATTERN.test(url.pathname);
    const isFontAsset = FONT_ASSET_PATH_PATTERN.test(url.pathname);
    if (!isCssTarget && !isFontAsset) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }

    const targetHost = isCssTarget ? 'fonts.googleapis.com' : 'fonts.gstatic.com';
    const targetUrl = new URL(`https://${targetHost}${url.pathname}${url.search}`);

    // Minimize forwarded headers to protect visitor privacy (never forward Cookie, Authorization, Referer, or raw UA)
    const headers = new Headers();
    const accept = request.headers.get('Accept');
    if (accept) {
      headers.set('Accept', accept);
    }

    const uaBucket = classifyUserAgent(request.headers.get('User-Agent'));
    if (isCssTarget) {
      headers.set('User-Agent', CANONICAL_USER_AGENTS[uaBucket]);
    }

    const cacheUrl = new URL(request.url);
    if (isCssTarget) {
      cacheUrl.searchParams.set('ua', uaBucket);
    }
    const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

    const cache = caches.default;
    const isHead = request.method === 'HEAD';
    const cached = await cache.match(cacheKey);
    if (cached) {
      if (isHead) {
        await cached.body?.cancel();
        const headResponse = new Response(null, {
          status: cached.status,
          statusText: cached.statusText,
          headers: new Headers(cached.headers),
        });
        applyCorsAndVary(headResponse.headers, corsOrigin, varyOrigin, isCssTarget);
        return headResponse;
      }

      if (varyOrigin) {
        const cachedResponse = new Response(cached.body, cached);
        applyCorsAndVary(cachedResponse.headers, corsOrigin, varyOrigin, isCssTarget);
        return cachedResponse;
      }

      return cached;
    }

    try {
      const proxyRequest = new Request(targetUrl.toString(), {
        method: request.method,
        headers,
        redirect: 'follow',
      });

      const response = await fetch(proxyRequest);

      if (!response.ok) {
        await response.body?.cancel();
        console.error(`Google response error: ${response.status} for ${targetUrl.toString()}`);
        const errHeaders = new Headers({
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        applyCorsAndVary(errHeaders, corsOrigin, varyOrigin, isCssTarget);
        return new Response(`Proxy failed: Google returned ${response.status}`, {
          status: response.status,
          headers: errHeaders,
        });
      }

      const proxyResponse = await buildProxyResponse(
        response,
        isCssTarget,
        isHead,
        env,
        url,
        corsOrigin,
        varyOrigin
      );

      if (!isHead) {
        ctx.waitUntil(
          cache.put(cacheKey, proxyResponse.clone()).catch((cacheErr: unknown) => {
            const msg = cacheErr instanceof Error ? cacheErr.message : 'Unknown error';
            console.error(`Cache put error: ${msg}`);
          })
        );
      }

      return proxyResponse;
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.error(`Fetch error: ${errorMessage}`);
      const errHeaders = new Headers({
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      applyCorsAndVary(errHeaders, corsOrigin, varyOrigin, isCssTarget);
      return new Response('Upstream proxy error', { status: 502, headers: errHeaders });
    }
  },
};
