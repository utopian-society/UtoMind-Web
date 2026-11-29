import type { SavedNote } from './notes';

export type NoteDraft = Omit<SavedNote, 'version'> & { version: number | null };

export const noteDraftCapture = Symbol('note draft capture');
export type RegisterNoteDraft = (readDraft: () => NoteDraft | undefined) => () => void;

export type NoteDraftRecovery = {
  readonly available: boolean;
  read(): Promise<NoteDraft>;
  clear(): void;
};
