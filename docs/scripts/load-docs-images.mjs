// Next bundles static image imports. In the link checker, keep their source URLs.
export function load(url, context, nextLoad) {
  const file = new URL(url);
  if (
    file.protocol !== "file:" ||
    !/\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i.test(file.pathname)
  )
    return nextLoad(url, context);
  return {
    format: "module",
    shortCircuit: true,
    source: `export default ${JSON.stringify(file.href)};`,
  };
}
