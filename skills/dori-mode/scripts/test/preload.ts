// The suite also runs inside a Dori's own sessions (a lane's Done signal is often `bun test`), whose env carries that
// home's DORI_* settings: its state dir, its config, its Slack token file. Every test builds the home it needs, so none
// of the caller's may reach it.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("DORI_")) delete process.env[name];
}
