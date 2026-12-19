// Run before migrations. Local development and PR builds need no deployment variables.
const mode = process.argv[2];
if (mode !== "production" && mode !== "preview") {
  throw new Error("Expected production or preview");
}

function requireHostname(name) {
  const value = process.env[name] ?? "";
  const labels = value.split(".");
  if (
    value.length > 253 ||
    labels.length < 2 ||
    /^\d+$/.test(labels.at(-1)) ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  ) {
    throw new Error(`Set ${name} to a hostname without a scheme, port or path`);
  }
}

requireHostname("ACCESS_TEAM_DOMAIN");
if (!/^\S+$/.test(process.env.ACCESS_AUD ?? "")) {
  throw new Error("Set ACCESS_AUD to the Access application audience tag");
}
if (mode === "production") requireHostname("TAYORI_APP_HOSTNAME");
