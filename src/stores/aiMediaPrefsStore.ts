/**
 * aiMediaPrefsStore — which model generated media uses when a call does not
 * name one. A preference about the person, not the project: it persists to
 * localStorage, and nothing in it enters the document.
 *
 * The video default is the free preview until the user picks a paid model in
 * Settings → Assistant → Media: generating footage costs money per clip, so it
 * starts only when someone has chosen to spend it.
 */

import { create } from 'zustand';
import { PREVIEW_VIDEO_MODEL, videoModel } from '@motion/ai-tools';
import type { Model3dProvider } from '@app-types/motionEditor';

const KEY = 'motion_editor_ai_video_model';
const MODEL_3D_PROVIDER_KEY = 'motion_editor_ai_3d_provider';

function readStored(): string {
  try {
    const v = localStorage.getItem(KEY);
    return v && videoModel(v) ? v : PREVIEW_VIDEO_MODEL;
  } catch {
    return PREVIEW_VIDEO_MODEL;
  }
}

function readModel3dProvider(): Model3dProvider {
  try {
    return localStorage.getItem(MODEL_3D_PROVIDER_KEY) === 'meshy' ? 'meshy' : 'tripo';
  } catch {
    return 'tripo';
  }
}

export interface AiMediaPrefsStore {
  /** A `VIDEO_MODELS` id. */
  videoModel: string;
  setVideoModel: (id: string) => void;
  model3dProvider: Model3dProvider;
  setModel3dProvider: (provider: Model3dProvider) => void;
}

export const useAiMediaPrefsStore = create<AiMediaPrefsStore>((set) => ({
  model3dProvider: readModel3dProvider(),
  setModel3dProvider: (provider) => {
    try {
      localStorage.setItem(MODEL_3D_PROVIDER_KEY, provider);
    } catch {
      /* a private window keeps it for the session */
    }
    set({ model3dProvider: provider });
  },
  videoModel: readStored(),
  setVideoModel: (id) => {
    if (!videoModel(id)) return;
    try {
      localStorage.setItem(KEY, id);
    } catch {
      /* a private window keeps it for the session */
    }
    set({ videoModel: id });
  },
}));
