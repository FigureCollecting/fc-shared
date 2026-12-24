/**
 * Where the shared client's requests go under Node: through the proxy the environment names, or
 * straight to the origin. The client sets no proxy option, so axios's own lookup decides, and an
 * axios release can change it without any type or interface changing.
 *
 * Everything runs on loopback. Origin and proxies count what reaches them, so a request that takes
 * the wrong way fails a test instead of being answered all the same.
 */
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { createApiClient, createSimpleApiClient } from '../../src/api/client';

const PROXY_VARIABLES = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap((name) => [
  name,
  name.toUpperCase(),
]);

interface StandIn {
  url: string;
  /** Request lines received, CONNECT included. */
  seen: string[];
  /** TCP connections accepted, so a TLS handshake that never becomes a request counts too. */
  connections: () => number;
  close: () => Promise<void>;
}

async function standIn(answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<StandIn> {
  const seen: string[] = [];
  let connections = 0;
  const server: Server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    answer(req, res);
  });
  server.on('connection', () => {
    connections += 1;
  });
  server.on('connect', (req, socket) => {
    seen.push(`${req.method} ${req.url}`);
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function answerAs(name: string) {
  return (_req: IncomingMessage, res: ServerResponse): void => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ answeredBy: name }));
  };
}

describe('where the shared client sends its requests', () => {
  const saved: Record<string, string | undefined> = {};
  let origin: StandIn;
  let proxy: StandIn;
  let otherProxy: StandIn;

  beforeEach(async () => {
    for (const name of PROXY_VARIABLES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    origin = await standIn((req, res) => {
      if (req.url === '/moved') {
        res.writeHead(302, { Location: `${origin.url}/landed` }).end();
        return;
      }
      answerAs('origin')(req, res);
    });
    proxy = await standIn((req, res) => {
      if (req.url === `${origin.url}/moved`) {
        res.writeHead(302, { Location: `${origin.url}/landed` }).end();
        return;
      }
      answerAs('proxy')(req, res);
    });
    otherProxy = await standIn(answerAs('otherProxy'));
  });

  afterEach(async () => {
    for (const name of PROXY_VARIABLES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await Promise.all([origin.close(), proxy.close(), otherProxy.close()]);
  });

  const client = (baseUrl = origin.url) =>
    createSimpleApiClient({ baseUrl, auth: { getToken: () => undefined } });

  it('goes straight to the origin when no proxy is named', async () => {
    const response = await client().get('/a');

    expect(response.data.answeredBy).toBe('origin');
    expect(proxy.connections()).toBe(0);
  });

  it.each(['http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'])(
    'sends a plain http request through the proxy in %s, and nothing to the origin',
    async (name) => {
      process.env[name] = proxy.url;

      const response = await client().get('/a');

      expect(response.data.answeredBy).toBe('proxy');
      expect(proxy.seen).toEqual([`GET ${origin.url}/a`]);
      expect(origin.connections()).toBe(0);
    },
  );

  it('sends the refreshing client through the proxy as well', async () => {
    process.env.http_proxy = proxy.url;
    const api = createApiClient({
      baseUrl: origin.url,
      auth: {
        getToken: () => undefined,
        getRefreshToken: () => undefined,
        updateTokens: jest.fn(),
        recordActivity: jest.fn(),
        logout: jest.fn(),
        onAuthFailure: jest.fn(),
      },
    });

    const response = await api.get('/a');

    expect(response.data.answeredBy).toBe('proxy');
    expect(origin.connections()).toBe(0);
  });

  it.each(['https_proxy', 'HTTPS_PROXY'])(
    'opens a tunnel through the proxy in %s for https, and never dials the origin when it is refused',
    async (name) => {
      process.env[name] = proxy.url;
      const target = origin.url.replace('http://', '');

      await expect(client(`https://${target}`).get('/a')).rejects.toThrow();

      expect(proxy.seen).toEqual([`CONNECT ${target}`]);
      expect(origin.connections()).toBe(0);
    },
  );

  it('prefers the lower-case variable, and the scheme variable over all_proxy', async () => {
    process.env.http_proxy = proxy.url;
    process.env.HTTP_PROXY = otherProxy.url;
    process.env.all_proxy = otherProxy.url;

    await client().get('/a');

    expect(proxy.seen).toHaveLength(1);
    expect(otherProxy.connections()).toBe(0);
  });

  it('fails when the proxy is down instead of going straight to the origin', async () => {
    process.env.http_proxy = proxy.url;
    await proxy.close();

    await expect(client().get('/a')).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    expect(origin.connections()).toBe(0);
  });

  it('sends every hop of a redirect through the proxy', async () => {
    process.env.http_proxy = proxy.url;

    const response = await client().get('/moved');

    expect(response.data.answeredBy).toBe('proxy');
    expect(proxy.seen).toEqual([`GET ${origin.url}/moved`, `GET ${origin.url}/landed`]);
    expect(origin.connections()).toBe(0);
  });

  it.each([
    ['no_proxy', () => '127.0.0.1'],
    ['NO_PROXY', () => 'other.test, 127.0.0.1'],
    ['no_proxy', () => '*'],
    ['no_proxy', () => origin.url.replace('http://', '')],
    ['no_proxy', () => '127.0.0.0/8'],
  ])('goes straight to an origin that %s excludes (case %#)', async (name, value) => {
    process.env.http_proxy = proxy.url;
    process.env[name] = value();

    const response = await client().get('/a');

    expect(response.data.answeredBy).toBe('origin');
    expect(proxy.connections()).toBe(0);
  });

  it.each(['other.test', '127.0.0.1:1', '10.0.0.0/8'])(
    'still uses the proxy when no_proxy names something else (%s)',
    async (value) => {
      process.env.http_proxy = proxy.url;
      process.env.no_proxy = value;

      const response = await client().get('/a');

      expect(response.data.answeredBy).toBe('proxy');
      expect(origin.connections()).toBe(0);
    },
  );
});

describe('a base URL made only of slashes (GHSA-26pv-57r2-4g6r)', () => {
  const PAGE = 'https://app.test/figures';

  it.each([
    ['a backslash', '\\other.test/a'],
    ['a tab and a slash', '\t/other.test/a'],
    ['a newline and a slash', '\n/other.test/a'],
  ])('keeps a path that starts with %s on the page origin', (_label, url) => {
    const api = createSimpleApiClient({ baseUrl: '/', auth: { getToken: () => undefined } });

    // What a browser does with the URL axios hands it.
    expect(new URL(api.getUri({ url }), PAGE).origin).toBe('https://app.test');
  });

  it('leaves an ordinary path under such a base unchanged', () => {
    const api = createSimpleApiClient({ baseUrl: '/', auth: { getToken: () => undefined } });

    expect(api.getUri({ url: '/figures/1' })).toBe('/figures/1');
  });
});
