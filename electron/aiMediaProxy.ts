/**
 * Media generation for the local edition — video, speech, and 3D models.
 *
 * Same SSRF rules as `aiProxy`: fixed endpoint allowlists, provider id only,
 * keys never cross to the renderer.
 */

import { app } from 'electron';
import { handle } from './ipcGuard';
import { getMediaKeyForProvider } from './mediaKeyVault';
import { falQueueUrl, falVideoRequest, type FalAspect } from './falVideoModels';

/** Complete URLs — never built from renderer input. */
const ENDPOINTS = {
  // Video models are a table of their own (falVideoModels.ts): one URL per allowlisted model.
  elevenlabs: {
    tts: 'https://api.elevenlabs.io/v1/text-to-speech',
  },
  tripo: {
    task: 'https://api.tripo3d.ai/v2/openapi/task',
  },
  meshy: {
    create: 'https://api.meshy.ai/openapi/v2/text-to-3d',
    task: 'https://api.meshy.ai/openapi/v2/tasks',
    assets: 'https://assets.meshy.ai',
  },
} as const;

const DEFAULT_VOICE = '21m00Tcm4TlvDq8ikWAM'; // Rachel — ElevenLabs default

export type MediaResult =
  | { ok: true; base64: string; mime: string; extension: string }
  | { ok: false; code: string; message: string };

function codeForStatus(status: number): string {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status >= 500) return 'overloaded';
  return 'provider_error';
}

async function fetchBytes(url: string, init?: RequestInit): Promise<{ ok: true; bytes: Uint8Array; mime: string } | { ok: false; code: string; message: string }> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error' });
  } catch {
    return { ok: false, code: 'network', message: 'Could not reach the provider. Check your connection.' };
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return { ok: false, code: codeForStatus(res.status), message: text.slice(0, 400) || `Provider refused the request (${res.status}).` };
  }
  const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
  const buf = new Uint8Array(await res.arrayBuffer());
  return { ok: true, bytes: buf, mime };
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/**
 * Poll a queued fal request to completion and download the clip.
 *
 * The status and result URLs come from the submit response (fal nests them
 * under the model's app id, which a nested model path does not spell), and
 * are only followed on fal's queue host.
 */
async function pollFalVideo(key: string, statusUrl: string, responseUrl: string, maxMs = 300_000): Promise<MediaResult> {
  const deadline = Date.now() + maxMs;
  const get = async (url: string): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; result: MediaResult }> => {
    const res = await fetch(url, { headers: { authorization: `Key ${key}` }, redirect: 'error' });
    const text = await res.text().catch(() => '');
    if (!res.ok) return { ok: false, result: { ok: false, code: codeForStatus(res.status), message: text.slice(0, 400) || 'Video generation failed.' } };
    try {
      return { ok: true, body: JSON.parse(text) as Record<string, unknown> };
    } catch {
      return { ok: false, result: { ok: false, code: 'provider_error', message: 'Invalid response while polling video generation.' } };
    }
  };
  while (Date.now() < deadline) {
    const st = await get(statusUrl);
    if (!st.ok) return st.result;
    const status = st.body.status;
    if (status === 'COMPLETED') {
      const done = await get(responseUrl);
      if (!done.ok) return done.result;
      const video = (done.body.video as { url?: string } | undefined)?.url
        ?? (done.body.response as { video?: { url?: string } } | undefined)?.video?.url;
      if (typeof video !== 'string' || !video) {
        return { ok: false, code: 'provider_error', message: 'Video completed but no download URL was returned.' };
      }
      const dl = await fetchBytes(video);
      if (!dl.ok) return dl;
      return { ok: true, base64: toBase64(dl.bytes), mime: dl.mime || 'video/mp4', extension: 'mp4' };
    }
    if (status === 'FAILED' || status === 'ERROR') {
      return { ok: false, code: 'provider_error', message: String(st.body.error ?? 'Video generation failed.') };
    }
    await sleep(2500);
  }
  return { ok: false, code: 'timeout', message: 'Video generation timed out. Try a shorter clip or try again.' };
}

