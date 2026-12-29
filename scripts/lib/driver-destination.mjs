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
