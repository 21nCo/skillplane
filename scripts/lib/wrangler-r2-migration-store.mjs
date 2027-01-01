import { createR2ObjectRequests } from "./r2-conditional-create.mjs";

const bucketPattern = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u;

function objectKey(value) {
  if (!/^(?:migration-drill\/\d+\/)?(?:workspaces|public)\/[A-Za-z0-9:_./-]{1,1000}$/u.test(value)) {
    throw new Error("Workspace bundle object key is invalid");
  }
  if (value.split("/").some((segment) => segment === "." || segment === ".."))
    throw new Error("Workspace bundle object key is invalid");
  return value;
}

export function requireBucketName(value, label) {
  if (typeof value !== "string" || !bucketPattern.test(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value;
}

/** Provider adapter used only by the operator-controlled copy/verify workflow. */
export class WranglerR2MigrationStore {
  constructor(bucket, { conditionalWriter, environment, transport } = {}) {
    this.conditionalWriter = conditionalWriter;
    this.bucket = requireBucketName(bucket, "R2 bucket name");
    this.environment = environment;
    this.transport = transport;
  }

  get requests() {
    return (this.objectRequests ??= createR2ObjectRequests(this.environment, this.transport));
  }

  async read(keyOrInput) {
    const key = typeof keyOrInput === "string" ? keyOrInput : keyOrInput?.key;
    const value = await this.readIfPresent(key);
    if (!value) throw new Error(`Could not read ${this.bucket}/${key}`);
    return value;
  }

  async readIfPresent(key) {
    return this.requests.read(this.bucket, objectKey(key));
  }

  async put(key, bytes) {
    await this.requests.put(this.bucket, objectKey(key), bytes);
  }

  async putIfAbsent(input) {
    const key = objectKey(input.key);
    const write = this.conditionalWriter ?? this.requests.putIfAbsent;
    const result = await write(this.bucket, key, input.bytes);
    if (result === "exists") {
      const existing = await this.read(key);
      if (
        existing.byteLength !== input.bytes.byteLength ||
        existing.some((byte, index) => byte !== input.bytes[index])
      ) {
        throw new Error(`R2_MIGRATION_OBJECT_CONFLICT:${key}`);
      }
    }
    return result;
  }

  async delete(key) {
    await this.requests.delete(this.bucket, objectKey(key));
  }
}