export async function generateVideoFal(prompt: string, durationSec = 5, model?: string, aspect?: FalAspect): Promise<MediaResult> {
  const trimmed = prompt.trim();
  if (trimmed.length < 8 || trimmed.length > 2000) {
    return { ok: false, code: 'bad_request', message: 'Video prompts must be between 8 and 2000 characters.' };
  }
  const request = falVideoRequest(model, trimmed, durationSec, aspect);
  if (!request) {
    return { ok: false, code: 'bad_request', message: `'${String(model)}' is not a video model this app can call.` };
  }
  const key = await getMediaKeyForProvider('fal');
  if (!key) {
    return { ok: false, code: 'no_key', message: 'No fal.ai API key is connected. Add one in Settings → Assistant → Media.' };
  }
  let res: Response;
  try {
    res = await fetch(request.url, {
      method: 'POST',
      headers: { authorization: `Key ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(request.body),
      redirect: 'error',
    });
  } catch {
    return { ok: false, code: 'network', message: 'Could not reach fal.ai.' };
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    return { ok: false, code: codeForStatus(res.status), message: text.slice(0, 400) || 'fal.ai refused the video request.' };
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'provider_error', message: 'fal.ai returned a non-JSON response.' };
  }
  const requestId = typeof body.request_id === 'string' ? body.request_id : undefined;
  const statusUrl = falQueueUrl(body.status_url) ?? (requestId ? `${request.url}/requests/${encodeURIComponent(requestId)}/status` : null);
  const responseUrl = falQueueUrl(body.response_url) ?? (requestId ? `${request.url}/requests/${encodeURIComponent(requestId)}` : null);
  if (!statusUrl || !responseUrl) {
    return { ok: false, code: 'provider_error', message: 'fal.ai did not return a request id.' };
  }
  return pollFalVideo(key, statusUrl, responseUrl);
}

export async function generateSpeechElevenLabs(text: string, voiceId?: string): Promise<MediaResult> {
  const trimmed = text.trim();
  if (trimmed.length < 1 || trimmed.length > 5000) {
    return { ok: false, code: 'bad_request', message: 'Speech text must be between 1 and 5000 characters.' };
  }
  const key = await getMediaKeyForProvider('elevenlabs');
  if (!key) {
    return { ok: false, code: 'no_key', message: 'No ElevenLabs API key is connected. Add one in Settings → Assistant → Media.' };
  }
  const voice = voiceId?.trim() || DEFAULT_VOICE;
  const url = `${ENDPOINTS.elevenlabs.tts}/${encodeURIComponent(voice)}`;
  const dl = await fetchBytes(url, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
    body: JSON.stringify({ text: trimmed, model_id: 'eleven_multilingual_v2' }),
  });
  if (!dl.ok) return dl;
  return { ok: true, base64: toBase64(dl.bytes), mime: 'audio/mpeg', extension: 'mp3' };
}

async function pollTripoTask(key: string, taskId: string, maxMs = 300_000): Promise<MediaResult> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${ENDPOINTS.tripo.task}/${encodeURIComponent(taskId)}`, {
      headers: { authorization: `Bearer ${key}` },
      redirect: 'error',
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return { ok: false, code: codeForStatus(res.status), message: text.slice(0, 400) || '3D generation failed.' };
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { ok: false, code: 'provider_error', message: 'Invalid response while polling 3D generation.' };
    }
    const data = (body.data ?? body) as Record<string, unknown>;
    const status = data.status ?? body.status;
    if (status === 'success' || status === 'completed' || status === 'SUCCEEDED') {
      const output = data.output as Record<string, unknown> | undefined;
      const modelUrl =
        (output?.model as string | undefined)
        ?? (output?.pbr_model as string | undefined)
        ?? (data.model_url as string | undefined);
      if (typeof modelUrl !== 'string' || !modelUrl) {
        return { ok: false, code: 'provider_error', message: '3D task completed but no model URL was returned.' };
      }
      const dl = await fetchBytes(modelUrl);
      if (!dl.ok) return dl;
      const ext = modelUrl.toLowerCase().includes('.glb') ? 'glb' : 'glb';
      return { ok: true, base64: toBase64(dl.bytes), mime: 'model/gltf-binary', extension: ext };
    }
    if (status === 'failed' || status === 'FAILED') {
      return { ok: false, code: 'provider_error', message: String(data.message ?? body.message ?? '3D generation failed.') };
    }
    await sleep(3000);
  }
  return { ok: false, code: 'timeout', message: '3D generation timed out. Try again with a simpler prompt.' };
}

export async function generate3dTripo(prompt: string): Promise<MediaResult> {
  const trimmed = prompt.trim();
  if (trimmed.length < 8 || trimmed.length > 2000) {
    return { ok: false, code: 'bad_request', message: '3D prompts must be between 8 and 2000 characters.' };
  }
  const key = await getMediaKeyForProvider('tripo');
  if (!key) {
    return { ok: false, code: 'no_key', message: 'No Tripo API key is connected. Add one in Settings → Assistant → Media.' };
  }
  let res: Response;
  try {
    res = await fetch(ENDPOINTS.tripo.task, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'text_to_model', prompt: trimmed }),
      redirect: 'error',
    });
  } catch {
    return { ok: false, code: 'network', message: 'Could not reach Tripo.' };
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) {
    return { ok: false, code: codeForStatus(res.status), message: text.slice(0, 400) || 'Tripo refused the 3D request.' };
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'provider_error', message: 'Tripo returned a non-JSON response.' };
  }
  const data = (body.data ?? body) as Record<string, unknown>;
  const taskId = typeof data.task_id === 'string' ? data.task_id : typeof body.task_id === 'string' ? body.task_id : undefined;
  if (!taskId) {
    return { ok: false, code: 'provider_error', message: 'Tripo did not return a task id.' };
  }
  return pollTripoTask(key, taskId);
}

type MeshyTask = {
  id?: string;
  status?: string;
  output?: { model_urls?: { glb?: string } };
  task_error?: { message?: string };
};

