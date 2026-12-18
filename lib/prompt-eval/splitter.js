// Split a prompt into numbered, atomic instructions IN CODE (not by the LLM), so
// every character is accounted for. Each piece keeps its exact text and offsets.
//
//   instruction : any sentence or bullet that is not one of the context kinds below
//                 (biased this way on purpose: a rule wrongly shown as context
//                 would be skipped by the judge; extra instructions are harmless)
//   context     : example lists ("Valid examples: …", "e.g. …"), headings ending
//                 in ":", and single-token fragments
//
// An example sentence that follows an instruction on the same line is attached
// to that instruction ("… mark FAIL. Invalid examples: …" stays one piece), so
// its span is one contiguous piece of the original prompt.

const EXAMPLE_START = /^\s*(?:[-*•▪◦·]\s*)?["'(]?(?:(?:valid|invalid|good|bad|correct|wrong|acceptable|unacceptable|positive|negative|sample)\s+)?(?:examples?|e\.g\.|eg:|for example|for instance|such as|like:)/i;
function contextKind(t) {
  const s = t.trim();
  if (EXAMPLE_START.test(s)) return "example list";
  if (/:\s*$/.test(s) && s.split(/\s+/).length <= 4) return "heading";
  if (/^#{1,6}\s/.test(s) && s.split(/\s+/).length <= 6) return "heading";
  if (s.replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/).filter(Boolean).length <= 1) return "fragment";
  return null;
}
const BULLET = /^\s*(?:[-*•▪◦·]|\d{1,3}[.)]|[a-z][.)]|\(\w{1,3}\))\s+/i;

/** Split one line into sentence spans [start,end) relative to the line. */
function sentenceSpans(line) {
  const spans = [];
  const re = /[.!?](?=\s+["'(]?[A-Z0-9])/g;   // sentence end followed by a capital/digit
  let start = 0, m;
  while ((m = re.exec(line))) {
    const end = m.index + 1;
    // do not split common abbreviations: e.g. i.e. vs. etc. Mr. No.
    const before = line.slice(Math.max(0, end - 5), end).toLowerCase();
    if (/(?:e\.g|i\.e|vs|etc|mr|ms|dr|no|rs)\.$/.test(before)) continue;
    // do not split after a list number or markdown heading number: "1. Foo", "## 2. Bar"
    if (/^\s*(?:#{1,6}\s*)?(?:[-*•]\s*)?\(?[0-9a-z]{1,3}[.)]$/i.test(line.slice(start, end))) continue;
    spans.push([start, end]);
    start = end;
  }
  spans.push([start, line.length]);
  // trim leading whitespace into the span start; drop empty spans
  return spans.map(([s, e]) => { while (s < e && /\s/.test(line[s])) s++; return [s, e]; }).filter(([s, e]) => e > s);
}

/**
 * @param {string} prompt
 * @param {string} keyPrefix e.g. "P1.S2.C3"
 * @returns {{ pieces: Array<{id:string|null,n:number|null,kind:"instruction"|"context",text:string,start:number,end:number,line:number,reason?:string}>, instructions:any[], coverage:{ok:boolean, uncovered:number} }}
 */
export function splitPrompt(prompt, keyPrefix = "") {
  const text = String(prompt ?? "");
  const pieces = [];
  let n = 0, offset = 0;
  const lines = text.split(/(\r?\n)/); // keep separators to track offsets exactly
  let lineNo = 0;
  for (let i = 0; i < lines.length; i++) {
    const part = lines[i];
    if (i % 2 === 1) { offset += part.length; continue; } // newline separator
    lineNo++;
    const lineStart = offset;
    offset += part.length;
    if (!part.trim()) continue; // blank line: nothing to cover
    const bullet = BULLET.exec(part);
    const spans = sentenceSpans(part);
    let current = null;
    spans.forEach(([s, e], idx) => {
      // a leading bullet marker belongs to the first sentence
      if (idx === 0 && bullet && s >= bullet[0].length) s = part.search(/\S/);
      const t = part.slice(s, e);
      const kind = contextKind(t);
      if (!kind) {
        n++;
        current = { id: `${keyPrefix}.I${n}`, n, kind: "instruction", start: lineStart + s, end: lineStart + e, line: lineNo };
        pieces.push(current);
      } else if (current && current.line === lineNo) {
        current.end = lineStart + e;                 // attach to previous rule on the same line
        current.attached = (current.attached || 0) + 1;
      } else {
        current = null;
        pieces.push({ id: null, n: null, kind: "context", start: lineStart + s, end: lineStart + e, line: lineNo, reason: kind });
      }
    });
  }
  for (const p of pieces) p.text = text.slice(p.start, p.end);
  const coverage = checkCoverage(text, pieces);
  return { pieces, instructions: pieces.filter(p => p.kind === "instruction"), coverage };
}

/** Every non-whitespace character must belong to exactly one piece. */
export function checkCoverage(text, pieces) {
  const owner = new Array(text.length).fill(0);
  for (const p of pieces) for (let i = p.start; i < p.end; i++) owner[i]++;
  let uncovered = 0, doubled = 0;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    if (owner[i] === 0) uncovered++;
    if (owner[i] > 1) doubled++;
  }
  return { ok: uncovered === 0 && doubled === 0, uncovered, doubled };
}
