// Only the public page is synthetic. POSTs go to the test's local HTTP server.
import { Client } from 'undici';
import { Readable } from 'node:stream';

const request = Client.prototype.request;
Client.prototype.request = function (options, ...args) {
  if (options.method === 'GET' && options.path === '/record') {
    const html = '<article>' + 'fixture needle '.repeat(12) + '</article>';
    return Promise.resolve({
      statusCode: 200,
      headers: {},
      body: Readable.from([Buffer.from(html)]),
    });
  }
  return request.call(this, options, ...args);
};
