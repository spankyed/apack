// What the library's tree shows, read from the surface's actor
import type { Page } from '@playwright/test';

interface ShownItem { id: string; type: 'folder' | 'document'; name: string }
interface LibraryShown { items: ShownItem[]; expandedFolderIds: string[]; expandedFolderChildren: Record<string, ShownItem[]> }

/**
 * The documents the library's tree shows, as its actor holds them. Each call expands every folder shown and not yet
 * expanded, as a user opening the tree would, so polling it reaches a document however deep its folder is.
 */
export async function libraryDocuments(appPage: Page): Promise<string[]> {
  return appPage.evaluate(() => {
    type App = {
      readSurface(id: string): { data: LibraryShown } | undefined;
      sendToSurface(id: string, event: { type: 'EXPAND_FOLDER'; folderId: string }): void;
    };
    const app = (window as { applicationState?: App }).applicationState;
    const snap = app?.readSurface('default-setup/library');
    if (!app || !snap) return [];
    const { items, expandedFolderIds, expandedFolderChildren } = snap.data;
    const shown = [...items, ...Object.values(expandedFolderChildren).flat()];
    for (const item of shown) {
      if (item.type === 'folder' && !expandedFolderIds.includes(item.id)) app.sendToSurface('default-setup/library', { type: 'EXPAND_FOLDER', folderId: item.id });
    }
    return shown.filter((item) => item.type === 'document').map((item) => item.name);
  });
}