async function fetchMeshyTask(url: string, init: RequestInit): Promise<
  { ok: true; task: MeshyTask } | Extract<MediaResult, { ok: false }>
> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch {
    return { ok: false, code: 'network', message: 'Could not reach Meshy.' };
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    const message = typeof body?.message === 'string' ? body.message.slice(0, 400) : '';
    const code = res.status === 400 ? 'bad_request' : res.status === 402 ? 'insufficient_credits' : codeForStatus(res.status);
    return { ok: false, code, message: message || `Meshy refused the request (${res.status}).` };
  }
  const task = await res.json().catch(() => null);
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    return { ok: false, code: 'provider_error', message: 'Meshy returned an invalid task response.' };
  }
  return { ok: true, task };
}

function meshyAssetUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.origin === ENDPOINTS.meshy.assets && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export async function generate3dMeshy(prompt: string): Promise<MediaResult> {
  const trimmed = prompt.trim();
  if (trimmed.length < 1 || trimmed.length > 800) {
    return { ok: false, code: 'bad_request', message: 'Meshy 3D prompts must be between 1 and 800 characters.' };
  }
  const key = await getMediaKeyForProvider('meshy');
  if (!key) {
    return { ok: false, code: 'no_key', message: 'No Meshy API key is connected. Add one in Settings → Assistant → Media.' };
  }
  const userAgent = { 'user-agent': `premation/${app.getVersion()}` };
  const headers = { ...userAgent, authorization: `Bearer ${key}` };
  const created = await fetchMeshyTask(ENDPOINTS.meshy.create, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: trimmed,
      ai_model: 'latest',
      should_texture: true,
      texture_model: 'meshy-7',
      target_formats: ['glb'],
    }),
  });
  if (!created.ok) return created;
  const id = created.task.id;
  if (typeof id !== 'string' || !id) {
    return { ok: false, code: 'provider_error', message: 'Meshy did not return a task id.' };
  }

  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const result = await fetchMeshyTask(`${ENDPOINTS.meshy.task}/${encodeURIComponent(id)}`, { headers });
    if (!result.ok) return result;
    const { status, output, task_error } = result.task;
    if (status === 'SUCCEEDED') {
      const url = meshyAssetUrl(output?.model_urls?.glb);
      if (!url) {
        return { ok: false, code: 'provider_error', message: 'Meshy completed but did not return an allowed GLB download URL.' };
      }
      const dl = await fetchBytes(url.href, { headers: userAgent, signal: AbortSignal.timeout(60_000) }).catch(() => null);
      if (!dl) return { ok: false, code: 'network', message: 'Could not download the Meshy model.' };
      if (!dl.ok) return dl;
      return { ok: true, base64: toBase64(dl.bytes), mime: 'model/gltf-binary', extension: 'glb' };
    }
    if (status === 'FAILED' || status === 'CANCELED') {
      const message = typeof task_error?.message === 'string' ? task_error.message.slice(0, 400) : '';
      return { ok: false, code: 'provider_error', message: message || `Meshy 3D task ${status.toLowerCase()}.` };
    }
    if (status !== 'PENDING' && status !== 'IN_PROGRESS') {
      return { ok: false, code: 'provider_error', message: 'Meshy returned an unknown task status.' };
    }
    await sleep(3000);
  }
  return { ok: false, code: 'timeout', message: 'Meshy 3D generation timed out.' };
}

export function registerAiMediaProxyIpc(): void {
  handle('ai:video', async (_event, request: unknown): Promise<MediaResult> => {
    const { prompt, durationSec, model, aspect } = (request ?? {}) as { prompt?: unknown; durationSec?: unknown; model?: unknown; aspect?: unknown };
    if (typeof prompt !== 'string') {
      return { ok: false, code: 'bad_request', message: 'A text prompt is required.' };
    }
    return generateVideoFal(
      prompt,
      typeof durationSec === 'number' ? durationSec : 5,
      typeof model === 'string' ? model : undefined,
      aspect === 'landscape' || aspect === 'portrait' || aspect === 'square' ? aspect : undefined,
    );
  });

  handle('ai:speech', async (_event, request: unknown): Promise<MediaResult> => {
    const { text, voiceId } = (request ?? {}) as { text?: unknown; voiceId?: unknown };
    if (typeof text !== 'string') {
      return { ok: false, code: 'bad_request', message: 'Speech text is required.' };
    }
    return generateSpeechElevenLabs(text, typeof voiceId === 'string' ? voiceId : undefined);
  });

  handle('ai:3d', async (_event, request: unknown): Promise<MediaResult> => {
    const { prompt, provider } = (request ?? {}) as { prompt?: unknown; provider?: unknown };
    if (typeof prompt !== 'string') {
      return { ok: false, code: 'bad_request', message: 'A text prompt is required.' };
    }
    if (provider === 'meshy') return generate3dMeshy(prompt);
    if (provider === undefined || provider === 'tripo') return generate3dTripo(prompt);
    return { ok: false, code: 'bad_request', message: 'Unknown 3D generation provider.' };
  });
}
