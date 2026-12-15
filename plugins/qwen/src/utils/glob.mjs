// @ts-check
// Tiny glob matcher (gitignore-ish subset) for scope checks: `*` matches within
// a path segment, `**` matches across segments, `?` one char. A pattern with no
// slash and no wildcard also matches a directory prefix ("src" ~ "src/**").

/** @param {string} file @param {string} pattern */
export function minimatch(file, pattern) {
  const f = file.replace(/^\.\//, "");
  let p = pattern.replace(/^\.\//, "");
  if (!/[*?]/.test(p)) {
    p = p.replace(/\/+$/, "");
    return f === p || f.startsWith(`${p}/`);
  }
  let re = "^";
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "*") {
      if (p[i + 1] === "*") {
        i++;
        if (p[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  re += "$";
  return new RegExp(re).test(f);
}
