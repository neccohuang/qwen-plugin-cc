// @ts-check
// Small HTML reader: page text, links and images with enough context to choose
// between them. Output is data for the model; nothing here is ever rendered.

const ENTITIES = /** @type {Record<string, string>} */ ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", copy: "©", reg: "®", trade: "™", laquo: "«", raquo: "»", middot: "·", times: "×", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”" });

/** @param {string} s */
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "";
  });
}

/** Decode a response body using the header, a <meta> tag or UTF-8. */
export function decodeBody(/** @type {Buffer} */ body, /** @type {string} */ contentType) {
  const fromHeader = contentType.match(/charset=["']?([\w-]+)/i)?.[1];
  const fromMeta = body.subarray(0, 4096).toString("latin1").match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
  for (const cs of [fromHeader, fromMeta, "utf-8"]) {
    if (!cs) continue;
    try {
      return new TextDecoder(cs).decode(body);
    } catch {} // unknown charset name
  }
  return body.toString("utf8");
}

/** @param {string} tag @returns {Record<string, string>} */
function attributes(tag) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) out[m[1].toLowerCase()] ??= decodeEntities(m[2] ?? m[3] ?? m[4] ?? "").trim();
  return out;
}

/** Largest candidate of a srcset. */
function bestSrcset(/** @type {string | undefined} */ srcset) {
  let best = null;
  let score = -1;
  for (const part of (srcset ?? "").split(/,\s+/)) {
    const [u, d] = part.trim().split(/\s+/);
    const n = parseFloat(d ?? "1") || 1;
    if (u && n > score) [best, score] = [u, n];
  }
  return best;
}

/**
 * Image URLs used by CSS, with the selector they belong to: page backgrounds
 * usually exist only here.
 * @param {string} css @param {string} baseUrl
 * @returns {{ images: {url: string, selector: string}[], imports: string[] }}
 */
