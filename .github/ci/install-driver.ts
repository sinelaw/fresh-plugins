// CI install driver. ci.py copies this to ~/.config/fresh/init.ts in a
// throwaway config dir and starts a headless Fresh daemon.
//
// Fresh only lets `fresh --cmd script run` talk to an editor from a terminal
// the editor itself opened (it hands that terminal a capability token), so a
// CI shell cannot drive it from outside. init.ts runs inside the editor with
// the full plugin API, so the driver lives here instead.
//
// For every package in $FRESH_CI_REQUEST it does what a user does: opens the
// package manager's "Install from URL" prompt (prompt type
// "pkg-install-url", owned by the bundled pkg plugin), fills in the source
// and confirms it. Then it writes what the editor actually loaded
// (plugins and plugin commands) to $FRESH_CI_REPORT for ci.py to check.
const editor = getEditor();

const requestPath = editor.getEnv("FRESH_CI_REQUEST");
const reportPath = editor.getEnv("FRESH_CI_REPORT");

interface CiPackage {
  source: string;
  dir: string;
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await editor.delay(250);
  }
  return check();
}

async function installAll(): Promise<void> {
  const report: Record<string, unknown> = {
    api_version: editor.apiVersion(),
    installs: [] as unknown[],
  };
  try {
    const request = JSON.parse(editor.readFile(requestPath!) ?? "null") as {
      packages: CiPackage[];
      timeout_ms: number;
    };
    // The bundled pkg plugin registers its prompt handler while plugins load;
    // wait until its command exists before using its prompt.
    for (let i = 0; i < 40; i++) {
      const cmds = await editor.listCommands();
      if (cmds.some((c) => c.plugin === "pkg")) break;
      await editor.delay(250);
    }

    for (const pkg of request.packages) {
      const manifest = editor.pathJoin(pkg.dir, "package.json");
      editor.startPromptWithInitial("Git URL or local path:", "pkg-install-url", pkg.source);
      editor.executeAction("prompt_confirm");
      const installed = await waitFor(() => editor.fileExists(manifest), request.timeout_ms);
      (report.installs as unknown[]).push({ source: pkg.source, dir: pkg.dir, installed });
      // Let the runtime load (plugin, grammar, theme) finish before the next
      // install opens another prompt.
      await editor.delay(500);
    }

    await editor.delay(2000);
    report.plugins = await editor.listPlugins();
    report.commands = (await editor.listCommands()).filter((c) => c.source === "plugin");
  } catch (e) {
    report.error = String(e);
  }
  editor.writeFile(reportPath!, JSON.stringify(report, null, 2));
}

if (requestPath && reportPath) {
  editor.on("ready", () => {
    installAll();
    return true;
  });
}
