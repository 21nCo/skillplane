import type { CanonicalBundle } from "@skillplane/storage";
import type { PoolClient } from "pg";

export async function insertSkillVersionFiles(
  client: PoolClient,
  workspaceId: string,
  versionId: string,
  files: CanonicalBundle["manifest"]["files"],
  objectKey: string,
): Promise<void> {
  await client.query(
    `INSERT INTO skill_version_files
       (id, workspace_id, skill_version_id, path, content_type,
        byte_size, sha256, r2_object_key)
     SELECT *
     FROM unnest(
       $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
       $6::bigint[], $7::text[], $8::text[]
     )`,
    [
      files.map(() => `skill-file:${crypto.randomUUID()}`),
      files.map(() => workspaceId),
      files.map(() => versionId),
      files.map((file) => file.path),
      files.map((file) => file.mediaType),
      files.map((file) => file.byteSize),
      files.map((file) => file.sha256),
      files.map(() => objectKey),
    ],
  );
}
