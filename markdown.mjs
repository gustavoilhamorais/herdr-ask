// What splitting and formatting Markdown have in common.
export const FENCE = /^ {0,3}(`{3,}(?!.*`)|~{3,})(.*)$/;

/** Whether `line` closes the code block that the fence `open` started. */
export function closes(open, line) {
  const [, mark, info] = FENCE.exec(line) ?? [];
  return Boolean(mark) && mark[0] === open[0] && mark.length >= open.length && !info.trim();
}

/** The code block still open after `text`, or null. */
export function openFence(text) {
  let open = null;
  for (const line of text.split("\n")) {
    const [, mark, info] = FENCE.exec(line) ?? [];
    if (!mark) continue;
    if (!open) open = { mark, info: info.trim().slice(0, 20) };
    else if (closes(open.mark, line)) open = null;
  }
  return open;
}

/** Splits Markdown into parts of up to `limit` characters: at a heading, a paragraph or a line. Loses nothing. */
export function split(text, limit) {
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    const room = limit - 80; // Leaves space to close a code block.
    const cuts = { heading: 0, paragraph: 0, line: 0 };
    let position = 0, open = null;
    for (const line of rest.slice(0, room).split("\n")) {
      if (position) {
        cuts.line = position;
        if (!open && /^#{1,6} /.test(line)) cuts.heading = position;
        else if (!open && rest.slice(0, position).endsWith("\n\n")) cuts.paragraph = position;
      }
      const [, mark] = FENCE.exec(line) ?? [];
      if (mark && !open) open = mark;
      else if (open && closes(open, line)) open = null;
      position += line.length + 1;
    }
    // A cut too close to the start would leave a tiny message.
    let cut = [cuts.heading, cuts.paragraph, cuts.line].find((c) => c > room / 3) ?? room;
    if (cut === room && /[\ud800-\udbff]/.test(rest[cut - 1])) cut--;
    const part = rest.slice(0, cut);
    const block = openFence(part);
    // An absurdly long fence isn't worth repeating.
    const again = block && block.mark.length < 40 ? block : null;
    parts.push(again ? `${part.replace(/\n$/, "")}\n${again.mark}` : part.trimEnd());
    rest = (again ? `${again.mark}${again.info}\n` : "") + rest.slice(cut);
  }
  return rest.trim() ? [...parts, rest] : parts;
}
