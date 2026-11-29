import { directoryDeltaFilePattern } from "@public-phonebook/directory/directory-delta";
import {
  environments,
  releaseControl,
} from "@public-phonebook/directory/environment";
import {
  DatasetFileNameSchema,
  DigestSchema,
} from "@public-phonebook/directory/models";
import { searchIndexFile } from "@public-phonebook/directory/search-index";
import { rankingArtifactFile } from "@public-phonebook/directory/search-ranking-artifact";
import * as v from "valibot";

export const retentionBuckets = [
  releaseControl.bucket,
  environments.production.bucket,
] as const;

export const RetentionKeySchema = v.strictObject({
  bucket: v.picklist(retentionBuckets),
  key: v.string(),
});
export type RetentionKey = v.InferOutput<typeof RetentionKeySchema>;
export interface ArchiveObject extends RetentionKey {
  readonly bytes: number;
}

export function isArchiveKey(key: string): boolean {
  const [snapshot, digest, file, extra] = key.split("/");
  return (
    v.is(DigestSchema, snapshot) &&
    extra === undefined &&
    ((digest === "manifest.json" && file === undefined) ||
      (v.is(DigestSchema, digest) &&
        file !== undefined &&
        (file === "manifest.json" ||
          v.is(DatasetFileNameSchema, file) ||
          directoryDeltaFilePattern.test(file) ||
          file === searchIndexFile ||
          file === rankingArtifactFile)))
  );
}

function identity({ bucket, key }: RetentionKey): string {
  return `${bucket}/${key}`;
}

interface ArchiveRetention {
  readonly objects: readonly ArchiveObject[];
  readonly removable: readonly ArchiveObject[];
  readonly protectedKeys: ReadonlySet<string>;
  readonly generatedControl: ReadonlySet<string>;
}

function generated(
  object: RetentionKey,
  generatedControl: ReadonlySet<string>,
): boolean {
  return object.bucket === releaseControl.bucket
    ? generatedControl.has(object.key)
    : isArchiveKey(object.key);
}

export function archiveRetention(
  objects: readonly ArchiveObject[],
  generatedControl: ReadonlySet<string>,
  protectedKeys: readonly RetentionKey[],
): ArchiveRetention {
  const protectedIdentities = new Set(protectedKeys.map(identity));
  return {
    objects,
    removable: objects.filter(
      (object) =>
        generated(object, generatedControl) &&
        !protectedIdentities.has(identity(object)),
    ),
    protectedKeys: protectedIdentities,
    generatedControl,
  };
}

export async function applyArchiveRetention(
  approval: readonly RetentionKey[],
  inspect: () => Promise<ArchiveRetention>,
  remove: (key: RetentionKey) => Promise<void>,
): Promise<{
  readonly deleted: readonly RetentionKey[];
  readonly alreadyMissing: readonly RetentionKey[];
}> {
  const { objects, removable, protectedKeys, generatedControl } =
    await inspect();
  const present = new Set(objects.map(identity));
  const eligible = new Set(removable.map(identity));
  const approved = new Set(approval.map(identity));
  if (
    approved.size !== approval.length ||
    removable.some((object) => !approved.has(identity(object))) ||
    approval.some((object) => {
      const id = identity(object);
      return (
        !generated(object, generatedControl) ||
        protectedKeys.has(id) ||
        (present.has(id) && !eligible.has(id))
      );
    })
  )
    throw new Error(
      "The recomputed deletion plan differs from the approved keys",
    );

  const deleted = approval.filter((object) => present.has(identity(object)));
  for (const object of deleted) await remove(object);
  return {
    deleted,
    alreadyMissing: approval.filter((object) => !present.has(identity(object))),
  };
}
