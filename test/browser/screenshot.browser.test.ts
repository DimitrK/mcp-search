import { probeBrowser } from '../../src/core/security/capabilities';
import * as addresses from '../../src/core/security/publicHttpUrl';
import { chromium, type Browser } from 'playwright';
import pino from 'pino';
import { createServer } from 'node:http';
import { handleScreenshot } from '../../src/handlers/screenshot';
import * as documents from '../../src/core/vector/store/documents';
import * as chunks from '../../src/core/vector/store/chunks';
import { EmbeddingIntegrationService } from '../../src/core/vector/embeddingIntegrationService';

const browserDescribe = process.env.SCREENSHOT_BROWSER_TEST === '1' ? describe : describe.skip;
const logger = pino({ level: 'silent' });
const hackerNewsCsp =
  "default-src 'self'; script-src 'self' 'unsafe-inline' https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/ https://cdnjs.cloudflare.com/; " +
  "frame-src 'self' https://www.google.com/recaptcha/; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' https://account.ycombinator.com; frame-ancestors 'self'";
let acceptCount = 0;
let rejectCount = 0;

function html(body: string, script = ''): string {
  return `<!doctype html><html><head><style>body{margin:0;background:#f0f0f0}</style></head><body>${body}<script>${script}</script></body></html>`;
}
const markerStyle = 'position:absolute;left:128px;top:128px;width:80px;height:80px';
const fixtures: Record<string, string> = {
  css: html(`<div style="${markerStyle};background:rgb(220,50,80)"></div>`),
  svg: html(
    `<svg style="${markerStyle}" viewBox="0 0 80 80"><rect width="80" height="80" fill="rgb(220,50,80)"/></svg>`
  ),
  canvas: html(
    `<canvas id="mark" width="80" height="80" style="${markerStyle}"></canvas>`,
    `const c=document.getElementById('mark').getContext('2d');c.fillStyle='rgb(220,50,80)';c.fillRect(0,0,80,80);`
  ),
  webgl: html(
    `<canvas id="mark" width="80" height="80" style="${markerStyle}"></canvas>`,
    `const gl=document.getElementById('mark').getContext('webgl',{preserveDrawingBuffer:true});if(gl){gl.clearColor(220/255,50/255,80/255,1);gl.clear(gl.COLOR_BUFFER_BIT)}`
  ),
  delayed: html(
    `<canvas id="mark" width="80" height="80" style="${markerStyle}"></canvas>`,
    `setTimeout(()=>{const c=document.getElementById('mark').getContext('2d');c.fillStyle='rgb(220,50,80)';c.fillRect(0,0,80,80)},500)`
  ),
  article: html(
    `<article style="padding:20px;min-height:760px;background:repeating-linear-gradient(45deg,#2864a5 0 40px,#e6a456 40px 80px)"><h1>Article title</h1>${'<p style="font-size:24px;color:#151515;background:#eee">A detailed article paragraph with readable text.</p>'.repeat(12)}</article>`
  ),
  full: html(
    `<div style="height:6000px;position:relative;background:#efefef"><div style="position:absolute;top:3800px;left:50px;width:80px;height:80px;background:rgb(220,50,80)"></div><div style="position:absolute;top:4200px;left:50px;width:80px;height:80px;background:rgb(30,200,40)"></div></div>`
  ),
  noisy: html(
    `<canvas id="noise" width="1920" height="1200" style="width:100%;height:100%"></canvas>`,
    `const c=document.getElementById('noise').getContext('2d');const image=c.createImageData(1920,1200);for(let i=0;i<image.data.length;i+=4){image.data[i]=Math.random()*255;image.data[i+1]=Math.random()*255;image.data[i+2]=Math.random()*255;image.data[i+3]=255}c.putImageData(image,0,0)`
  ),
  consent: html(
    `<main style="padding:80px;background:#2864a5;color:white;height:800px">Readable article</main><div class="cookie-banner" style="position:fixed;inset:0;background:#fff"><p>Cookie consent</p><button onclick="fetch('/accept')">Accept all</button></div>`
  ),
  consentReject: html(
    `<main style="padding:80px;background:#2864a5;color:white;height:800px">Readable article</main><div class="cookie-banner" style="position:fixed;inset:0;background:#fff"><p>Cookie consent</p><button onclick="fetch('/accept')">Accept all</button><button onclick="fetch('/reject')">Reject all</button></div>`
  ),
  uniform: html('<div style="height:800px;background:white"></div>'),
  hidden: html('<main hidden>Hidden content</main>'),
  content: html(
    `<main style="position:absolute;left:20px;top:20px;width:300px;height:300px;background:#ccc"><img width="80" height="80" style="position:absolute;left:100px;top:100px" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='80'%3E%3Crect width='80' height='80' fill='rgb(220,50,80)'/%3E%3C/svg%3E"></main>`
  ),
  private: html('<div>Public page</div><img src="http://10.0.0.1/private.png">'),
  websocket: html('<div>Public page</div>', `new WebSocket('ws://10.0.0.1/feed')`),
  hash: html(
    '<div id="status"></div>',
    `document.getElementById('status').textContent=location.hash`
  ),
};

