// @ts-check
// Stops a web job that only guesses. Models tend to forget an instruction such
// as "ask after three failed attempts", so the tools themselves keep count.

/** Failures since the last success before counting matters at all. */
const MIN_FAILURES = 3;
const REMIND_AFTER = 8;
const STOP_AFTER = 14;

const REMINDER = "[plugin] No progress since the last success. Stop guessing. If you do not know the rule or the address, finish now and ask: put QUESTION_TYPE, QUESTION and TRIED in your final message.";
const STOPPED = "[plugin] Stopped: too many attempts without progress, so the tools are switched off. Write your final message now. Include QUESTION_TYPE: technical, then QUESTION: what you need to know, with the exact values, then TRIED: what you tried.";

/**
 * @template {Record<string, (args: any) => Promise<string>>} T
 * @param {T} tools @returns {T}
 */
export function withProgressLimit(tools) {
  const opened = new Set();
  let calls = 0;
  let failures = 0;
  const wrap = (/** @type {string} */ name, /** @type {(args: any) => Promise<string>} */ fn) => async (/** @type {any} */ args) => {
    if (failures >= MIN_FAILURES && calls >= STOP_AFTER) throw new Error(STOPPED);
    calls++;
    const note = () => (failures >= MIN_FAILURES && calls >= REMIND_AFTER ? `\n\n${REMINDER}` : "");
    try {
      const text = await fn(args);
      // Progress is a page not seen before or a saved file; running scripts is not.
      const progress = name === "fetch_page" ? !opened.has(args?.url) && !/^The site answered with HTTP [45]/m.test(text) : name === "download" && /\b[1-9]\d* saved/.test(text);
      if (name === "fetch_page") opened.add(args?.url);
      if (progress) calls = failures = 0;
      else if (name === "download") failures++;
      return text + note();
    } catch (err) {
      if (name !== "process_file") failures++;
      throw new Error(/** @type {Error} */ (err).message + note());
    }
  };
  return /** @type {T} */ (Object.fromEntries(Object.entries(tools).map(([name, fn]) => [name, wrap(name, fn)])));
}
