// Markdown to WhatsApp's own formatting.
import { FENCE, closes } from "../markdown.mjs";

// WhatsApp can't escape backticks, so an invisible space keeps ``` in the text from closing the block.
const guard = (text) => text.replace(/`(?=`)/g, "`\u200b");
const monospace = (text) => `\`\`\`\n${guard(text)}\n\`\`\``;

const styled = (text) => text
  .replace(/!?\[([^\]]*)\]\(<?([^\s)>]+)>?(?:\s+"[^"]*")?\)/g, (_all, label, url) => !label || label === url ? url : `${label} (${url})`)
  // \u0001 stands for WhatsApp's bold until the italics are done.
  .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, "\u0001_$1_\u0001")
  .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "\u0001$1\u0001")
  .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, "\u0001$1\u0001")
  .replace(/(?<![\w*\\])\*(?=[^\s*])([^*]*[^\s*])\*(?![\w*])/g, "_$1_")
  .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "~$1~")
  .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, "$1")
  .replaceAll("\u0001", "*");

function inline(text) {
  let out = "", from = 0;
  for (const m of text.matchAll(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g)) {
    const code = m[2].replace(/^ (.*) $/, "$1");
    out += styled(text.slice(from, m.index)) + (code.includes("`") ? `\`\`\` ${guard(code)} \`\`\`` : `\`${code}\``);
    from = m.index + m[0].length;
  }
  return out + styled(text.slice(from));
}

const cells = (row) => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|").replace(/\*\*|`/g, ""));
function table(rows) {
  const body = rows.filter((_row, i) => i !== 1).map(cells);
  const widths = body[0].map((_c, i) => Math.max(...body.map((row) => (row[i] ?? "").length)));
  return monospace(body.map((row) => row.map((c, i) => c.padEnd(widths[i] ?? 0)).join(" | ").trimEnd()).join("\n"));
}

export function format(markdown) {
  const lines = markdown.split("\n"), out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const [, open] = FENCE.exec(line) ?? [];
    if (open) {
      const start = i + 1;
      do i++; while (i < lines.length && !closes(open, lines[i]));
      out.push(monospace(lines.slice(start, i).join("\n")));
    } else if (/^\s*\|/.test(line) && /^\s*\|?[\s:|-]*-[\s:|-]*$/.test(lines[i + 1] ?? "")) {
      const start = i;
      while (/^\s*\|/.test(lines[i + 1] ?? "")) i++;
      out.push(table(lines.slice(start, i + 1)));
    } else if (/^ {0,3}#{1,6} /.test(line)) {
      out.push(`*${inline(line.replace(/^ *#+ +| +#+ *$/g, "")).replace(/\*/g, "")}*`);
    } else if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) {
      out.push("———");
    } else {
      const [, indent, box, text] = /^(\s*)[-*+] (?:\[([ xX])\] )?(.*)$/.exec(line) ?? [];
      out.push(text === undefined ? inline(line) : `${indent}- ${box ? (box === " " ? "☐ " : "☑ ") : ""}${inline(text)}`);
    }
  }
  return out.join("\n");
}
