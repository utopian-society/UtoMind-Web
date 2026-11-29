export type LatexChoice = Readonly<{
  symbol: string;
  label: string;
  latex: string;
  select?: readonly [number, number];
}>;

export const latexGroups: readonly { label: string; choices: readonly LatexChoice[] }[] = [
  { label: '常用運算與關係', choices: [
    { symbol: '+', label: '加號', latex: '+' },
    { symbol: '−', label: '減號', latex: '-' },
    { symbol: '×', label: '乘號', latex: '\\times ' },
    { symbol: '÷', label: '除號', latex: '\\div ' },
    { symbol: '=', label: '等號', latex: '=' },
    { symbol: '≠', label: '不等於', latex: '\\ne ' },
    { symbol: '≤', label: '小於或等於', latex: '\\le ' },
    { symbol: '≥', label: '大於或等於', latex: '\\ge ' },
    { symbol: '≈', label: '約等於', latex: '\\approx ' },
    { symbol: '±', label: '正負號', latex: '\\pm ' },
    { symbol: '∞', label: '無限大', latex: '\\infty ' },
    { symbol: '→', label: '右箭頭', latex: '\\to ' },
  ] },
  { label: '希臘字母', choices: [
    { symbol: 'α', label: 'α（阿爾法）', latex: '\\alpha ' },
    { symbol: 'β', label: 'β（貝塔）', latex: '\\beta ' },
    { symbol: 'γ', label: 'γ（伽瑪）', latex: '\\gamma ' },
    { symbol: 'Δ', label: 'Δ（大寫德爾塔）', latex: '\\Delta ' },
    { symbol: 'θ', label: 'θ（西塔）', latex: '\\theta ' },
    { symbol: 'λ', label: 'λ（蘭姆達）', latex: '\\lambda ' },
    { symbol: 'μ', label: 'μ（繆）', latex: '\\mu ' },
    { symbol: 'π', label: 'π（派）', latex: '\\pi ' },
    { symbol: 'σ', label: 'σ（西格瑪）', latex: '\\sigma ' },
    { symbol: 'Ω', label: 'Ω（大寫歐米伽）', latex: '\\Omega ' },
  ] },
  { label: '公式範本與大型運算', choices: [
    { symbol: 'a⁄b', label: '分數', latex: '\\frac{a}{b}', select: [6, 7] },
    { symbol: '√x', label: '平方根', latex: '\\sqrt{x}', select: [6, 7] },
    { symbol: 'xⁿ', label: '次方', latex: 'x^{n}', select: [3, 4] },
    { symbol: 'xₙ', label: '下標', latex: 'x_{n}', select: [3, 4] },
    { symbol: '∑', label: '加總', latex: '\\sum ' },
    { symbol: '∫', label: '積分', latex: '\\int ' },
  ] },
];

export function insertLatexChoice(source: string, choice: LatexChoice, input?: HTMLTextAreaElement | null) {
  const text = input?.value ?? source;
  const start = input?.selectionStart ?? text.length;
  const end = input?.selectionEnd ?? start;
  const [from, to] = choice.select ?? [choice.latex.length, choice.latex.length];
  return { latex: text.slice(0, start) + choice.latex + text.slice(end), start: start + from, end: start + to };
}
