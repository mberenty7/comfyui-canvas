import { create } from 'zustand';

/** Transient UI state for menus and modals (not persisted). */
interface UIState {
  /** Flow-position to place a picked workflow; non-null means the picker is open. */
  workflowPickerPos: { x: number; y: number } | null;
  settingsOpen: boolean;
  quickAddOpen: boolean;
  /** Screen position to anchor + place from when quick-add was opened by right-click. */
  quickAddAt: { x: number; y: number } | null;
  promptsOpen: boolean;
  galleryOpen: boolean;
  /** Left dock: Library (projects + assets) / Asset (details, outputs). */
  libraryOpen: boolean;
  libraryTab: 'library' | 'asset';
  contextMenu: { x: number; y: number; nodeId: string } | null;

  openWorkflowPicker: (pos: { x: number; y: number }) => void;
  closeWorkflowPicker: () => void;
  setSettingsOpen: (open: boolean) => void;
  openQuickAdd: (at?: { x: number; y: number }) => void;
  setQuickAddOpen: (open: boolean) => void;
  togglePrompts: () => void;
  toggleGallery: () => void;
  toggleLibrary: () => void;
  openLibrary: (tab: 'library' | 'asset') => void;
  setLibraryTab: (tab: 'library' | 'asset') => void;
  openContextMenu: (menu: { x: number; y: number; nodeId: string }) => void;
  closeContextMenu: () => void;
}

function readPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}
function dock(open: boolean) {
  try {
    localStorage.setItem('cv-library-open', open ? '1' : '0');
  } catch {
    /* ignore */
  }
  return { libraryOpen: open };
}

export const useUI = create<UIState>((set, get) => ({
  workflowPickerPos: null,
  settingsOpen: false,
  quickAddOpen: false,
  quickAddAt: null,
  promptsOpen: false,
  galleryOpen: false,
  libraryOpen: readPref('cv-library-open', true),
  libraryTab: 'library',
  contextMenu: null,

  openWorkflowPicker: (pos) => set({ workflowPickerPos: pos }),
  closeWorkflowPicker: () => set({ workflowPickerPos: null }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),
  openQuickAdd: (at) => set({ quickAddOpen: true, quickAddAt: at ?? null }),
  setQuickAddOpen: (open) => set({ quickAddOpen: open, quickAddAt: open ? get().quickAddAt : null }),
  // Library, Prompt Library and Gallery share the left dock — opening one closes the others.
  togglePrompts: () => set({ promptsOpen: !get().promptsOpen, galleryOpen: false, ...dock(false) }),
  toggleGallery: () => set({ galleryOpen: !get().galleryOpen, promptsOpen: false, ...dock(false) }),
  toggleLibrary: () => set({ ...dock(!get().libraryOpen), promptsOpen: false, galleryOpen: false }),
  openLibrary: (tab) => set({ ...dock(true), libraryTab: tab, promptsOpen: false, galleryOpen: false }),
  setLibraryTab: (tab) => set({ libraryTab: tab }),
  openContextMenu: (menu) => set({ contextMenu: menu }),
  closeContextMenu: () => set({ contextMenu: null }),
}));
