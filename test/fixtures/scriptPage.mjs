// Only the public page is synthetic. POSTs go to the test's local HTTP server.
import { Client } from 'undici';
import { Readable } from 'node:stream';

const request = Client.prototype.request;
Client.prototype.request = function (options, ...args) {
  if (options.method === 'GET' && options.path === '/record') {
    const html =
      process.env.TWO_PARAGRAPHS === '1'
        ? '<article><p>' +
          'first part '.repeat(8) +
          '</p><p>' +
          'second part '.repeat(8) +
          '</p></article>'
        : '<article>' + 'fixture needle '.repeat(12) + '</article>';
    return Promise.resolve({
      statusCode: 200,
      headers: {},
      body: Readable.from([Buffer.from(html)]),
    });
  }
  return request.call(this, options, ...args);
};

// Observe the real chunker before the script's independent accounting check.
if (process.env.TWO_PARAGRAPHS === '1') {
  const { pathToFileURL } = await import('node:url');
  const root = pathToFileURL(process.cwd() + '/dist/core/');
  const { semanticChunker } = await import(new URL('content/chunker.js', root));
  const { scope } = await import(new URL('security/budget.js', root));
  const chunk = semanticChunker.chunk.bind(semanticChunker);
  semanticChunker.chunk = (...args) => {
    const rows = chunk(...args);
    console.error('chunker returned ' + rows.length);
    const { budget } = scope();
    queueMicrotask(() => console.error('charged ' + budget.used.chunks + ' chunks'));
    return rows;
  };
}
