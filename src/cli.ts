import type { CliDocSpec, ConfigPatch, PluginRunInvocation } from "@windline/sdk";
import { MAX_YIELD_MS, readShellConfig } from "./config.js";

const doc: CliDocSpec = {
  title: "Windline Shell",
  command: "windline plugin shell",
  sections: [{ title: "Configuration", commands: [{
    name: "setup",
    hint: "Choose the default execution target, yield time, and completion notifications",
    tip: "Run in a terminal. Choose from configured targets by name and review changes before saving.",
  }] }],
};

export async function run({ args: input, cli, context, token, userId }: PluginRunInvocation) {
  if (!cli) throw new Error("Update Windline Core to use the Shell CLI.");
  const { io, prompts } = cli;
  try {
    const help = cli.parseHelpTopic(input, doc);
    if (help) {
      const message = cli.renderHelp(doc, help);
      if (!message) return cli.printUsageError("Unknown help topic.", doc);
      io.out(message);
      return 0;
    }
    if (userId !== "root") throw new Error("Run this command from the local Windline CLI.");
    const args = input.length || !cli.interactive ? input : await cli.browseMenu(doc);
    if (!args) return 0;
    if (args[0] !== "setup") return cli.printUsageError("Choose setup.", doc);
    if (args.length !== 1 || !cli.interactive) {
      return cli.printUsageError("Run setup in a terminal without options.", doc, ["setup"]);
    }

    const { revision } = await context.config.describe(token, context.name);
    const current = readShellConfig(context.config.get());
    const defaultTarget = await prompts.select("Default execution target", [
      { value: current.defaultTarget, hint: "Current default" },
      ...Object.keys(current.targets).filter(name => name !== current.defaultTarget).map(value => ({ value })),
    ]);
    const wait = await prompts.text("How many milliseconds should Shell wait before returning a job ID? (0 returns immediately)", {
      placeholder: String(current.yieldMs),
      defaultValue: String(current.yieldMs),
      allowEmpty: true,
      validate: value => value === "" || (/^\d+$/.test(value) && Number(value) <= MAX_YIELD_MS)
        ? undefined : `Enter a whole number from 0 to ${MAX_YIELD_MS}. Use 0 to return immediately.`,
    });
    const yieldMs = wait === "" ? current.yieldMs : Number(wait);
    const notifyOnCompletion = await prompts.confirm("Should completed background jobs wake the Agent session?", current.notifyOnCompletion);

    const patch = {
      ...(defaultTarget !== current.defaultTarget ? { defaultTarget } : {}),
      ...(yieldMs !== current.yieldMs ? { yieldMs } : {}),
      ...(notifyOnCompletion !== current.notifyOnCompletion ? { notifyOnCompletion } : {}),
    } satisfies ConfigPatch;
    const changes: [string, string][] = [];
    if (patch.defaultTarget !== undefined) changes.push(["Default execution target", `${current.defaultTarget} -> ${defaultTarget}`]);
    if (patch.yieldMs !== undefined) changes.push(["Yield time (ms)", `${current.yieldMs} -> ${yieldMs}`]);
    if (patch.notifyOnCompletion !== undefined) changes.push(["Completion notifications", notifyOnCompletion ? "Off -> On" : "On -> Off"]);
    if (!changes.length) {
      io.out("Shell defaults already match your choices.");
      return 0;
    }

    io.out(cli.keyValues(changes));
    if (!await prompts.confirm("Save these Shell defaults?", false)) {
      io.out("Shell setup cancelled.");
      return 0;
    }
    await context.config.patch(token, context.name, revision, patch);
    io.out("Saved Shell defaults for future calls. Run windline config validate to check the saved file.");
    return 0;
  } catch (error) {
    return cli.printError(error);
  }
}
