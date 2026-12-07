import {
  isDesktopShell,
  openDevtools,
  openFileDialog,
  operationWindow,
  saveFile
} from '@/platform/shell';

export const isTauri = () => isDesktopShell();

export const shellCompatAPI = {
  openDevtools,
  operationWindow,
  openFileDialog: async (): Promise<string | null> => {
    const selected = await openFileDialog();
    if (selected && selected.kind === 'path') {
      return selected.path;
    }
    return null;
  },
  showSavePath: async (): Promise<string | null> => {
    const saved = await saveFile();
    return saved ? 'saved' : null;
  }
};

export const electronAPI = shellCompatAPI;
