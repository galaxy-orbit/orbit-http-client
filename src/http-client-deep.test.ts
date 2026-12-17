import { describe, test, expect, afterEach } from 'bun:test';
import { HttpClient, HttpError } from './http-client';
import { HttpClientModule, HTTP_CLIENT, HTTP_CLIENT_OPTIONS } from './http-client.module';
import type { HttpResponse } from './http-client';

const originalFetch = globalThis.fetch;

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  (globalThis as any).fetch = async (url: string, init: RequestInit) => handler(url, init);
}

describe('HttpClient — methods, bodies, headers, errors', () => {
  afterEach(() => {
    (globalThis as any).fetch = originalFetch;
  });

  test('post/put/patch/delete use the right verbs and serialize bodies', async () => {
    const calls: Array<{ url: string; method: string; body?: any; headers: any }> = [];
    mockFetch((url, init) => {
      calls.push({ url, method: init.method!, body: init.body, headers: init.headers });
      return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
    });
    const client = new HttpClient({ baseUrl: 'https://api.test/', defaultHeaders: { 'X-App': 'orbit' } });
    await client.post('/p', { a: 1 });
    await client.put('/u', { b: 2 });
    await client.patch('/pa', { c: 3 });
    await client.delete('/d');
    expect(calls.map((c) => c.method)).toEqual(['POST', 'PUT', 'PATCH', 'DELETE']);
    expect(calls[0].url).toBe('https://api.test/p');
    expect(calls[0].body).toBe(JSON.stringify({ a: 1 }));
    expect(calls[0].headers['X-App']).toBe('orbit');
    expect(calls[0].headers['Content-Type']).toBe('application/json');
    expect(calls[3].body).toBeUndefined();
  });

  test('raw bodies: string, FormData, ArrayBuffer are passed through untouched', async () => {
    const bodies: any[] = [];
    mockFetch((_url, init) => {
      bodies.push(init.body);
      return new Response('ok');
    });
    const client = new HttpClient();
    await client.post('/text', 'plain');
    const form = new FormData();
    form.set('field', 'value');
    await client.post('/form', form);
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    await client.post('/bin', buffer);
    expect(bodies[0]).toBe('plain');
    expect(bodies[1]).toBe(form);
    expect(bodies[2]).toBe(buffer);
  });

  test('non-JSON responses return text data', async () => {
    mockFetch(() => new Response('plain body', { status: 200, headers: { 'Content-Type': 'text/plain' } }));
    const client = new HttpClient();
    const res = await client.get('/text');
    expect(res.data).toBe('plain body');
  });

  test('query params append with ? or & and skip undefined values', async () => {
    const urls: string[] = [];
    mockFetch((url) => { urls.push(url); return new Response('ok'); });
    const client = new HttpClient({ baseUrl: 'https://api.test' });
    await client.get('/items?existing=1', { query: { page: 2, flag: true, skip: undefined } });
    expect(urls[0]).toBe('https://api.test/items?existing=1&page=2&flag=true');
    await client.get('/all-undefined', { query: { a: undefined } });
    expect(urls[1]).toBe('https://api.test/all-undefined');
  });

  test('per-request options override client defaults (retries, timeout, headers)', async () => {
    let calls = 0;
    mockFetch((_url, init) => {
      calls++;
      if (calls === 1) return new Response('err', { status: 500 });
      return new Response(JSON.stringify({ headers: init.headers }), { headers: { 'Content-Type': 'application/json' } });
    });
    const client = new HttpClient({ retries: 0, defaultHeaders: { 'X-Default': '1' } });
    const res = await client.get('/override', { retries: 1, retryDelayMs: 1, headers: { 'X-Request': '2' } });
    expect(calls).toBe(2);
    expect(res.data.headers['X-Default']).toBe('1');
    expect(res.data.headers['X-Request']).toBe('2');
  });

  test('retry exhaustion surfaces the last HttpError and non-429 4xx are not retried', async () => {
    let calls = 0;
    mockFetch(() => { calls++; return new Response('nope', { status: 503 }); });
    const client = new HttpClient({ retries: 2, retryDelayMs: 1 });
    const err = await client.get('/down').catch((e) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(503);
    expect(calls).toBe(3);
    expect(err.name).toBe('HttpError');
    expect(err.message).toBe('Request failed with status 503');

    calls = 0;
    mockFetch(() => { calls++; return new Response('bad', { status: 401 }); });
    await expect(client.get('/unauth')).rejects.toThrow('401');
    expect(calls).toBe(1);
  });

  test('network errors are retried and surfaced', async () => {
    let calls = 0;
    mockFetch(() => { calls++; throw new Error('ECONNRESET'); });
    const client = new HttpClient({ retries: 1, retryDelayMs: 1 });
    await expect(client.get('/flaky')).rejects.toThrow('ECONNRESET');
    expect(calls).toBe(2);
  });

  test('caller-provided AbortSignal disables internal timeout and is honored', async () => {
    let abortedSignalUsed: AbortSignal | undefined;
    mockFetch(async (_url, init) => {
      abortedSignalUsed = init.signal as AbortSignal;
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    });
    const controller = new AbortController();
    const client = new HttpClient({ timeoutMs: 10000 });
    await client.get('/signal', { signal: controller.signal });
    expect(abortedSignalUsed).toBe(controller.signal);
  });

  test('async request and response interceptors run in order', async () => {
    const order: string[] = [];
    mockFetch((url) => {
      order.push('fetch:' + url);
      return new Response(JSON.stringify({ value: 1 }), { headers: { 'Content-Type': 'application/json' } });
    });
    const client = new HttpClient();
    client.addRequestInterceptor(async (url, init) => {
      order.push('req1');
      return { url: url + '?a=1', init };
    });
    client.addRequestInterceptor(async (url, init) => {
      order.push('req2');
      return { url: url + '&b=2', init };
    });
    client.addResponseInterceptor(async (res) => {
      order.push('res1');
      return { ...res, data: { ...res.data, extra: true } };
    });
    client.addResponseInterceptor((res) => {
      order.push('res2');
      return res;
    });
    const res = await client.get('/intercepted');
    expect(order).toEqual(['req1', 'req2', 'fetch:/intercepted?a=1&b=2', 'res1', 'res2']);
    expect(res.data).toEqual({ value: 1, extra: true });
  });
});

describe('HttpClientModule wiring', () => {
  test('forRoot registers options, client factory, and aliases', () => {
    const dyn = HttpClientModule.forRoot({ baseUrl: 'https://mod.test', retries: 2 });
    expect(dyn.global).toBe(true);
    const tokens = dyn.providers!.map((p: any) => (typeof p === 'function' ? p : p.provide));
    expect(tokens).toContain(HTTP_CLIENT_OPTIONS);
    expect(tokens).toContain(HTTP_CLIENT);
    expect(tokens).toContain(HttpClient);
    expect(dyn.exports).toEqual([HTTP_CLIENT, HttpClient, HTTP_CLIENT_OPTIONS]);

    const factory = (dyn.providers!.find((p: any) => (p as any).provide === HTTP_CLIENT) as any).useFactory;
    const client = factory({ baseUrl: 'https://mod.test' });
    expect(client).toBeInstanceOf(HttpClient);
    expect((client as any).baseUrl).toBe('https://mod.test');
    expect((client as any).retries).toBe(0);

    const options = (dyn.providers!.find((p: any) => (p as any).provide === HTTP_CLIENT_OPTIONS) as any).useValue;
    expect(options).toEqual({ baseUrl: 'https://mod.test', retries: 2 });
  });

  test('forRoot defaults to empty options', () => {
    const dyn = HttpClientModule.forRoot();
    const options = (dyn.providers!.find((p: any) => (p as any).provide === HTTP_CLIENT_OPTIONS) as any).useValue;
    expect(options).toEqual({});
  });

  test('forRootAsync resolves options through an async factory', async () => {
    const dyn = HttpClientModule.forRootAsync({
      inject: ['CONFIG'],
      useFactory: async (config: any) => ({ baseUrl: config.baseUrl, timeoutMs: 1234 }),
    });
    expect(dyn.global).toBe(true);
    const optionsProvider = dyn.providers!.find((p: any) => (p as any).provide === HTTP_CLIENT_OPTIONS) as any;
    expect(optionsProvider.inject).toEqual(['CONFIG']);
    const options = await optionsProvider.useFactory({ baseUrl: 'https://async.test' });
    expect(options).toEqual({ baseUrl: 'https://async.test', timeoutMs: 1234 });
    const factory = (dyn.providers!.find((p: any) => (p as any).provide === HTTP_CLIENT) as any).useFactory;
    const client = factory(options);
    expect(client).toBeInstanceOf(HttpClient);
    expect((client as any).baseUrl).toBe('https://async.test');
    expect((client as any).timeoutMs).toBe(1234);
  });

  test('forRootAsync defaults inject to empty array', () => {
    const dyn = HttpClientModule.forRootAsync({ useFactory: () => ({}) });
    const optionsProvider = dyn.providers!.find((p: any) => (p as any).provide === HTTP_CLIENT_OPTIONS) as any;
    expect(optionsProvider.inject).toEqual([]);
  });
});
