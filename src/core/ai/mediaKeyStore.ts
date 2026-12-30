/**
 * Media provider key storage — counterpart to `aiKeyStore` for media generation.
 */

import { api } from '@core/api/client';
import { aiRunsThroughBackend } from '@core/config/edition';
import type { MediaProviderId as HostedMediaProvider } from '@core/api/client';
import type { AiKeyStatus, MediaVaultProvider } from '@app-types/motionEditor';
import type { PersistFailure } from './aiKeyStore';

const HOSTED_MEDIA: readonly HostedMediaProvider[] = ['fal', 'elevenlabs', 'tripo'];

const vault = () => globalThis.window?.motionEditor?.ai?.mediaKeys;

export async function fetchMediaKeyStatuses(): Promise<Partial<Record<MediaVaultProvider, AiKeyStatus>>> {
  if (aiRunsThroughBackend()) {
    const all = await api.getAiKeys();
    const out: Partial<Record<MediaVaultProvider, AiKeyStatus>> = {};
    for (const p of HOSTED_MEDIA) {
      const s = (all as Record<string, AiKeyStatus | undefined>)[p];
      if (s) out[p] = s;
    }
    return out;
  }
  const status = vault()?.status;
  if (!status) return {};
  return status();
}

export async function persistMediaKey(
  provider: MediaVaultProvider,
  key: string,
): Promise<{ ok: boolean; reason?: PersistFailure; hint?: string }> {
  if (aiRunsThroughBackend()) {
    if (provider === 'meshy') return { ok: false, reason: 'unsupported' };
    const res = await api.saveAiKey(provider as never, key);
    return res.ok ? { ok: true } : { ok: false, ...(res.reason ? { reason: res.reason } : {}) };
  }
  const set = vault()?.set;
  if (!set) return { ok: false, reason: 'unsupported' };
  const res = await set(provider, key);
  return { ok: true, hint: res.hint };
}

export async function forgetMediaKey(provider: MediaVaultProvider): Promise<{ ok: boolean }> {
  if (aiRunsThroughBackend()) {
    if (provider === 'meshy') return { ok: false };
    await api.clearAiKey(provider as never);
    return { ok: true };
  }
  const clear = vault()?.clear;
  if (!clear) return { ok: false };
  await clear(provider);
  return { ok: true };
}
