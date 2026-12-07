export interface Env {
  PROXY_DOMAIN?: string;
  CACHE_PURGE_KEY?: string;
  ALLOWED_ORIGINS?: string; // csv of allowed origins for CORS
}

const GITHUB_REPO_URL = 'https://github.com/carolyn-sun/google-fonts-proxy-worker';
const CSS_PATH_PATTERN = /^\/(css2?|icon)(\/|$)/;
const FORWARDED_HEADERS = ['Accept', 'Accept-Language', 'User-Agent', 'Referer'];
const MAX_CACHE_UA_LENGTH = 256;

const textEncoder = new TextEncoder();

/**
 * Constant-time string comparison to avoid timing side-channels on secret keys.
 */
function timingSafeEqualString(a: string, b: string): boolean {
  const aBuf = textEncoder.encode(a);
  const bBuf = textEncoder.encode(b);
  if (aBuf.byteLength !== bBuf.byteLength) {
    return false;
  }
  return crypto.subtle.timingSafeEqual(aBuf, bBuf);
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
 * Validate the request's Origin or Referer against ALLOWED_ORIGINS and the proxy domain.
 * Returns a 403 Response if denied, or null if allowed.
 */
function validateOrigin(request: Request, env: Env, url: URL): Response | null {
  const allowedOrigins = env.ALLOWED_ORIGINS?.trim();
  if (!allowedOrigins) {
    return null;
  }

  let requestOrigin = request.headers.get('Origin');
  if (!requestOrigin) {
    const referer = request.headers.get('Referer');
    if (referer) {
      try {
        requestOrigin = new URL(referer).origin;
      } catch {
        return new Response('Access denied: Invalid origin format', {
          status: 403,
          headers: { 'Content-Type': 'text/plain' },
        });
      }
    }
  }

  if (!requestOrigin) {
    return new Response('Access denied: Direct access not allowed', {
      status: 403,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  let hostname: string;
  try {
    hostname = new URL(requestOrigin).hostname.toLowerCase();
  } catch {
    return new Response('Access denied: Invalid origin format', {
      status: 403,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  if (!hostname) {
    return new Response('Access denied: Invalid origin format', {
      status: 403,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  const proxyHostname = normalizeHostname(env.PROXY_DOMAIN || url.hostname);
  const allowedList = allowedOrigins.split(',').map(normalizeHostname).filter(Boolean);

  const isAllowed =
    hostname === proxyHostname ||
    allowedList.some(
      (allowedDomain) => hostname === allowedDomain || hostname.endsWith(`.${allowedDomain}`)
    );

  if (!isAllowed) {
    return new Response('Access denied: Origin not allowed', {
      status: 403,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  return null;
}

/**
 * Extract the purge key from X-Purge-Key header, Authorization Bearer header, or ?key= query param.
 */
function extractPurgeKey(request: Request, url: URL): string | null {
  const headerKey = request.headers.get('X-Purge-Key');
  if (headerKey) {
    return headerKey;
  }

  const authHeader = request.headers.get('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }

  return url.searchParams.get('key');
}

/**
 * Handle /purge-cache requests authenticated by CACHE_PURGE_KEY.
 */
async function handlePurgeCache(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { Allow: 'GET, POST', 'Cache-Control': 'no-store' },
    });
  }

  const providedKey = extractPurgeKey(request, url);
  const requiredKey = env.CACHE_PURGE_KEY;

  if (!requiredKey || !providedKey || !timingSafeEqualString(providedKey, requiredKey)) {
    return new Response('Unauthorized', {
      status: 401,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const targetUrl = url.searchParams.get('url');
  if (!targetUrl) {
    return new Response(
      'Please specify a full cached URL via the "url" query parameter to purge. Example: /purge-cache?url=https...&key=...',
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  let parsedTargetUrl: URL;
  try {
    parsedTargetUrl = new URL(targetUrl);
  } catch {
    return new Response('Invalid "url" query parameter', {
      status: 400,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const cache = caches.default;
  const deleted = await cache.delete(parsedTargetUrl.toString());
  return new Response(
    deleted
      ? `Cache cleared for: ${parsedTargetUrl.toString()}`
      : `Cache entry not found for: ${parsedTargetUrl.toString()}`,
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

/**
 * Rewrite Google Fonts URLs inside CSS responses to point at this proxy.
 */
async function buildProxyResponse(
  response: Response,
  isCssTarget: boolean,
  env: Env,
  url: URL
): Promise<Response> {
  let proxyResponse: Response;

  if (isCssTarget) {
    // Clone before consuming body so fallback can still read the stream on error
    const fallbackResponse = response.clone();
    try {
      const cssText = await response.text();
      const proxyOrigin = env.PROXY_DOMAIN
        ? `https://${normalizeHostname(env.PROXY_DOMAIN)}`
        : url.origin;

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
    } catch (modError: unknown) {
      const message = modError instanceof Error ? modError.message : 'Unknown error';
      console.error(`CSS modification error: ${message}`);
      proxyResponse = new Response(fallbackResponse.body, fallbackResponse);
    }
  } else {
    proxyResponse = new Response(response.body, response);
  }

  // Force 1-year immutable client/edge cache and CORS headers
  proxyResponse.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  proxyResponse.headers.set('Access-Control-Allow-Origin', '*');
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

    if (url.pathname === '/' || url.pathname === '') {
      return Response.redirect(GITHUB_REPO_URL, 302);
    }

    if (url.pathname === '/purge-cache') {
      return handlePurgeCache(request, env, url);
    }

    const originError = validateOrigin(request, env, url);
    if (originError) {
      return originError;
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: { Allow: 'GET, HEAD, OPTIONS' },
      });
    }

    const isCssTarget = CSS_PATH_PATTERN.test(url.pathname);
    const targetHost = isCssTarget ? 'fonts.googleapis.com' : 'fonts.gstatic.com';
    const targetUrl = new URL(`https://${targetHost}${url.pathname}${url.search}`);

    // Filter request headers to avoid leaking cookies or auth headers to Google
    const headers = new Headers();
    for (const header of FORWARDED_HEADERS) {
      const val = request.headers.get(header);
      if (val) {
        headers.set(header, val);
      }
    }

    // Google serves different woff/woff2 CSS links depending on browser User-Agent
    const userAgent = (request.headers.get('User-Agent') || 'Unknown').slice(
      0,
      MAX_CACHE_UA_LENGTH
    );
    const cacheUrl = new URL(request.url);
    if (isCssTarget) {
      cacheUrl.searchParams.set('ua', userAgent);
    }
    const cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });

    const cache = caches.default;
    if (request.method === 'GET') {
      const cached = await cache.match(cacheKey);
      if (cached) {
        const cachedResponse = new Response(cached.body, cached);
        cachedResponse.headers.set('Access-Control-Allow-Origin', '*');
        return cachedResponse;
      }
    }

    try {
      const proxyRequest = new Request(targetUrl.toString(), {
        method: request.method,
        headers,
        redirect: 'follow',
      });

      const response = await fetch(proxyRequest);

      if (!response.ok) {
        console.error(`Google response error: ${response.status} for ${targetUrl.toString()}`);
        return new Response(`Proxy failed: Google returned ${response.status}`, {
          status: response.status,
        });
      }

      const proxyResponse = await buildProxyResponse(response, isCssTarget, env, url);

      if (request.method === 'GET') {
        ctx.waitUntil(cache.put(cacheKey, proxyResponse.clone()));
      }

      return proxyResponse;
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.error(`Fetch error: ${errorMessage}`);
      return new Response(`Proxy error: ${errorMessage}`, { status: 500 });
    }
  },
};
