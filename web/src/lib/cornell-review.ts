import { sha256Json } from './content-crypto';
import type { CornellNote, CornellRow } from './cornell';
import type { SavedNote } from './notes';
import { contentParts, textareaText, type ContentSelection, type StructuredContent } from './structured-content';

export type QuestionBlock =
  | Readonly<{ type: 'paragraph'; text: string }>
  | Readonly<{ type: 'formula'; latex: string }>
  | Readonly<{ type: 'list'; items: readonly string[] }>
  | Readonly<{ type: 'table'; rows: readonly (readonly string[])[] }>;

type QuestionRow = Readonly<{
  id: string;
  cue: readonly QuestionBlock[];
  recall: readonly QuestionBlock[];
  supplements: readonly string[];
}>;

type QuestionContent = Readonly<{
  rows: readonly QuestionRow[];
  summary: readonly QuestionBlock[];
}>;

export type ComparableQuestionContent = Readonly<{
  rows: readonly (QuestionRow | Readonly<{ id: string; unresolved: CornellRow }>)[];
  summary: QuestionContent['summary'];
}>;

type ConfirmedQuestionContent = QuestionContent & Readonly<{ completionVersion: string }>;
export type QuestionSource = ConfirmedQuestionContent & Readonly<{ noteId: string; version: number }>;

function hasText(text: string): boolean {
  return text.trim() !== '';
}

type LocatedCorrection = Readonly<{ id: string; selection: ContentSelection; text: string }>;

function selectionStart(selection: ContentSelection): number {
  return selection.type === 'text' ? selection.start : 0;
}

function selectionEnd(selection: ContentSelection): number {
  return selection.type === 'text' ? selection.end : selection.source.length;
}

function locateCorrections(row: CornellRow) {
  const parts = new Map(contentParts(row.recall).map((part) => [part.id, part]));
  const byTarget = new Map<string, LocatedCorrection[]>();
  const unresolved = new Set<string>();
  for (const { id, selection, text } of row.corrections) {
    if (!selection) continue;
    const part = parts.get(selection.id);
    const source = part?.type === 'text' ? textareaText(part.source) : part?.source;
    if (part?.type !== selection.type || source !== selection.source) {
      unresolved.add(id);
      continue;
    }

    const matches = byTarget.get(selection.id) ?? [];
    matches.push({ id, selection, text });
    byTarget.set(selection.id, matches);
  }

  for (const matches of byTarget.values()) {
    matches.sort((first, second) => selectionStart(first.selection) - selectionStart(second.selection));
    let farthest = matches[0];
    for (const next of matches.slice(1)) {
      if (selectionStart(next.selection) < selectionEnd(farthest.selection)) {
        unresolved.add(farthest.id);
        unresolved.add(next.id);
      }
      if (selectionEnd(next.selection) > selectionEnd(farthest.selection)) farthest = next;
    }
  }
  return { byTarget, unresolved };
}

export function unresolvedCorrections(row: CornellRow): ReadonlySet<string> {
  return locateCorrections(row).unresolved;
}

function questionField(content: StructuredContent, corrections?: Map<string, LocatedCorrection[]>): QuestionBlock[] {
  function corrected(id: string, source: string): string {
    const matches = corrections?.get(id);
    if (!matches) return source;
    // Apply later ranges first so earlier UTF-16 offsets are still valid.
    return matches.reduceRight((result, { selection, text }) => selection.type === 'formula'
      ? text
      : result.slice(0, selection.start) + text + result.slice(selection.end), textareaText(source));
  }

  return content.flatMap((block): QuestionBlock[] => {
    switch (block.type) {
      case 'paragraph': {
        const text = corrected(block.id, block.text);
        return hasText(text) ? [{ type: 'paragraph', text }] : [];
      }
      case 'formula': {
        const latex = corrected(block.id, block.latex);
        return hasText(latex) ? [{ type: 'formula', latex }] : [];
      }
      case 'list': {
        const items = block.items.map(({ id, text }) => corrected(id, text)).filter(hasText);
        return items.length > 0 ? [{ type: 'list', items }] : [];
      }
      case 'table': {
        const rows = block.rows.map((row) => row.map(({ id, text }) => corrected(id, text)));
        return rows.some((row) => row.some(hasText)) ? [{ type: 'table', rows }] : [];
      }
    }
  });
}

