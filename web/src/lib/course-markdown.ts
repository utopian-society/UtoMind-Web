import type { CardSides } from './card-content';
import type { CornellNote } from './cornell';
import type { CourseExportSnapshot } from './courses';
import { selectedContent, textareaText, type ContentBlock, type ContentBody, type ContentEntry, type StructuredContent } from './structured-content';

function escapeText(text: string): string {
  return text.replace(/[\\`*_[\]<>~$#&]/g, '\\$&')
    .replaceAll('|', '&#124;')
    .replace(/(https?|ftp):(?=\/\/)/gi, '$1&#58;')
    .replace(/(www)\./gi, '$1&#46;')
    .replaceAll('@', '&#64;');
}

function textLines(text: string): string[] {
  return textareaText(text).split('\n').map((line) => escapeText(line)
    .replace(/^[-+=]/, '\\$&')
    .replace(/^(\d{1,9})([.)])(?=[ \t]|$)/, '$1\\$2')
    .replace(/^[ \t]+/, (indent) => indent.replaceAll(' ', '&#32;').replaceAll('\t', '&#9;')));
}

function inlineText(text: string): string {
  // A line break inside a heading, list item or cell must not start another block or row.
  return textLines(text).join('<br>');
}

function paragraph(text: string): string {
  return textLines(text).join('  \n');
}

function backtickFence(latex: string, minimum: number): string {
  let size = minimum;
  for (const [backticks] of latex.matchAll(/`+/g)) size = Math.max(size, backticks.length + 1);
  return '`'.repeat(size);
}

function formula(latex: string): string {
  // The fence leaves the original LaTeX readable even without a math renderer.
  const fence = backtickFence(latex, 3);
  return `${fence}latex\n${latex}\n${fence}`;
}

function markdownBody(body: ContentBody, tableCell = false): string | null {
  if ('text' in body) return inlineText(body.text);
  let markdown = '';
  let previousFormula = false;
  for (const part of body.inlines) {
    if (part.type === 'text') {
      if (part.text === '') continue;
      markdown += inlineText(part.text);
      previousFormula = false;
      continue;
    }
    const { display, latex } = part;
    // Code spans cannot keep adjacent delimiters, line breaks or table separators as written.
    if (display === 'display' || previousFormula || !latex.trim() || /[\r\n\t]| {2}/.test(latex) || (tableCell && latex.includes('|'))) return null;
    const fence = backtickFence(latex, 1);
    markdown += `${fence} ${latex} ${fence}`;
    previousFormula = true;
  }
  return markdown;
}

function htmlText(text: string): string {
  // Character references keep line breaks from ending a Markdown HTML block.
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('\r', '&#13;').replaceAll('\n', '&#10;');
}

function htmlFormula(latex: string, display: boolean): string {
  const source = `<code class="language-latex">${htmlText(latex)}</code>`;
  return display ? `<pre>${source}</pre>` : source;
}

function htmlBody(body: ContentBody): string {
  if ('text' in body) return `<div style="white-space:pre-wrap">${htmlText(body.text)}</div>`;
  const parts = body.inlines.map((part) => part.type === 'text' ? htmlText(part.text) : htmlFormula(part.latex, part.display === 'display'));
  return `<div style="white-space:pre-wrap">${parts.join('')}</div>`;
}

function htmlEntry(entry: ContentEntry): string {
  return 'blocks' in entry ? entry.blocks.map(htmlBlock).join('') : htmlBody(entry);
}

function htmlTable(rows: readonly (readonly ContentEntry[])[]): string {
  const row = (cells: readonly ContentEntry[], tag: 'th' | 'td') =>
    `<tr>${cells.map((cell) => `<${tag}>${htmlEntry(cell)}</${tag}>`).join('')}</tr>`;
  const [header, ...body] = rows;
  return `<table><thead>${row(header, 'th')}</thead><tbody>${body.map((cells) => row(cells, 'td')).join('')}</tbody></table>`;
}

