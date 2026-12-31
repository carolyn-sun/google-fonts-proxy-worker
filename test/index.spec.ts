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

	describe('Root, routing & HTTP methods', () => {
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

		it('returns 404 for unsupported paths without hitting upstream', async () => {
			const request = new IncomingRequest('https://fonts.example.com/favicon.ico');
			const response = await runFetch(request);
			expect(response.status).toBe(404);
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

		it('handles OPTIONS preflight under ALLOWED_ORIGINS with reflected Origin and Vary', async () => {
			const allowedReq = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				method: 'OPTIONS',
				headers: { Origin: 'https://example.com' },
			});
			const allowedRes = await runFetch(allowedReq, restrictedEnv);
			expect(allowedRes.status).toBe(204);
			expect(allowedRes.headers.get('Access-Control-Allow-Origin')).toBe('https://example.com');
			expect(allowedRes.headers.get('Vary')).toBe('Origin');

			const deniedReq = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				method: 'OPTIONS',
				headers: { Origin: 'https://evil.com' },
			});
			expect((await runFetch(deniedReq, restrictedEnv)).status).toBe(403);
		});

		it('reflects validated Origin and sets Vary: Origin across cached responses', async () => {
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=OriginTest' })
				.reply(200, 'body {}', { headers: { 'Content-Type': 'text/css' } })
				.times(2);

			const reqExact = new IncomingRequest('https://fonts.example.com/css2?family=OriginTest', {
				headers: { Origin: 'https://example.com', 'User-Agent': 'Chrome/120' },
			});
			const resExact = await runFetch(reqExact, restrictedEnv);
			expect(resExact.status).toBe(200);
			expect(resExact.headers.get('Access-Control-Allow-Origin')).toBe('https://example.com');
			expect(resExact.headers.get('Vary')).toContain('Origin');
			expect(resExact.headers.get('Vary')).toContain('User-Agent');

			// Cached hit for a different allowed origin must reflect that origin, not the first one
			const reqWildcard = new IncomingRequest(
				'https://fonts.example.com/css2?family=OriginTest',
				{
					headers: { Origin: 'https://sub.trusted.org', 'User-Agent': 'Chrome/121' },
				}
			);
			const resWildcard = await runFetch(reqWildcard, restrictedEnv);
			expect(resWildcard.status).toBe(200);
			expect(resWildcard.headers.get('Access-Control-Allow-Origin')).toBe(
				'https://sub.trusted.org'
			);

			const reqSub = new IncomingRequest('https://fonts.example.com/css2?family=OriginTest', {
				headers: { Referer: 'https://app.blog.demo.io/page', 'User-Agent': 'Chrome/120' },
			});
			const resSub = await runFetch(reqSub, restrictedEnv);
			expect(resSub.status).toBe(200);
			expect(resSub.headers.get('Access-Control-Allow-Origin')).toBe('https://app.blog.demo.io');

			const reqLocal = new IncomingRequest('http://localhost:8787/css2?family=OriginTest', {
				headers: { Origin: 'http://localhost:8787', 'User-Agent': 'Chrome/120' },
			});
			const resLocal = await runFetch(reqLocal, { ALLOWED_ORIGINS: 'example.com' });
			expect(resLocal.status).toBe(200);
			expect(resLocal.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:8787');
		});
	});

	describe('/purge-cache', () => {
		it('rejects GET requests with 405', async () => {
			const request = new IncomingRequest(
				'https://fonts.example.com/purge-cache?url=https://fonts.example.com/s/test.woff2',
				{ method: 'GET', headers: { 'X-Purge-Key': 'secret-key' } }
			);
			const response = await runFetch(request, { CACHE_PURGE_KEY: 'secret-key' });
			expect(response.status).toBe(405);
			expect(response.headers.get('Allow')).toBe('POST');
		});

		it('returns 401 if CACHE_PURGE_KEY is not configured or passed via query param', async () => {
			const reqUnconfigured = new IncomingRequest(
				'https://fonts.example.com/purge-cache?url=https://fonts.example.com/s/test.woff2',
				{ method: 'POST', headers: { 'X-Purge-Key': 'secret-key' } }
			);
			expect((await runFetch(reqUnconfigured, { CACHE_PURGE_KEY: undefined })).status).toBe(401);

			const reqQueryKey = new IncomingRequest(
				'https://fonts.example.com/purge-cache?key=secret-key&url=https://fonts.example.com/s/test.woff2',
				{ method: 'POST' }
			);
			expect((await runFetch(reqQueryKey, { CACHE_PURGE_KEY: 'secret-key' })).status).toBe(401);
		});

		it('returns 401 if key does not match or CACHE_PURGE_KEY is whitespace-only', async () => {
			const request = new IncomingRequest(
				'https://fonts.example.com/purge-cache?url=https://fonts.example.com/s/test.woff2',
				{ method: 'POST', headers: { 'X-Purge-Key': 'wrong' } }
			);
			const response = await runFetch(request, { CACHE_PURGE_KEY: 'secret-key' });
			expect(response.status).toBe(401);

			const whitespaceKeyReq = new IncomingRequest(
				'https://fonts.example.com/purge-cache?url=https://fonts.example.com/s/test.woff2',
				{ method: 'POST', headers: { 'X-Purge-Key': '   ' } }
			);
			expect((await runFetch(whitespaceKeyReq, { CACHE_PURGE_KEY: '   ' })).status).toBe(401);
		});

		it('accepts case-insensitive Authorization Bearer header even when ALLOWED_ORIGINS is enabled', async () => {
			const request = new IncomingRequest('https://fonts.example.com/purge-cache', {
				method: 'POST',
				headers: { Authorization: 'bearer secret-key' },
			});
			const response = await runFetch(request, {
				CACHE_PURGE_KEY: 'secret-key',
				ALLOWED_ORIGINS: 'example.com',
			});
			expect(response.status).toBe(400);
		});

		it('rejects invalid url, non-http protocol, or foreign host with 400', async () => {
			const headers = { 'X-Purge-Key': 'secret-key' };

			const invalidUrl = new IncomingRequest(
				'https://fonts.example.com/purge-cache?url=not-a-url',
				{ method: 'POST', headers }
			);
			expect((await runFetch(invalidUrl, { CACHE_PURGE_KEY: 'secret-key' })).status).toBe(400);

			const badProto = new IncomingRequest(
				`https://fonts.example.com/purge-cache?url=${encodeURIComponent('javascript:alert(1)')}`,
				{ method: 'POST', headers }
			);
			expect((await runFetch(badProto, { CACHE_PURGE_KEY: 'secret-key' })).status).toBe(400);

			const foreignHost = new IncomingRequest(
				`https://fonts.example.com/purge-cache?url=${encodeURIComponent('https://evil.com/s/a.woff2')}`,
				{ method: 'POST', headers }
			);
			expect((await runFetch(foreignHost, { CACHE_PURGE_KEY: 'secret-key' })).status).toBe(400);
		});

		it('deletes a cached font binary entry', async () => {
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
			expect(purgeRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
			expect(await purgeRes.text()).toContain('Cache cleared for:');
		});

		it('returns not found for uncached URL and allows purging URLs matching PROXY_DOMAIN', async () => {
			const uncachedUrl = 'https://cdn.example.com/s/roboto/v30/not-cached.woff2';
			const purgeReq = new IncomingRequest(
				`https://fonts.example.com/purge-cache?url=${encodeURIComponent(uncachedUrl)}`,
				{ method: 'POST', headers: { 'X-Purge-Key': 'secret-key' } }
			);
			const purgeRes = await runFetch(purgeReq, {
				CACHE_PURGE_KEY: 'secret-key',
				PROXY_DOMAIN: 'cdn.example.com',
			});
			expect(purgeRes.status).toBe(200);
			expect(await purgeRes.text()).toContain('Cache entry not found for:');
		});

		it('deletes cached CSS entries across UA buckets', async () => {
			const cssUrl = 'https://fonts.example.com/css2?family=PurgeCss';
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=PurgeCss' })
				.reply(200, 'url(https://fonts.gstatic.com/s/a.woff2)');

			const fetchRes = await runFetch(
				new IncomingRequest(cssUrl, { headers: { 'User-Agent': 'Chrome/120' } })
			);
			expect(fetchRes.status).toBe(200);

			const purgeReq = new IncomingRequest(
				`https://fonts.example.com/purge-cache?url=${encodeURIComponent(cssUrl)}`,
				{ method: 'POST', headers: { Authorization: 'Bearer secret-key' } }
			);
			const purgeRes = await runFetch(purgeReq, { CACHE_PURGE_KEY: 'secret-key' });
			expect(purgeRes.status).toBe(200);
			expect(await purgeRes.text()).toContain('Cache cleared for:');

			// Subsequent fetch must hit upstream again
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=PurgeCss' })
				.reply(200, 'url(https://fonts.gstatic.com/s/b.woff2)');

			const refetched = await runFetch(
				new IncomingRequest(cssUrl, { headers: { 'User-Agent': 'Chrome/120' } })
			);
			expect(await refetched.text()).toContain('/s/b.woff2');
		});
	});

	describe('Proxying, CSS rewriting, privacy, and caching', () => {
		it('rewrites Google Fonts URLs, strips stale/sensitive headers, and avoids leaking Referer/Cookie/raw UA', async () => {
			const upstreamCss = `@font-face { src: url(https://fonts.gstatic.com/s/roboto/v30/abc.woff2) format('woff2'); }`;
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({
					path: '/css2?family=Roboto',
					headers: (headers) => {
						const lower = Object.fromEntries(
							Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
						);
						return (
							!('cookie' in lower) &&
							!('referer' in lower) &&
							!('accept-language' in lower) &&
							lower['user-agent'] !== 'CustomFingerprintUA Chrome/999'
						);
					},
				})
				.reply(200, upstreamCss, {
					headers: {
						'Content-Type': 'text/css',
						'Content-Encoding': 'gzip',
						'Content-Length': '12',
						ETag: '"stale-etag"',
						'X-Frame-Options': 'SAMEORIGIN',
						'X-XSS-Protection': '1; mode=block',
						'Set-Cookie': 'NID=secret',
					},
				});

			const request = new IncomingRequest('https://fonts.example.com/css2?family=Roboto', {
				headers: {
					'User-Agent': 'CustomFingerprintUA Chrome/999',
					Cookie: 'session=should-not-leak',
					Referer: 'https://private.site/secret-page',
					'Accept-Language': 'zh-CN,zh;q=0.9',
				},
			});

			const response = await runFetch(request, { PROXY_DOMAIN: 'https://cdn.example.com:8443/' });
			expect(response.status).toBe(200);
			expect(response.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
			expect(response.headers.get('Cache-Control')).toBe(
				'public, max-age=86400, stale-while-revalidate=604800'
			);
			expect(response.headers.get('Vary')).toContain('User-Agent');
			expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
			expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
			expect(response.headers.get('Content-Encoding')).toBeNull();
			expect(response.headers.get('Content-Length')).toBeNull();
			expect(response.headers.get('ETag')).toBeNull();
			expect(response.headers.get('X-Frame-Options')).toBeNull();
			expect(response.headers.get('X-XSS-Protection')).toBeNull();
			expect(response.headers.get('Set-Cookie')).toBeNull();

			const text = await response.text();
			expect(text).toContain('https://cdn.example.com:8443/s/roboto/v30/abc.woff2');
			expect(text).not.toContain('fonts.gstatic.com');
		});

		it('isolates CSS cache by UA bucket and collapses same-bucket versions', async () => {
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=Inter' })
				.reply(200, 'url(https://fonts.gstatic.com/s/inter.woff2)');

			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=Inter' })
				.reply(200, 'url(https://fonts.gstatic.com/s/inter.woff)');

			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=Inter' })
				.reply(200, 'url(https://fonts.gstatic.com/s/inter.ttf)');

			const resWoff2 = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=Inter', {
					headers: { 'User-Agent': 'Mozilla/5.0 Chrome/120.0' },
				})
			);
			expect(await resWoff2.text()).toContain('inter.woff2');

			// Different Chrome version should hit the same woff2 bucket cache without upstream fetch
			const resWoff2Cached = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=Inter', {
					headers: { 'User-Agent': 'Mozilla/5.0 Chrome/125.0' },
				})
			);
			expect(await resWoff2Cached.text()).toContain('inter.woff2');

			const resWoff = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=Inter', {
					headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 6.1; Trident/7.0; rv:11.0)' },
				})
			);
			expect(await resWoff.text()).toContain('inter.woff');

			const resTtf = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=Inter', {
					headers: { 'User-Agent': 'curl/8.0' },
				})
			);
			expect(await resTtf.text()).toContain('inter.ttf');
		});

		it('supports bare PROXY_DOMAIN without scheme and ignores whitespace-only ALLOWED_ORIGINS', async () => {
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=BareDomain' })
				.reply(200, 'url(https://fonts.gstatic.com/s/bare.woff2)');

			const res = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=BareDomain'),
				{ PROXY_DOMAIN: 'cdn.example.com', ALLOWED_ORIGINS: '   ' }
			);
			expect(res.status).toBe(200);
			expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
			expect(await res.text()).toContain('https://cdn.example.com/s/bare.woff2');
		});

		it('proxies /css (v1) and /icon paths to fonts.googleapis.com', async () => {
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css?family=Lato' })
				.reply(200, 'url(https://fonts.gstatic.com/s/lato.woff2)');
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/icon?family=Material+Icons' })
				.reply(200, 'url(https://fonts.gstatic.com/s/materialicons.woff2)');

			const resCss = await runFetch(
				new IncomingRequest('https://fonts.example.com/css?family=Lato')
			);
			expect(resCss.status).toBe(200);
			expect(await resCss.text()).toContain('https://fonts.example.com/s/lato.woff2');

			const resIcon = await runFetch(
				new IncomingRequest('https://fonts.example.com/icon?family=Material+Icons')
			);
			expect(resIcon.status).toBe(200);
			expect(await resIcon.text()).toContain('https://fonts.example.com/s/materialicons.woff2');
		});

		it('proxies font binary files with immutable caching and supports HEAD from cache and upstream', async () => {
			fetchMock
				.get('https://fonts.gstatic.com')
				.intercept({
					path: '/s/roboto/v30/font.woff2',
					headers: (headers) => {
						const lower = Object.fromEntries(
							Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
						);
						return !('user-agent' in lower) && !('referer' in lower);
					},
				})
				.reply(200, 'WOFF2_BINARY_DATA', {
					headers: { 'Content-Type': 'font/woff2' },
				});

			const req = new IncomingRequest('https://fonts.example.com/s/roboto/v30/font.woff2', {
				headers: { 'User-Agent': 'Chrome/120', Referer: 'https://site.test/' },
			});
			const res1 = await runFetch(req);
			expect(res1.status).toBe(200);
			expect(await res1.text()).toBe('WOFF2_BINARY_DATA');
			expect(res1.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
			expect(res1.headers.get('Access-Control-Allow-Origin')).toBe('*');

			// Second GET should be served from cache
			const res2 = await runFetch(req);
			expect(res2.status).toBe(200);
			expect(await res2.text()).toBe('WOFF2_BINARY_DATA');

			// HEAD should also be served from cache with empty body
			const headCached = await runFetch(
				new IncomingRequest('https://fonts.example.com/s/roboto/v30/font.woff2', {
					method: 'HEAD',
				})
			);
			expect(headCached.status).toBe(200);
			expect(await headCached.text()).toBe('');

			// Uncached HEAD on CSS should forward HEAD without crashing
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=HeadTest', method: 'HEAD' })
				.reply(200, '', { headers: { 'Content-Type': 'text/css' } });

			const headUncached = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=HeadTest', {
					method: 'HEAD',
				})
			);
			expect(headUncached.status).toBe(200);
			expect(headUncached.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
			expect(await headUncached.text()).toBe('');
		});

		it('returns upstream status code with no-store and CORS headers on Google error', async () => {
			fetchMock
				.get('https://fonts.googleapis.com')
				.intercept({ path: '/css2?family=NonExistent' })
				.reply(400, 'Bad Request');

			const res = await runFetch(
				new IncomingRequest('https://fonts.example.com/css2?family=NonExistent')
			);
			expect(res.status).toBe(400);
			expect(res.headers.get('Cache-Control')).toBe('no-store');
			expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
			expect(await res.text()).toBe('Proxy failed: Google returned 400');
		});

		it('returns 502 without leaking internal error details when upstream fetch throws', async () => {
			fetchMock
				.get('https://fonts.gstatic.com')
				.intercept({ path: '/s/broken.woff2' })
				.replyWithError(new Error('Sensitive internal network failure'));

			const res = await runFetch(
				new IncomingRequest('https://fonts.example.com/s/broken.woff2')
			);
			expect(res.status).toBe(502);
			expect(res.headers.get('Cache-Control')).toBe('no-store');
			const body = await res.text();
			expect(body).toBe('Upstream proxy error');
			expect(body).not.toContain('Sensitive internal');
		});
	});
});
