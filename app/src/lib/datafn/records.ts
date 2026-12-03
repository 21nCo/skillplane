export type DatafnRecord = Readonly<Record<string, unknown>>;

export function requiredString(row: DatafnRecord, field: string): string {
  const value = row[field];
  if (typeof value !== "string") {
    throw new Error(`DataFn returned an invalid ${field} field`);
  }
  return value;
}

export function optionalString(row: DatafnRecord, field: string): string | null {
  const value = row[field];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(`DataFn returned an invalid ${field} field`);
  }
  return value;
}

export function dateString(row: DatafnRecord, field: string): string {
  const value = row[field];
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  throw new Error(`DataFn returned an invalid ${field} field`);
}

export function optionalDateString(row: DatafnRecord, field: string): string | null {
  return row[field] === null || row[field] === undefined
    ? null
    : dateString(row, field);
}

export function recordValue(row: DatafnRecord, field: string): Record<string, unknown> {
  const value = row[field];
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
