import { expect, test } from 'bun:test';
import { Gateway } from '../src/gateway';

test('catalog keeps text models with their native endpoints and skips groups and media', async () => {
  const seen: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      seen.push(req.headers.get('authorization') || '');
      return Response.json({
        data: [
          { id: 'vendor/chat', native_endpoints: ['/v1/messages'] },
          { id: 'group/smart' },
          { id: 'vendor/embed', native_endpoints: ['/v1/embeddings'] },
          { id: 'vendor/image', type: 'image_generation' },
          { id: 'bare' },
        ],
      });
    },
  });
  try {
    const { models } = await new Gateway(`http://127.0.0.1:${server.port}`, 'secret').catalog();
    expect(models.map((model) => model.id)).toEqual(['vendor/chat']);
    expect(models[0].nativeEndpoints).toEqual(['/v1/messages']);
    expect(seen).toEqual(['Bearer secret']);
  } finally {
    server.stop(true);
  }
});

test('redact hides the gateway key in errors', () => {
  expect(new Gateway('http://127.0.0.1:1', 'secret').redact(new Error('bad secret'))).toBe(
    'bad [redacted]',
  );
});
