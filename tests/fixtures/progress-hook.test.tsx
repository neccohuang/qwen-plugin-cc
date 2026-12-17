// Run by tests/integration/progress.test.mjs through `claude plugin test`.
import { expect, test } from "claude-code/testing";

const BAND = { plugin: "qwen", component: "AbovePrompt", requestId: "band", surface: "terminal", props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, bodyColumns: 100 } } as any;
const job = (n: number) => ({ id: `job-${n}`, label: `Qwen fix · editing f${n}.js`, elapsed: `${n}s` });

function engine(on: any, lines: unknown[][], spawned: any[]) {
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  on("process.hookEnv", () => ({ value: { CLAUDE_CODE_SESSION_ID: "s" } }));
  on("process.spawn", async function* (_: any, e: any) {
    spawned.push(e.argv);
    if (spawned.length === 1) {
      const text = lines.map((l) => JSON.stringify(l) + "\n").join("");
      // Pieces are not lines.
      yield { stream: "stdout", text: text.slice(0, 25) };
      yield { stream: "stdout", text: text.slice(25) };
      await held;
    }
    return { value: { code: 0, signal: null } };
  });
  on("tool.call", () => ({ result: {} }));
  on("ui.render", ($: any, e: any) => {
    const { Text } = $.ui.resolve(e);
    return <Text>engine</Text>;
  });
  return () => release();
}
const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 50)); };

test("a companion command shows its jobs until none is active", async ($, on) => {
  const spawned: any[] = [];
  const release = engine(on, [[job(1)], [1, 2, 3, 4, 5].map(job)], spawned);
  await $.tool.call({ tool: "Bash", command: 'node "/p/scripts/qwen-companion.mjs" task' } as any);
  await settle();
  expect(spawned.length).toBe(1);
  expect(String(spawned[0][1]).endsWith("/scripts/progress.mjs")).toBe(true);

  const ui = await $.ui.mount(BAND);
  expect((await ui.findAll({ type: "Progress" })).length).toBe(3);
  expect((await ui.find({ type: "Text", text: /more/ }))?.text).toBe("+2 more Qwen jobs");
  release();
  await settle();
  expect(await ui.find({ type: "Progress" })).toBe(undefined);
  expect((await ui.find({ type: "Text" }))?.text).toBe("engine");
  await ui.unmount();
});

test("other commands start nothing", async ($, on) => {
  const spawned: any[] = [];
  engine(on, [], spawned);
  await $.tool.call({ tool: "Bash", command: "ls" } as any);
  await settle();
  expect(spawned.length).toBe(0);
});
