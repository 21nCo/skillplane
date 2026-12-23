/**
 * The candidate URLs of a `srcset` value, in order, split by the HTML source-set rules: a
 * URL runs to the next white space, so commas inside it (a `data:` image) stay part of it.
 */
export function srcsetUrls(srcset) {
  const urls = [];
  let rest = srcset;
  for (;;) {
    rest = rest.replace(/^[\t\n\f\r ,]+/, "");
    if (!rest) return urls;
    let [url] = /^[^\t\n\f\r ]+/.exec(rest);
    rest = rest.slice(url.length);
    if (url.endsWith(",")) {
      // The commas end the candidate, so it has no descriptor.
      while (url.endsWith(",")) url = url.slice(0, -1);
    } else {
      // Skip the descriptor, up to the next comma outside parentheses.
      const [descriptor] = /^(?:[^(,]|\([^)]*\)?)*/.exec(rest);
      rest = rest.slice(descriptor.length);
    }
    urls.push(url);
  }
}
