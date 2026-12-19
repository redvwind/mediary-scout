/**
 * Tolerant HTML tag scanner for third-party subtitle sites.
 *
 * Third-party pages are not ours: attribute order, quote style and stray `>`
 * inside attribute values change without notice. Regexes that assume
 * `<a href="…">` break the moment a class appears before href, or the page
 * switches to single quotes. This scanner finds the tag boundary properly
 * (quoted values may contain `>`), then reads attributes by name — so parsing
 * depends only on the tag name and an attribute name, never on their order.
 */
export interface HtmlTag {
  /** Attribute names lower-cased; values raw (HTML entities not decoded here). */
  attrs: Record<string, string>;
  /** Index of the opening `<`. */
  start: number;
  /** Index just past the closing `>`. */
  end: number;
}

const WHITESPACE = /\s/;
const ATTR_NAME_STOP = /[\s=/>]/;
const UNQUOTED_VALUE_STOP = /[\s>]/;

/** Next `<tagName …>` at or after `fromIndex`, or null. */
export function findNextTag(html: string, tagName: string, fromIndex = 0): HtmlTag | null {
  const re = new RegExp(`<${tagName}(?=[\\s/>])`, "gi");
  re.lastIndex = fromIndex;
  const head = re.exec(html);
  if (!head) return null;
  const start = head.index;
  let i = start + head[0].length;
  const attrs: Record<string, string> = {};

  while (i < html.length) {
    while (i < html.length && WHITESPACE.test(html[i]!)) i += 1;
    if (i >= html.length) return null;
    const ch = html[i]!;
    if (ch === ">") return { attrs, start, end: i + 1 };
    if (ch === "/" && html[i + 1] === ">") return { attrs, start, end: i + 2 };

    const nameStart = i;
    while (i < html.length && !ATTR_NAME_STOP.test(html[i]!)) i += 1;
    const rawName = html.slice(nameStart, i);
    if (!rawName) {
      // Stray punctuation inside the tag; skip it rather than spin.
      i += 1;
      continue;
    }
    const name = rawName.toLowerCase();
    while (i < html.length && WHITESPACE.test(html[i]!)) i += 1;
    if (html[i] !== "=") {
      if (!(name in attrs)) attrs[name] = "";
      continue;
    }
    i += 1;
    while (i < html.length && WHITESPACE.test(html[i]!)) i += 1;

    let value = "";
    const quote = html[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valueStart = i;
      while (i < html.length && html[i] !== quote) i += 1;
      if (i >= html.length) return null; // unterminated quote → malformed tag
      value = html.slice(valueStart, i);
      i += 1;
    } else {
      const valueStart = i;
      while (i < html.length && !UNQUOTED_VALUE_STOP.test(html[i]!)) i += 1;
      value = html.slice(valueStart, i);
    }
    if (!(name in attrs)) attrs[name] = value;
  }
  return null;
}

/** True when the tag's class attribute contains `token` as a whole class. */
export function hasClassToken(tag: HtmlTag, token: string): boolean {
  const cls = tag.attrs.class;
  if (!cls) return false;
  return cls.split(/\s+/).includes(token);
}

/** Raw inner HTML following `tag` up to its closing tag, capped at `maxLength`. */
export function textAfterTag(html: string, tag: HtmlTag, tagName: string, maxLength = 400): string | null {
  const close = html.indexOf(`</${tagName}`, tag.end);
  if (close === -1) return null;
  return html.slice(tag.end, Math.min(close, tag.end + maxLength));
}
