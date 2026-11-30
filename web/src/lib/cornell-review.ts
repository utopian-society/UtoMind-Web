import { sha256Json } from './content-crypto';
import type { CornellNote, CornellRow } from './cornell';
import type { SavedNote } from './notes';
import {
  contentInlines, contentParts, textareaText, type ContentBody, type ContentEntry, type ContentFormula, type ContentSelection,
  type ContentTextSplit, type StructuredContent,
} from './structured-content';

type QuestionInline = Readonly<{ type: 'text'; text: string }> | Omit<ContentFormula, 'id'>;
type QuestionInlines = Readonly<{ inlines: readonly QuestionInline[] }>;
type QuestionBody = string | QuestionInlines;
type QuestionEntry = QuestionBody | Readonly<{ blocks: readonly QuestionBlock[] }>;

export type QuestionBlock =
  | Readonly<{ type: 'paragraph'; text: string }>
  | (Readonly<{ type: 'paragraph' }> & QuestionInlines)
  | Readonly<{ type: 'formula'; latex: string }>
  | Readonly<{ type: 'list'; items: readonly QuestionEntry[] }>
  | Readonly<{ type: 'table'; rows: readonly (readonly QuestionEntry[])[] }>;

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

export function relocateSplitCorrections(row: CornellRow, split: ContentTextSplit): CornellRow['corrections'] {
  const retained = [split.before, split.after].find((part) => part.id === split.id);
  const retainedSource = retained && textareaText(retained.text);
  return row.corrections.map((correction) => {
    const { selection } = correction;
    if (selection?.type !== 'text' || selection.id !== split.id) return correction;
    if (selection.source !== split.source) {
      // An old selection may match the shortened text by coincidence. Keep its excerpt with an absent target for reselection.
      return selection.source === retainedSource
        ? { ...correction, selection: { ...selection, id: crypto.randomUUID() } }
        : correction;
    }
    const before = selection.end <= split.offset;
    if (!before && selection.start < split.offset) return correction;

    const part = before ? split.before : split.after;
    const offset = before ? 0 : split.offset;
    return { ...correction, selection: {
      ...selection, id: part.id, source: textareaText(part.text), start: selection.start - offset, end: selection.end - offset,
    } };
  });
}

function bodyPassages(body: QuestionBody): readonly string[] {
  return typeof body === 'string' ? [body] : body.inlines.map((part) => part.type === 'text' ? part.text : part.latex);
}

function entryPassages(entry: QuestionEntry): readonly string[] {
  return typeof entry !== 'string' && 'blocks' in entry ? entry.blocks.flatMap(questionPassages) : bodyPassages(entry);
}

export function questionPassages(block: QuestionBlock): readonly string[] {
  switch (block.type) {
    case 'paragraph': return bodyPassages('text' in block ? block.text : block);
    case 'formula': return [block.latex];
    case 'list': return block.items.flatMap(entryPassages);
    case 'table': return block.rows.flatMap((row) => row.flatMap(entryPassages));
  }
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

  function body(entry: ContentBody): QuestionBody {
    if ('text' in entry) return corrected(entry.id, entry.text);
    const inlines: QuestionInline[] = [];
    let text = '';
    for (const part of contentInlines(entry)) {
      if (part.type === 'text') {
        text += corrected(part.id, part.text);
        continue;
      }
      const latex = corrected(part.id, part.latex);
      if (!hasText(latex)) continue;
      if (text) inlines.push({ type: 'text', text });
      inlines.push({ type: 'formula', latex, display: part.display });
      text = '';
    }
    if (inlines.length === 0) return text;
    if (text) inlines.push({ type: 'text', text });
    return { inlines };
  }

  function entryValue(entry: ContentEntry): QuestionEntry {
    if (!('blocks' in entry)) return body(entry);
    const blocks = questionField(entry.blocks, corrections);
    if (blocks.length === 0) return '';
    if (blocks.length === 1) {
      // Wrapping existing text or a formula in a single paragraph does not change the evidence.
      const [only] = blocks;
      if (only.type === 'paragraph') return 'text' in only ? only.text : { inlines: only.inlines };
      if (only.type === 'formula') return { inlines: [{ ...only, display: 'display' }] };
    }
    return { blocks };
  }

  const hasBody = (value: QuestionEntry) => typeof value === 'string' ? hasText(value) : true;
  return content.flatMap((block): QuestionBlock[] => {
    switch (block.type) {
      case 'paragraph': {
        const value = body(block);
        if (typeof value === 'string') return hasText(value) ? [{ type: 'paragraph', text: value }] : [];
        const [part] = value.inlines;
        // A standalone display formula and an equivalent formula-only paragraph have the same saved signature.
        if (value.inlines.length === 1 && part.type === 'formula' && part.display === 'display') {
          return [{ type: 'formula', latex: part.latex }];
        }
        return [{ type: 'paragraph', ...value }];
      }
      case 'formula': {
        const latex = corrected(block.id, block.latex);
        return hasText(latex) ? [{ type: 'formula', latex }] : [];
      }
      case 'list': {
        const items = block.items.map(entryValue).filter(hasBody);
        return items.length > 0 ? [{ type: 'list', items }] : [];
      }
      case 'table': {
        const rows = block.rows.map((row) => row.map(entryValue));
        return rows.some((row) => row.some(hasBody)) ? [{ type: 'table', rows }] : [];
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

function comparableOriginal(content: StructuredContent): StructuredContent {
  return content.map((block) => {
    if (block.type !== 'paragraph' || !('inlines' in block)) return block;
    const parts = block.inlines.filter((part) => part.type === 'formula' || part.text !== '');
    const [part] = parts;
    // An owner may have already acknowledged this unresolved row in its old format.
    return parts.length === 1 && part.type === 'formula' && part.display === 'display'
      ? { id: part.id, type: 'formula', latex: part.latex }
      : block;
  });
}

/** Compare saved references independently, even when the note is not ready for generation. */
export function getComparableQuestionContent(document: CornellNote): ComparableQuestionContent {
  const { rows } = inspectCornellNote(document);
  return {
    rows: rows.filter(({ review }) => !review.blank).map(({ row, review, byTarget }) =>
      review.unfilled || review.unresolved.size > 0
        ? { id: row.id, unresolved: { ...row, cue: comparableOriginal(row.cue), recall: comparableOriginal(row.recall) } }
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
  const fields = (content: StructuredContent) => questionField(content).flatMap(questionPassages);
  return [
    ...document.rows.flatMap((row) => [...fields(row.cue), ...fields(row.recall), ...row.corrections.map(({ text }) => text)]),
    ...fields(document.summary),
  ].filter(hasText);
}
