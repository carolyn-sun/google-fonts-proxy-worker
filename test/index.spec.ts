import { env, createExecutionContext, waitOnExecutionContext, fetchMock } from 'cloudflare:test';
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import worker, { Env } from '../src/index';

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

async function runFetch(request: Request, customEnv: Partial<Env> = {}) {
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, { ...env, ...customEnv }, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

describe('google-fonts-proxy-worker', () => {
	beforeAll(() => {
		fetchMock.activate();
		fetchMock.disableNetConnect();
	});

	afterEach(() => {
		fetchMock.assertNoPendingInterceptors();
	});

	describe('Root & HTTP methods', () => {
		it('redirects root path / to GitHub repository with 302', async () => {
			const request = new IncomingRequest('https://fonts.example.com/');
			const response = await runFetch(request);
			expect(response.status).toBe(302);
			expect(response.headers.get('Location')).toBe(
				'https://github.com/carolyn-sun/google-fonts-proxy-worker'
			);
		});

		it('handles OPTIONS preflight requests with 204 and CORS headers', async () => {
			const request = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				method: 'OPTIONS',
			});
			const response = await runFetch(request);
			expect(response.status).toBe(204);
			expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
			expect(response.headers.get('Access-Control-Allow-Methods')).toBe('GET, HEAD, OPTIONS');
		});

		it('rejects unsupported HTTP methods like POST with 405', async () => {
			const request = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				method: 'POST',
			});
			const response = await runFetch(request);
			expect(response.status).toBe(405);
			expect(response.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
		});
	});

	describe('ALLOWED_ORIGINS access control', () => {
		const restrictedEnv: Partial<Env> = {
			ALLOWED_ORIGINS: 'https://example.com, *.trusted.org, blog.demo.io',
			PROXY_DOMAIN: 'fonts.example.com',
		};

		it('denies direct access without Origin or Referer when ALLOWED_ORIGINS is set', async () => {
			const request = new IncomingRequest('https://fonts.example.com/css2?family=Roboto');
			const response = await runFetch(request, restrictedEnv);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Direct access not allowed');
		});

		it('denies malformed Referer without throwing unhandled error', async () => {
			const request = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				headers: { Referer: 'not-a-valid-url' },
			});
			const response = await runFetch(request, restrictedEnv);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Invalid origin format');
		});

		it('denies Origin: null without throwing', async () => {
			const request = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				headers: { Origin: 'null' },
			});
			const response = await runFetch(request, restrictedEnv);
			expect(response.status).toBe(403);
		});

		it('denies disallowed Origin', async () => {
			const request = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				headers: { Origin: 'https://evil.com' },
			});
			const response = await runFetch(request, restrictedEnv);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain('Origin not allowed');
		});

		it('allows matching Origin, subdomain, and proxy domain (even with port)', async () => {
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=Roboto' })
				.reply(200, 'body {}', { headers: { 'Content-Type': 'text/css' } })
				.times(3);

			const reqExact = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				headers: { Origin: 'https://example.com', 'User-Agent': 'UA-Exact' },
			});
			expect((await runFetch(reqExact, restrictedEnv)).status).toBe(200);

			const reqSub = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				headers: { Referer: 'https://app.blog.demo.io/page', 'User-Agent': 'UA-Sub' },
			});
			expect((await runFetch(reqSub, restrictedEnv)).status).toBe(200);

			const reqWildcard = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				headers: { Origin: 'https://sub.trusted.org', 'User-Agent': 'UA-Exact' },
			});
			expect((await runFetch(reqWildcard, restrictedEnv)).status).toBe(200);

			const reqLocal = new IncomingRequest('http://localhost:8787/css2?family=Roboto', {
				headers: { Origin: 'http://localhost:8787', 'User-Agent': 'UA-Local' },
			});
			expect(
				(await runFetch(reqLocal, { ALLOWED_ORIGINS: 'example.com' })).status
			).toBe(200);
		});
	});

	describe('/purge-cache', () => {
		it('returns 401 if CACHE_PURGE_KEY is not configured', async () => {
			const request = new IncomingRequest(
				'https://fonts.example.com/purge-cache?url=https://fonts.example.com/s/test.woff2'
			);
			const response = await runFetch(request, { CACHE_PURGE_KEY: undefined });
			expect(response.status).toBe(401);
		});

		it('returns 401 if key does not match', async () => {
			const request = new IncomingRequest(
				'https://fonts.example.com/purge-cache?key=wrong&url=https://fonts.example.com/s/test.woff2'
			);
			const response = await runFetch(request, { CACHE_PURGE_KEY: 'secret-key' });
			expect(response.status).toBe(401);
		});

		it('works even when ALLOWED_ORIGINS is enabled and no Origin header is sent', async () => {
			const request = new IncomingRequest(
				'https://fonts.example.com/purge-cache?key=secret-key'
			);
			const response = await runFetch(request, {
				CACHE_PURGE_KEY: 'secret-key',
				ALLOWED_ORIGINS: 'example.com',
			});
			expect(response.status).toBe(400);
		});

		it('returns 400 for invalid url query parameter', async () => {
			const request = new IncomingRequest(
				'https://fonts.example.com/purge-cache?key=secret-key&url=not-a-url'
			);
			const response = await runFetch(request, { CACHE_PURGE_KEY: 'secret-key' });
			expect(response.status).toBe(400);
		});

		it('deletes a cached font entry via query key or header', async () => {
			const fontUrl = 'https://fonts.example.com/s/roboto/v30/purge-test.woff2';
			fetchMock
				.get('https://fonts.gstatic.com')
				.intercept({ path: '/s/roboto/v30/purge-test.woff2' })
				.reply(200, 'font-bytes');

			const fetchRes = await runFetch(new IncomingRequest(fontUrl));
			expect(fetchRes.status).toBe(200);

			const purgeReq = new IncomingRequest(
				`https://fonts.example.com/purge-cache?url=${encodeURIComponent(fontUrl)}`,
				{ method: 'POST', headers: { 'X-Purge-Key': 'secret-key' } }
			);
			const purgeRes = await runFetch(purgeReq, { CACHE_PURGE_KEY: 'secret-key' });
			expect(purgeRes.status).toBe(200);
			expect(purgeRes.headers.get('Cache-Control')).toBe('no-store');
			expect(await purgeRes.text()).toContain('Cache cleared for:');
		});
	});

	describe('Proxying, CSS rewriting, and caching', () => {
		it('rewrites Google Fonts URLs in CSS responses and strips sensitive headers', async () => {
			const upstreamCss = `@font-face { src: url(https://fonts.gstatic.com/s/roboto/v30/abc.woff2) format('woff2'); }`;
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({
					path: '/css2?family=Roboto',
					headers: (headers) => !('cookie' in headers),
				})
				.reply(200, upstreamCss, {
					headers: {
						'Content-Type': 'text/css',
						'X-Frame-Options': 'SAMEORIGIN',
						'X-XSS-Protection': '1; mode=block',
						'Set-Cookie': 'NID=secret',
					},
				});

			const request = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				headers: {
					'User-Agent': 'Mozilla/5.0 Chrome/120',
					Cookie: 'session=should-not-leak',
				},
			});

			const response = await runFetch(request, { PROXY_DOMAIN: 'cdn.example.com' });
			expect(response.status).toBe(200);
			expect(response.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
			expect(response.headers.get('Cache-Control')).toBe(
				'public, max-age=31536000, immutable'
			);
			expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
			expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
			expect(response.headers.get('X-Frame-Options')).toBeNull();
			expect(response.headers.get('X-XSS-Protection')).toBeNull();
			expect(response.headers.get('Set-Cookie')).toBeNull();

			const text = await response.text();
			expect(text).toContain('https://cdn.example.com/s/roboto/v30/abc.woff2');
			expect(text).not.toContain('fonts.gstatic.com');
		});

		it('isolates CSS cache by User-Agent', async () => {
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=Inter' })
				.reply(200, 'url(https://fonts.gstatic.com/inter.woff2)');

			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=Inter' })
				.reply(200, 'url(https://fonts.gstatic.com/inter.ttf)');

			const resChrome = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=Inter', {
					headers: { 'User-Agent': 'Chrome-UA' },
				})
			);
			expect(await resChrome.text()).toContain('inter.woff2');

			const resLegacy = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=Inter', {
					headers: { 'User-Agent': 'Legacy-UA' },
				})
			);
			expect(await resLegacy.text()).toContain('inter.ttf');

			// Second Chrome request should hit cache without another fetchMock interceptor
			const resChromeCached = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=Inter', {
					headers: { 'User-Agent': 'Chrome-UA' },
				})
			);
			expect(await resChromeCached.text()).toContain('inter.woff2');
		});

		it('proxies font binary files from fonts.gstatic.com and caches them', async () => {
			fetchMock
				.get('https://fonts.gstatic.com')
				.intercept({ path: '/s/roboto/v30/font.woff2' })
				.reply(200, 'WOFF2_BINARY_DATA', {
					headers: { 'Content-Type': 'font/woff2' },
				});

			const req = new IncomingRequest('https://fonts.example.com/s/roboto/v30/font.woff2');
			const res1 = await runFetch(req);
			expect(res1.status).toBe(200);
			expect(await res1.text()).toBe('WOFF2_BINARY_DATA');
			expect(res1.headers.get('Access-Control-Allow-Origin')).toBe('*');

			// Second request should be served from cache
			const res2 = await runFetch(req);
			expect(res2.status).toBe(200);
			expect(await res2.text()).toBe('WOFF2_BINARY_DATA');
		});

		it('returns upstream status code when Google returns an error', async () => {
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=NonExistent' })
				.reply(400, 'Bad Request');

			const res = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=NonExistent')
			);
			expect(res.status).toBe(400);
			expect(await res.text()).toBe('Proxy failed: Google returned 400');
		});

		it('returns 500 when upstream fetch throws', async () => {
			fetchMock
				.get('https://fonts.gstatic.com')
				.intercept({ path: '/s/broken.woff2' })
				.replyWithError(new Error('Network failure'));

			const res = await runFetch(
				new IncomingRequest('https://fonts.example.com/s/broken.woff2')
			);
			expect(res.status).toBe(500);
			expect(await res.text()).toContain('Proxy error:');
		});
	});
});
