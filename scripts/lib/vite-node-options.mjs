const asyncContextFrame = "--experimental-async-context-frame";

export function viteNodeOptions(
  nodeOptions = "",
  allowedFlags = process.allowedNodeEnvironmentFlags,
) {
  if (!allowedFlags.has(asyncContextFrame)) return nodeOptions;

  // NODE_OPTIONS uses spaces between arguments and double quotes for values with spaces.
  const options = nodeOptions.match(/(?:[^" ]|"(?:[^"\\]|\\[\s\S])*")+/g) ?? [];
  const alreadySet = options.some((option) => {
    const decoded = option.replace(/"((?:[^"\\]|\\[\s\S])*)"/g, (_, quoted) =>
      quoted.replace(/\\([\s\S])/g, "$1"),
    );
    const [name] = decoded.replaceAll("_", "-").split("=", 1);
    return (
      name === asyncContextFrame || name === "--no-experimental-async-context-frame"
    );
  });
  return alreadySet
    ? nodeOptions
    : [nodeOptions, asyncContextFrame].filter(Boolean).join(" ");
}