type Result = Awaited<ReturnType<typeof handleScreenshot>>;
function success(result: Result) {
  expect('isError' in result).toBe(false);
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  expect(result.content[0].type).toBe('text');
  const image = result.content[1];
  expect(image?.type).toBe('image');
  if (!image || image.type !== 'image') throw new Error('Missing image');
  expect(image.mimeType).toBe('image/jpeg');
  const metadata = JSON.parse(result.content[0].text).payload as {
    url: string;
    requestedUrl?: string;
    capture: string;
    width: number;
    height: number;
    bytes: number;
    truncated: boolean;
    downscaled?: boolean;
    warnings: string[];
  };
  expect(Buffer.from(image.data, 'base64').length).toBe(metadata.bytes);
  return { metadata, data: image.data };
}

browserDescribe('screenshot browser lane', () => {
  let decoder: Browser;
  let decoderPage: Awaited<ReturnType<Browser['newPage']>>;
  let fixtureServer: ReturnType<typeof createServer>;
  let fixtureBase: string;
  beforeAll(async () => {
    fixtureServer = createServer((request, response) => {
      const path = request.url?.split('?')[0] ?? '/';
      if (path === '/accept') {
        acceptCount++;
        response.writeHead(204);
        response.end();
      } else if (path === '/reject') {
        rejectCount++;
        response.writeHead(204);
        response.end();
      } else if (path === '/redirect' || path === '/redirect-public') {
        response.writeHead(302, { location: '/css' });
        response.end();
      } else if (path === '/redirect-private' || path === '/image-redirect') {
        response.writeHead(302, { location: 'http://10.0.0.1/private' });
        response.end();
      } else if (path === '/page') {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(html('<img src="/image-redirect">'));
      } else if (path === '/strict-csp') {
        response.writeHead(200, {
          'content-type': 'text/html',
          'content-security-policy': hackerNewsCsp,
        });
        response.end(fixtures.css);
      } else {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(fixtures[path.slice(1)] ?? fixtures.css);
      }
    });
    await new Promise<void>(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
    fixtureBase = `http://127.0.0.1:${(fixtureServer.address() as { port: number }).port}`;
    const validate = addresses.assertPublicHttpUrl;
    jest
      .spyOn(addresses, 'assertPublicHttpUrl')
      .mockImplementation(value =>
        new URL(value).origin === fixtureBase ? value : validate(value)
      );
    await probeBrowser();
    decoder = await chromium.launch({ headless: true, chromiumSandbox: true });
    decoderPage = await decoder.newPage();
  });
  afterAll(async () => {
    await decoder?.close();
    await new Promise<void>(resolve => fixtureServer?.close(() => resolve()));
  });

  async function decode(data: string, x?: number, y?: number, size = 32) {
    return decoderPage.evaluate(
      async ({ data, x, y, size }) => {
        const image = new Image();
        image.src = `data:image/jpeg;base64,${data}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, image.width, image.height).data;
        let matched = 0,
          green = 0,
          sum = 0,
          squared = 0,
          black = 0,
          white = 0,
          count = 0;
        const left = x ?? 0,
          top = y ?? 0;
        const right = x === undefined ? image.width : Math.min(image.width, left + size);
        const bottom = y === undefined ? image.height : Math.min(image.height, top + size);
        for (let py = top; py < bottom; py++)
          for (let px = left; px < right; px++) {
            const i = (py * image.width + px) * 4;
            if (
              Math.abs(pixels[i] - 220) <= 20 &&
              Math.abs(pixels[i + 1] - 50) <= 20 &&
              Math.abs(pixels[i + 2] - 80) <= 20
            )
              matched++;
            if (
              Math.abs(pixels[i] - 30) <= 20 &&
              Math.abs(pixels[i + 1] - 200) <= 20 &&
              Math.abs(pixels[i + 2] - 40) <= 20
            )
              green++;
            const lum = pixels[i] * 0.2126 + pixels[i + 1] * 0.7152 + pixels[i + 2] * 0.0722;
            sum += lum;
            squared += lum * lum;
            count++;
            if (lum < 15) black++;
            if (lum > 240) white++;
          }
        return {
          width: image.width,
          height: image.height,
          match: matched / count,
          green: green / count,
          stddev: Math.sqrt(Math.max(0, squared / count - (sum / count) ** 2)),
          black: black / count,
          white: white / count,
        };
      },
      { data, x, y, size }
    );
  }

  const capture = (name: string, extra: Record<string, unknown> = {}) =>
    handleScreenshot({ url: `${fixtureBase}/${name}`, ...extra }, logger);

  it('returns text then a 1280x800 JPEG with matching metadata and structuredContent', async () => {
    const { metadata, data } = success(await capture('css'));
    const pixels = await decode(data);
    expect([metadata.width, metadata.height]).toEqual([1280, 800]);
    expect([pixels.width, pixels.height]).toEqual([metadata.width, metadata.height]);
    expect(metadata.url).toBe(`${fixtureBase}/css`);
    expect(metadata.requestedUrl).toBeUndefined();
  });

  it('captures visible pixels when the page CSP blocks data URL images', async () => {
    const { metadata, data } = success(await capture('strict-csp'));
    const sample = await decode(data, 152, 152);
    expect([sample.width, sample.height]).toEqual([1280, 800]);
    expect([metadata.width, metadata.height]).toEqual([sample.width, sample.height]);
    expect(sample.match).toBeGreaterThanOrEqual(0.95);
    expect(metadata.warnings).toEqual([]);
  });

  it('reports the final URL and original URL after a redirect', async () => {
    const { metadata } = success(await capture('redirect'));
    expect(metadata.url).toBe(`${fixtureBase}/css`);
    expect(metadata.requestedUrl).toBe(`${fixtureBase}/redirect`);
    const withFragment = success(
      await capture('redirect', { url: `${fixtureBase}/redirect#/route` })
    );
    expect(withFragment.metadata.url).toBe(`${fixtureBase}/css#/route`);
    expect(withFragment.metadata.requestedUrl).toBe(`${fixtureBase}/redirect#/route`);
  });

  it.each(['css', 'svg', 'canvas', 'webgl'])('renders the %s marker', async name => {
    const { data } = success(await capture(name));
    const sample = await decode(data, 152, 152);
    expect(sample.match).toBeGreaterThanOrEqual(0.95);
  });

  it('renders a varied article and a delayed canvas', async () => {
    const article = await decode(success(await capture('article')).data);
    expect(article.stddev).toBeGreaterThan(25);
    expect(article.black).toBeLessThan(0.95);
    expect(article.white).toBeLessThan(0.95);
    expect(
      (await decode(success(await capture('delayed')).data, 152, 152)).match
    ).toBeGreaterThanOrEqual(0.95);
  });

  it('clamps a full page at 4000 CSS px', async () => {
    const { metadata, data } = success(await capture('full', { capture: 'fullPage' }));
    expect(metadata.truncated).toBe(true);
    const image = await decode(data);
    expect([metadata.width, metadata.height]).toEqual([image.width, image.height]);
    const scale = image.height / 4000;
    expect(
      (
        await decode(
          data,
          Math.floor(74 * scale),
          Math.floor(3824 * scale),
          Math.max(8, Math.floor(24 * scale))
        )
      ).match
    ).toBeGreaterThan(0.8);
    expect(image.green).toBe(0);
  });

  it('bounds noisy output and reports downscaling', async () => {
    const { metadata, data } = success(
      await capture('noisy', { width: 1920, height: 1200, quality: 90 })
    );
    const image = await decode(data);
    expect([metadata.width, metadata.height]).toEqual([image.width, image.height]);
    expect(data.length).toBeLessThanOrEqual(1_500_000);
    expect(metadata.downscaled).toBe(true);
    expect(metadata.warnings).toContain('downscaled');
    expect(image.width * image.height).toBeLessThanOrEqual(1_150_000);
    expect(Math.max(image.width, image.height)).toBeLessThanOrEqual(1568);
    expect(Math.abs(image.width / image.height / (1920 / 1200) - 1)).toBeLessThan(0.01);
  });

  it('hides an ambiguous consent banner without accepting', async () => {
    acceptCount = 0;
    rejectCount = 0;
    const { metadata, data } = success(await capture('consent'));
    expect(acceptCount).toBe(0);
    expect(metadata.warnings).toContain('consent_overlay_hidden');
    const image = await decode(data);
    expect(image.stddev).toBeGreaterThan(0);
    success(await capture('consentReject'));
    expect(acceptCount).toBe(0);
    expect(rejectCount).toBe(1);
  });

  it('blocks initial and subresource private addresses with no image', async () => {
    const initial = await handleScreenshot({ url: 'http://127.0.0.1:8080/' }, logger);
    expect('isError' in initial && initial.isError).toBe(true);
    expect(JSON.parse(initial.content[0].text).error.code).toBe('blocked_address');
    expect(initial.content).toHaveLength(1);
    const subresource = await capture('private');
    expect('isError' in subresource && subresource.isError).toBe(true);
    expect(JSON.parse(subresource.content[0].text).error.code).toBe('blocked_address');
    expect(subresource.content).toHaveLength(1);
    const websocket = await capture('websocket');
    expect(JSON.parse(websocket.content[0].text).error.code).toBe('blocked_address');
    expect(websocket.content).toHaveLength(1);
  });

  it('follows public HTTP redirects and blocks private redirects and subresources', async () => {
    const publicRedirect = success(await capture('redirect-public'));
    expect(publicRedirect.metadata.url).toBe(`${fixtureBase}/css`);
    expect(publicRedirect.metadata.requestedUrl).toBe(`${fixtureBase}/redirect-public`);
    for (const path of ['redirect-private', 'page']) {
      const result = await capture(path);
      expect(JSON.parse(result.content[0].text).error.code).toBe('blocked_address');
      expect(result.content).toHaveLength(1);
    }
  });

  it('preserves fragments, marks uniform frames and captures content before cleanup', async () => {
    const hash = success(await capture('hash', { url: `${fixtureBase}/hash#/route` }));
    expect(hash.metadata.url).toBe(`${fixtureBase}/hash#/route`);
    const blank = success(await capture('uniform'));
    expect(blank.metadata.warnings).toContain('possibly_blank');
    const content = success(await capture('content', { capture: 'content' }));
    expect(content.metadata.width).toBeLessThanOrEqual(1280);
    expect(content.metadata.height).toBeLessThanOrEqual(800);
    const image = await decode(content.data);
    expect(
      (
        await decode(
          content.data,
          Math.floor(image.width * 0.38),
          Math.floor(image.height * 0.38),
          20
        )
      ).match
    ).toBeGreaterThan(0.8);
  });

  it('maps a missing browser or uncapturable content to browser_failed without an image', async () => {
    const launch = jest
      .spyOn(chromium, 'launch')
      .mockRejectedValueOnce(new Error('Chromium executable not found'));
    const missingBrowser = await handleScreenshot({ url: `${fixtureBase}/css` }, logger);
    launch.mockRestore();
    const hiddenContent = await capture('hidden', { capture: 'content' });
    for (const result of [missingBrowser, hiddenContent]) {
      expect('isError' in result && result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).error.code).toBe('browser_failed');
      expect(result.content).toHaveLength(1);
    }
  });

  it('does not write documents, chunks or embeddings on a default call', async () => {
    const documentWrite = jest.spyOn(documents, 'upsertDocument');
    const chunkWrite = jest.spyOn(chunks, 'upsertChunks');
    const chunkReplace = jest.spyOn(chunks, 'replaceChunksForUrl');
    const embedWrite = jest.spyOn(EmbeddingIntegrationService.prototype, 'storeWithEmbeddings');
    try {
      success(await capture('css'));
      expect(documentWrite).not.toHaveBeenCalled();
      expect(chunkWrite).not.toHaveBeenCalled();
      expect(chunkReplace).not.toHaveBeenCalled();
      expect(embedWrite).not.toHaveBeenCalled();
    } finally {
      documentWrite.mockRestore();
      chunkWrite.mockRestore();
      chunkReplace.mockRestore();
      embedWrite.mockRestore();
    }
  });
});
