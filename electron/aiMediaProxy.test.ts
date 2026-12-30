import { registerAiMediaProxyIpc } from './aiMediaProxy';
import { handle } from './ipcGuard';
import { getMediaKeyForProvider } from './mediaKeyVault';

jest.mock('electron', () => ({ app: { getVersion: () => '1.2.3' } }));
jest.mock('./ipcGuard', () => ({ handle: jest.fn() }));
jest.mock('./mediaKeyVault', () => ({ getMediaKeyForProvider: jest.fn() }));

const fetchMock = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const keyLookup = jest.mocked(getMediaKeyForProvider);
const prompt = 'A ceramic planter';
const asset = 'https://assets.meshy.ai/model.glb?Expires=1';
const taskUrl = 'https://api.meshy.ai/openapi/v2/tasks/task-id';

function call3d(request: unknown) {
  const listener = jest.mocked(handle).mock.calls.find(([channel]) => channel === 'ai:3d')?.[1];
  if (!listener) throw new Error('3D IPC handler missing');
  return listener({} as Parameters<typeof listener>[0], request as never);
}

function json(body: unknown): Response {
  return { ok: true, json: async () => body } as Response;
}

const realFetch = globalThis.fetch;
const timeoutDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');

beforeAll(() => {
  globalThis.fetch = fetchMock;
  Object.defineProperty(AbortSignal, 'timeout', {
    configurable: true,
    value: () => new AbortController().signal,
  });
  registerAiMediaProxyIpc();
});

beforeEach(() => {
  keyLookup.mockReset().mockResolvedValue('mock-provider-key');
  fetchMock.mockReset();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  if (timeoutDescriptor) Object.defineProperty(AbortSignal, 'timeout', timeoutDescriptor);
  else Reflect.deleteProperty(AbortSignal, 'timeout');
});

it('submits a Meshy v2 task and imports the signed GLB without forwarding the key', async () => {
  fetchMock
    .mockResolvedValueOnce(json({ id: 'task-id' }))
    .mockResolvedValueOnce(json({ status: 'SUCCEEDED', output: { model_urls: { glb: asset } } }))
    .mockResolvedValueOnce({
      ok: true, headers: { get: () => 'model/gltf-binary' },
      arrayBuffer: async () => Uint8Array.of(103, 108, 84, 70).buffer,
    } as unknown as Response);

  await expect(call3d({ prompt: ` ${prompt} `, provider: 'meshy' })).resolves.toEqual({
    ok: true, base64: 'Z2xURg==', mime: 'model/gltf-binary', extension: 'glb',
  });
  expect(keyLookup).toHaveBeenCalledWith('meshy');
  expect(fetchMock).toHaveBeenNthCalledWith(1, 'https://api.meshy.ai/openapi/v2/text-to-3d', expect.objectContaining({
    method: 'POST',
    headers: { authorization: 'Bearer mock-provider-key', 'content-type': 'application/json', 'user-agent': 'premation/1.2.3' },
    redirect: 'error',
  }));
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
    prompt, ai_model: 'latest', should_texture: true, texture_model: 'meshy-7', target_formats: ['glb'],
  });
  expect(fetchMock).toHaveBeenNthCalledWith(2, taskUrl, expect.objectContaining({
    headers: { authorization: 'Bearer mock-provider-key', 'user-agent': 'premation/1.2.3' },
    redirect: 'error',
  }));
  expect(fetchMock).toHaveBeenNthCalledWith(3, asset, expect.objectContaining({
    headers: { 'user-agent': 'premation/1.2.3' }, redirect: 'error',
  }));
});

it('keeps polling a pending Meshy task without submitting it again', async () => {
  jest.useFakeTimers();
  try {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'task-id' }))
      .mockResolvedValueOnce(json({ status: 'PENDING' }))
      .mockResolvedValueOnce(json({ status: 'CANCELED' }));
    const result = call3d({ prompt, provider: 'meshy' });
    await jest.advanceTimersByTimeAsync(3000);
    await expect(result).resolves.toMatchObject({ ok: false, message: 'Meshy 3D task canceled.' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.slice(1).map(([url]) => url)).toEqual([taskUrl, taskUrl]);
  } finally {
    jest.useRealTimers();
  }
});

it('defaults to Tripo and rejects unknown providers without a network call', async () => {
  await expect(call3d({ prompt, provider: 'other' })).resolves.toMatchObject({ ok: false, code: 'bad_request' });
  expect(keyLookup).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  keyLookup.mockResolvedValue(null);
  await expect(call3d({ prompt })).resolves.toMatchObject({ ok: false, code: 'no_key' });
  expect(keyLookup).toHaveBeenCalledWith('tripo');
});

it('stops polling on Meshy task failure and returns the provider message', async () => {
  fetchMock
    .mockResolvedValueOnce(json({ id: 'task-id' }))
    .mockResolvedValueOnce(json({ status: 'FAILED', task_error: { message: 'Generation failed' } }));
  await expect(call3d({ prompt, provider: 'meshy' })).resolves.toEqual({
    ok: false, code: 'provider_error', message: 'Generation failed',
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('does not fetch a GLB from an unexpected origin', async () => {
  fetchMock
    .mockResolvedValueOnce(json({ id: 'task-id' }))
    .mockResolvedValueOnce(json({
      status: 'SUCCEEDED', output: { model_urls: { glb: 'https://example.com/model.glb' } },
    }));
  await expect(call3d({ prompt, provider: 'meshy' })).resolves.toMatchObject({ ok: false, code: 'provider_error' });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