function hasContent(field: StructuredContent): boolean {
  return contentParts(field).some(({ source }) => hasText(source));
}

function inspectCornellNote(document: CornellNote) {
  const rows = document.rows.map((row) => {
    const hasCue = hasContent(row.cue);
    const hasRecall = hasContent(row.recall);
    const blank = !hasCue && !hasRecall && row.corrections.length === 0;
    const unfilled = row.corrections.some(({ text }) => !hasText(text));
    const { byTarget, unresolved } = locateCorrections(row);
    const review = { id: row.id, blank, hasCue, hasRecall, unfilled, unresolved };
    return { row, review, byTarget };
  });
  const canConfirmQuestions = rows.some(({ review }) => review.hasCue)
    && rows.every(({ review }) => review.blank || review.hasCue);
  const canConfirmRecall = canConfirmQuestions && rows.every(({ review }) => review.blank || review.hasRecall);
  const canConfirmReview = canConfirmRecall
    && rows.every(({ review }) => !review.unfilled && review.unresolved.size === 0);
  const hasSummary = hasContent(document.summary);
  return { rows, canConfirmQuestions, canConfirmRecall, canConfirmReview, hasSummary, ready: canConfirmReview && hasSummary };
}

export function reviewCornellNote(document: CornellNote) {
  const { rows, ...review } = inspectCornellNote(document);
  return { ...review, rows: rows.map((row) => row.review) };
}

function questionRow(row: CornellRow, byTarget: Map<string, LocatedCorrection[]>): QuestionRow {
  return {
    id: row.id,
    cue: questionField(row.cue),
    recall: questionField(row.recall, byTarget),
    supplements: row.corrections.filter(({ selection }) => selection === null).map(({ text }) => text),
  };
}

function questionContent(document: CornellNote): QuestionContent | null {
  const { rows, ready } = inspectCornellNote(document);
  if (!ready) return null;
  return {
    rows: rows.filter(({ review }) => !review.blank).map(({ row, byTarget }) => questionRow(row, byTarget)),
    summary: questionField(document.summary),
  };
}

/** Compare saved references independently, even when the note is not ready for generation. */
export function getComparableQuestionContent(document: CornellNote): ComparableQuestionContent {
  const { rows } = inspectCornellNote(document);
  return {
    rows: rows.filter(({ review }) => !review.blank).map(({ row, review, byTarget }) =>
      review.unfilled || review.unresolved.size > 0
        ? { id: row.id, unresolved: row }
        : questionRow(row, byTarget)),
    summary: questionField(document.summary),
  };
}

export function reviseCornellNote(previous: CornellNote, next: CornellNote): CornellNote {
  if (next.confirmation === null) return next;
  const content = questionContent(next);
  if (content && JSON.stringify(content) === JSON.stringify(questionContent(previous))) return next;
  return { ...next, confirmation: null };
}

export async function confirmCornellNote(document: CornellNote): Promise<CornellNote | null> {
  const content = document.step === 'summary' ? questionContent(document) : null;
  return content ? { ...document, confirmation: `${crypto.randomUUID()}:${await sha256Json(content)}` } : null;
}

async function confirmedContent(document: CornellNote): Promise<ConfirmedQuestionContent | null> {
  const completionVersion = document.confirmation;
  if (completionVersion === null) return null;
  const content = questionContent(document);
  const fingerprint = completionVersion.split(':').at(-1);
  return content && await sha256Json(content) === fingerprint ? { ...content, completionVersion } : null;
}

export async function verifyCornellConfirmation(document: CornellNote): Promise<CornellNote> {
  if (document.confirmation === null || await confirmedContent(document)) return document;
  return { ...document, confirmation: null };
}

/** Use the latest saved note from the repository, rather than an editor draft. */
export async function getQuestionSource(note: SavedNote): Promise<QuestionSource | null> {
  const content = await confirmedContent(note.document);
  return content ? { noteId: note.id, version: note.version, ...content } : null;
}

/** Each entry can be matched independently; the original recall is still searchable. */
export function getNoteSearchFields(document: CornellNote): string[] {
  const fields = (content: StructuredContent) => contentParts(content).map(({ source }) => source);
  return [
    ...document.rows.flatMap((row) => [...fields(row.cue), ...fields(row.recall), ...row.corrections.map(({ text }) => text)]),
    ...fields(document.summary),
  ].filter(hasText);
}