function htmlBlock(block: ContentBlock): string {
  switch (block.type) {
    case 'paragraph': return htmlBody(block);
    case 'formula': return htmlFormula(block.latex, true);
    case 'list': return `<ul>${block.items.map((item) => `<li>${htmlEntry(item)}</li>`).join('')}</ul>`;
    case 'table': return htmlTable(block.rows);
  }
}

function markdownListItem(item: ContentEntry, marker: string): string | null {
  if (!('blocks' in item)) {
    const text = markdownBody(item);
    return text === null ? null : `${marker} ${text}`;
  }
  const blocks = item.blocks.map(markdownBlock);
  if (blocks.includes(null)) return null;
  // GFM can retain a table inside a list item with indented continuation lines.
  const text = blocks.filter((block) => block !== '').join('\n\n');
  return `${marker} ${text.replace(/\n(?=[^\n])/g, '\n  ')}`;
}

function markdownCell(cell: ContentEntry): string | null {
  if (!('blocks' in cell)) return markdownBody(cell, true);
  // A pipe table cell cannot contain separate blocks.
  const [block] = cell.blocks;
  return cell.blocks.length === 1 && block.type === 'paragraph' ? markdownBody(block, true) : null;
}

function markdownBlock(block: ContentBlock, index: number): string | null {
  switch (block.type) {
    case 'paragraph': return 'text' in block ? paragraph(block.text) : markdownBody(block);
    case 'formula': return formula(block.latex);
    case 'list': {
      // Distinct markers keep adjacent lists from merging into one Markdown list.
      const marker = index % 2 === 0 ? '-' : '*';
      const items = block.items.map((item) => markdownListItem(item, marker));
      return items.includes(null) ? null : items.join('\n');
    }
    case 'table': {
      const row = (cells: readonly (string | null)[]) => `| ${cells.join(' | ')} |`;
      const rows = block.rows.map((cells) => cells.map(markdownCell));
      if (rows.some((cells) => cells.includes(null))) return null;
      const [header, ...body] = rows.map(row);
      return [header, row(block.rows[0].map(() => '---')), ...body].join('\n');
    }
  }
}

function renderContent(content: StructuredContent): string {
  return content.map((block, index) => markdownBlock(block, index) ?? htmlBlock(block)).join('\n\n');
}

function renderNote(note: CornellNote): string {
  const parts = [`### ${inlineText(note.title.trim() ? note.title : '未命名 Cornell 筆記')}`];
  if (note.name.trim()) parts.push(`顯示名稱：${inlineText(note.name)}`);
  for (const [index, row] of note.rows.entries()) {
    parts.push(`#### 筆記列 ${index + 1}`, '**提示題**', renderContent(row.cue), '**原作答**', renderContent(row.recall));
    for (const { selection, text } of row.corrections) {
      if (selection === null) {
        parts.push('**補漏**', paragraph(text));
      } else {
        const original = selectedContent(selection);
        const render = selection.type === 'formula' ? formula : paragraph;
        parts.push('**勘誤**', '選取原文：', render(original), '更正：', render(text));
      }
    }
  }
  parts.push('#### 全篇小結', renderContent(note.summary));
  return parts.join('\n\n');
}

function renderCard({ front, back }: CardSides, index: number): string {
  return [`### 卡片 ${index + 1}`, '**正面**', renderContent(front), '**背面**', renderContent(back)].join('\n\n');
}

function markdownFilename(name: string): string {
  const safeName = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_');
  // Retain the extension even for names made of long, multibyte text.
  const stem = Array.from(safeName).slice(0, 60).join('').trim().replace(/^\.+|[. ]+$/g, '');
  return `${stem || '課程匯出'}.md`;
}

export function downloadCourseMarkdown({ name, notes, cards }: CourseExportSnapshot): void {
  const parts = [`# ${inlineText(name)}`, '## Cornell 筆記', ...notes.map(renderNote), '## 卡片', ...cards.map(renderCard)];
  const blob = new Blob([parts.join('\n\n'), '\n'], { type: 'text/markdown;charset=utf-8' });
  const link = document.createElement('a');
  link.download = markdownFilename(name);
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