export function readCss(css, baseUrl) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const images = new Map();
  const imports = new Set();
  const abs = (/** @type {string} */ u) => {
    try {
      const r = new URL(u.trim(), baseUrl);
      return /^https?:$/.test(r.protocol) ? r.href : null;
    } catch {
      return null;
    }
  };
  for (const m of clean.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi)) {
    const u = abs(m[1]);
    if (u) imports.add(u);
  }
  for (const m of clean.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? "";
    if (/^(data:|#)/i.test(raw) || /\.(woff2?|ttf|otf|eot|css)(\?|#|$)/i.test(raw)) continue;
    const before = clean.slice(Math.max(0, (m.index ?? 0) - 3000), m.index);
    const rule = before.includes("{") ? before.slice(0, before.lastIndexOf("{")) : ""; // a style attribute has no selector
    const selector = /@import[^;]*$/i.test(before) ? null : rule.slice(Math.max(rule.lastIndexOf("}"), rule.lastIndexOf("{"), rule.lastIndexOf(";")) + 1).replace(/\s+/g, " ").trim();
    const u = abs(raw);
    if (u && selector !== null && !/^@font-face/i.test(selector) && !images.has(u)) images.set(u, { url: u, selector: selector.slice(0, 120) });
  }
  return { images: [...images.values()], imports: [...imports] };
}

/**
 * @param {string} html @param {string} baseUrl
 * @returns {{ title: string, text: string, links: {url: string, text: string}[], images: {url: string, alt: string, size: string, section: string}[], stylesheets: string[] }}
 */
export function readHtml(html, baseUrl) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|template|svg)\b[\s\S]*?<\/\1\s*>/gi, " ");
  const base = attributes(clean.match(/<base\b[^>]*>/i)?.[0] ?? "").href;
  const abs = (/** @type {string | null | undefined} */ u) => {
    if (!u) return null;
    try {
      const r = new URL(u, base ? new URL(base, baseUrl) : baseUrl);
      return /^https?:$/.test(r.protocol) ? r.href : null;
    } catch {
      return null;
    }
  };
  const plain = (/** @type {string} */ s) => decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

  /** @type {Map<string, any>} */
  const images = new Map();
  /** @type {Map<string, any>} */
  const links = new Map();
  let section = "";
  const addImage = (/** @type {string | null} */ url, /** @type {any} */ a) => {
    if (!url || images.has(url)) return;
    images.set(url, { url, alt: String(a.alt || a.title || "").slice(0, 200), size: a.width && a.height ? `${a.width}x${a.height}` : "", section });
  };
  for (const m of clean.matchAll(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1\s*>|<a\b([^>]*)>([\s\S]*?)(?=<\/a\s*>|<a\b)|<(img|source|meta|video)\b([^>]*)>/gi)) {
    if (m[1]) section = plain(m[2]).slice(0, 120);
    if (m[3] !== undefined) {
      const url = abs(attributes(m[3]).href);
      if (url && !links.has(url)) links.set(url, { url, text: plain(m[4]).slice(0, 120) });
    }
    if (m[5]) media(m[5], attributes(m[6]));
    else for (const i of (m[2] ?? m[4] ?? "").matchAll(/<(img|source)\b([^>]*)>/gi)) media(i[1], attributes(i[2]));
  }
  function media(/** @type {string} */ tag, /** @type {any} */ a) {
    tag = tag.toLowerCase();
    if (tag === "meta") {
      if (/^(og:image|twitter:image)$/i.test(a.property ?? a.name ?? "")) addImage(abs(a.content), { alt: "page preview image" });
    } else if (tag === "video") addImage(abs(a.poster), { alt: "video poster" });
    // Lazy-loading pages keep the real address in data-* attributes.
    else addImage(abs(bestSrcset(a.srcset ?? a["data-srcset"]) ?? a["data-src"] ?? a["data-original"] ?? (tag === "img" ? a.src : null)), a);
  }

  // Backgrounds: style attributes, lazy-load attributes and <style> blocks.
  const asBackground = (/** @type {string} */ css, /** @type {string} */ where) => {
    for (const i of readCss(css, abs("") ?? baseUrl).images) addImage(i.url, { alt: `CSS background${i.selector || where ? ` of ${i.selector || where}` : ""}` });
  };
  section = "";
  for (const m of clean.matchAll(/<([a-z][\w-]*)\b([^>]*(?:style|data-bg|data-background)[^>]*)>/gi)) {
    const a = attributes(m[2]);
    const where = `${m[1].toLowerCase()}${a.id ? `#${a.id}` : ""}${a.class ? `.${a.class.split(/\s+/)[0]}` : ""}`;
    if (a.style) asBackground(a.style, where);
    for (const k of ["data-bg", "data-background", "data-background-image"]) {
      const v = a[k]?.match(/^url\(/i) ? null : a[k];
      if (v && /[./]/.test(v)) addImage(abs(v), { alt: `CSS background of ${where}` });
      else if (a[k]) asBackground(a[k], where);
    }
  }
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) asBackground(m[1], "");
  const stylesheets = [...clean.matchAll(/<link\b([^>]*)>/gi)].map((m) => attributes(m[1])).filter((a) => /\bstylesheet\b/i.test(a.rel ?? "") || (/preload/i.test(a.rel ?? "") && a.as === "style")).map((a) => abs(a.href)).filter((u) => u !== null);

  const text = decodeEntities(
    clean
      .replace(/<(head|noscript)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<h([1-6])\b[^>]*>/gi, (_, n) => `\n\n${"#".repeat(Number(n))} `)
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<\/(td|th)\s*>/gi, " | ")
      .replace(/<(br|hr|\/?(?:p|div|section|article|header|footer|main|aside|nav|ul|ol|table|tr|h[1-6]|blockquote|pre|figure|figcaption|form))\b[^>]*>/gi, "\n")
      .replace(/<[^>]*>/g, "")
  ).replace(/[ \t\f\r ]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

  return { title: plain(clean.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? ""), text, links: [...links.values()], images: [...images.values()], stylesheets: [...new Set(stylesheets)] };
}
