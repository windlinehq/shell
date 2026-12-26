import { expect, test } from "bun:test";
import type { CliPrompts } from "@windline/sdk";
import { lstat, mkdir, mkdtempDisposable, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../../core/src/cli";
import { PromptCancelled } from "../../core/src/cli-prompts";

test("Shell setup previews existing targets, cancels safely, and rejects stale changes", async () => {
  await using temp = await mkdtempDisposable(join(tmpdir(), "shell-setup-"));
  const home = temp.path;
  const plugins = join(home, "plugins");
  await mkdir(plugins);
  await symlink(resolve(import.meta.dir, ".."), join(plugins, "windline-shell"), "dir");
  const path = join(home, "config.toml");
  const original = `[windline-shell]
timeoutMs = 5000
[windline-shell.targets.local]
type = "local"
[windline-shell.targets.builder]
type = "ssh"
host = "private-target.example"
identityFile = "/private-identity"
[windline-shell.env]
TOKEN = "private-value"
`;
  await writeFile(path, original);

  const output: string[] = [];
  const record = (line: string) => output.push(line);
  let save: () => boolean | Promise<boolean> = () => false;
  let cancel = false;
  let keep = false;
  let allowPrompts = false;
  const prompts: CliPrompts = {
    async select(message, choices) {
      expect(allowPrompts).toBe(true);
      record(JSON.stringify(choices));
      if (cancel) throw new PromptCancelled("Cancelled.");
      if (message === "Windline Shell") return choices.find(choice => choice.value === "setup")!.value;
      expect(choices.map<string>(choice => choice.value).sort()).toEqual(["builder", "local"]);
      return choices.find(choice => choice.value === (keep ? "local" : "builder"))!.value;
    },
    async text(_, options) {
      expect(allowPrompts).toBe(true);
      expect(options?.validate?.("-1")).toBeDefined();
      expect(options?.validate?.("600001")).toBeDefined();
      expect(options?.validate?.("600000")).toBeUndefined();
      return keep ? "" : "250";
    },
    async confirm(message, initialValue) {
      expect(allowPrompts).toBe(true);
      if (message.includes("Agent")) {
        expect(initialValue).toBe(true);
        return keep;
      }
      expect(initialValue).toBe(false);
      expect(output.join("\n")).toContain("local -> builder");
      expect(output.join("\n")).toContain("15000 -> 250");
      expect(output.join("\n")).toContain("On -> Off");
      return save();
    },
    async multiselect() { throw new Error("Unexpected multiselect"); },
    async password() { throw new Error("Unexpected password"); },
  };
  const run = (args: string[], interactive = true) =>
    runCli(["plugin", "shell", ...args], { out: record, err: record }, { home, interactive, pluginPrompts: prompts });

  expect(await run(["setup", "--help"])).toBe(0);
  expect(output.join("\n")).toContain("windline plugin shell setup");
  expect(await run(["setup"], false)).toBe(2);
  expect(await run(["setup", "--json"])).toBe(2);
  expect(await readFile(path, "utf8")).toBe(original);

  allowPrompts = true;
  expect(await run([])).toBe(0);
  expect(await readFile(path, "utf8")).toBe(original);
  keep = true;
  expect(await run(["setup"])).toBe(0);
  expect(output.join("\n")).toContain("already match");
  keep = false;
  cancel = true;
  expect(await run(["setup"])).toBe(130);
  expect(await readFile(path, "utf8")).toBe(original);
  cancel = false;

  const edited = original.replace("5000", "6000");
  save = async () => {
    await writeFile(path, edited);
    return true;
  };
  expect(await run(["setup"])).toBe(1);
  expect(output.join("\n")).toMatch(/Config revision is stale|config.toml changed/);
  expect(await readFile(path, "utf8")).toBe(edited);

  save = () => true;
  expect(await run(["setup"])).toBe(0);
  expect(Bun.TOML.parse(await readFile(path, "utf8"))).toEqual({
    "windline-shell": {
      timeoutMs: 6000,
      defaultTarget: "builder",
      yieldMs: 250,
      notifyOnCompletion: false,
      targets: { local: { type: "local" }, builder: { type: "ssh", host: "private-target.example", identityFile: "/private-identity" } },
      env: { TOKEN: "private-value" },
    },
  });
  expect(output.join("\n")).not.toMatch(/private-target|private-identity|private-value/);
  expect(await lstat(join(home, "data", "windline-shell", "shell.sqlite"), { throwIfNoEntry: false })).toBeUndefined();
});
