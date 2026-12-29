import ConnectionParameters from "pg/lib/connection-parameters.js";

// Compares destinations as DNS does: case-insensitive, with or without the
// root label's trailing dot.
export function destinationKey({ host, port, database }) {
  return JSON.stringify([
    String(host).toLowerCase().replace(/\.$/u, ""),
    String(port),
    database,
  ]);
}

// The destination node-postgres will connect to for a URL. Its parser lets
// query `host` and `port` override the authority, decodes a percent-encoded
// host, and falls back to PGPORT for a URL without a port.
export function driverDestination(url) {
  const parameters = new ConnectionParameters({ connectionString: url });
  return {
    host: parameters.host,
    port: parameters.port,
    database: parameters.database,
  };
}

// U+0000-U+001F or U+007F.
function hasControlCharacter(value) {
  return [...value].some((character) => {
    const code = character.codePointAt(0);
    return code <= 0x1f || code === 0x7f;
  });
}

// The PostgreSQL startup packet is a list of NUL-terminated key and value
// strings, so a control character in any of them can split a value or add a
// key: an application_name of `x\0database\0prod` sends a second database that
// the server uses. Every component is checked on its own, as written and as
// the driver parses it, and one that cannot be decoded fails closed. Returns
// the reason a URL is refused, or null. The reason never contains the value,
// because it can be a password.
export function controlCharacterRefusal(url) {
  let parsed;
  let parameters;
  try {
    parsed = new URL(url);
    parameters = new ConnectionParameters({ connectionString: url });
  } catch {
    return "a value the PostgreSQL driver cannot parse";
  }
  const encoded = [
    ["user", parsed.username],
    ["password", parsed.password],
    ["database", parsed.pathname.slice(1)],
  ];
  const decoded = [...parsed.searchParams].flatMap(([key, value]) => [
    ["query parameter name", key],
    ["query parameter value", value],
  ]);
  for (const [name, value] of encoded) {
    try {
      decoded.push([name, decodeURIComponent(value)]);
    } catch {
      return `an undecodable ${name}`;
    }
  }
  // `password` is not enumerable on ConnectionParameters.
  decoded.push(["password", parameters.password], ...Object.entries(parameters));
  const found = decoded.find(
    ([, value]) => typeof value === "string" && hasControlCharacter(value),
  );
  return found ? `a control character in its ${found[0]}` : null;
}
