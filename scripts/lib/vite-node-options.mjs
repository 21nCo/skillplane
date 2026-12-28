const asyncContextFrame = "--experimental-async-context-frame";

export function viteNodeOptions(
  nodeOptions = "",
  allowedFlags = process.allowedNodeEnvironmentFlags,
) {
  if (!allowedFlags.has(asyncContextFrame)) return nodeOptions;

  // NODE_OPTIONS uses spaces between arguments and double quotes for values with spaces.
  const options = nodeOptions.match(/(?:[^" ]|"(?:[^"\\]|\\.)*")+/g) ?? [];
  const alreadySet = options.some((option) => {
    const [name] = option.replaceAll('"', "").replaceAll("_", "-").split("=", 1);
    return name === asyncContextFrame || name === "--no-experimental-async-context-frame";
  });
  return alreadySet ? nodeOptions : [nodeOptions, asyncContextFrame].filter(Boolean).join(" ");
}
