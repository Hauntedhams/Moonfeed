const test = require('node:test');
const assert = require('node:assert/strict');
const createReader = require('./xFeedReader');

test('no feed credentials leave the poller off', () => {
  assert.equal(createReader({ X_FEED_BLIPBIRD_KEY: ' ' }), null);
});

test('the dedicated key opts in and prices raw results before the feed deduplicates', async t => {
  const read = createReader({ X_FEED_BLIPBIRD_KEY: ' fresh ', TWITTERAPI_IO_KEY: 'old' });
  const upstream = t.mock.method(global, 'fetch', async () => Response.json({
    tweets: [{ id: '1' }, { id: '1' }], has_next_page: true, next_cursor: 'next'
  }));
  const page = await read('(from:example) since_time:123', 'a+b');
  const [url, options] = upstream.mock.calls[0].arguments;
  assert.equal(new URL(url).origin, 'https://api.blipbird.com');
  assert.equal(new URL(url).searchParams.get('cursor'), 'a+b');
  assert.equal(options.headers['X-API-Key'], 'fresh');
  assert.equal(options.redirect, 'error');
  assert.equal(page.costUsd, 0.0006);
  assert.equal(page.next, 'next');
});

test('two successful empty pages count separately without inventing posts', async t => {
  t.mock.method(global, 'fetch', async () => Response.json({ tweets: [] }));
  const read = createReader({ X_FEED_BLIPBIRD_KEY: 'fresh' });
  const first = await read('query');
  const second = await read('query', 'cursor');
  assert.deepEqual(first.tweets, []);
  assert.equal(first.costUsd + second.costUsd, 0.0006);
  assert.equal((await createReader({ TWITTERAPI_IO_KEY: 'legacy' })('query')).costUsd, 0.00015);
});

test('legacy key stays on its own origin and a 410 is not retried', async t => {
  const upstream = t.mock.method(global, 'fetch', async () => new Response('', { status: 410 }));
  await assert.rejects(createReader({ TWITTERAPI_IO_KEY: 'old' })('query'), { status: 410 });
  assert.equal(upstream.mock.callCount(), 1);
  const [url, options] = upstream.mock.calls[0].arguments;
  assert.equal(new URL(url).host, 'api.twitterapi.io');
  assert.equal(options.headers['X-API-Key'], 'old');
});

test('a provider error cannot masquerade as a quiet feed', async t => {
  t.mock.method(global, 'fetch', async () => Response.json({ status: 'error' }));
  await assert.rejects(createReader({ X_FEED_BLIPBIRD_KEY: 'fresh' })('query'), /invalid search page/);
});
