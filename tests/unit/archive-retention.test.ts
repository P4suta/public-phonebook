import {
  type ArchiveObject,
  applyArchiveRetention,
  archiveRetention,
  type RetentionKey,
} from "@public-phonebook/cloudflare/archive-retention";
import { controlKeys } from "@public-phonebook/cloudflare/control-store";
import {
  environments,
  releaseControl,
} from "@public-phonebook/directory/environment";
import { describe, expect, it, vi } from "vitest";

const control = releaseControl.bucket;
const delivery = environments.production.bucket;
const shared = controlKeys.blob("a".repeat(64));
const obsolete = controlKeys.blob("b".repeat(64));
const source = controlKeys.collectionCache("c".repeat(64));
const archive = `${"d".repeat(64)}/${"e".repeat(64)}/directory.tsv.br`;
const draft = `${"d".repeat(64)}/${"f".repeat(64)}/contacts.csv.gz`;
const generated = new Set([shared, obsolete]);
const protectedKeys = [
  { bucket: control, key: shared },
  { bucket: delivery, key: draft },
] as const;

function object(bucket: RetentionKey["bucket"], key: string): ArchiveObject {
  return { bucket, key, bytes: 10 };
}

const objects = [
  object(control, shared),
  object(control, obsolete),
  object(control, source),
  object(delivery, archive),
  object(delivery, draft),
];
const approval = [
  { bucket: control, key: obsolete },
  { bucket: delivery, key: archive },
] as const;

describe("archive retention", () => {
  it("keeps a shared blob, source originals, and an archive in preparation", () => {
    const plan = archiveRetention(objects, generated, protectedKeys);
    expect(plan.removable).toEqual([
      object(control, obsolete),
      object(delivery, archive),
    ]);
  });

  it("resumes an interrupted deletion after inspecting the remaining keys", async () => {
    let inventory = objects;
    const inspect = async (): Promise<ReturnType<typeof archiveRetention>> =>
      archiveRetention(inventory, generated, protectedKeys);
    const remove = vi.fn(async (item: RetentionKey): Promise<void> => {
      if (item.key === archive) throw new Error("Unavailable");
      inventory = inventory.filter(({ key }) => key !== item.key);
    });
    await expect(
      applyArchiveRetention(approval, inspect, remove),
    ).rejects.toThrow("Unavailable");
    const retry = vi.fn(async (): Promise<void> => {});
    await expect(
      applyArchiveRetention(approval, inspect, retry),
    ).resolves.toEqual({
      deleted: [approval[1]],
      alreadyMissing: [approval[0]],
    });
    expect(retry).toHaveBeenCalledExactlyOnceWith(approval[1]);
  });

  it("refuses new, omitted, or newly protected keys before deleting anything", async () => {
    const remove = vi.fn(async (): Promise<void> => {});
    await expect(
      applyArchiveRetention(
        [approval[0]],
        async () => archiveRetention(objects, generated, protectedKeys),
        remove,
      ),
    ).rejects.toThrow("differs from the approved keys");
    await expect(
      applyArchiveRetention(
        approval,
        async () =>
          archiveRetention(objects, generated, [...protectedKeys, approval[0]]),
        remove,
      ),
    ).rejects.toThrow("differs from the approved keys");
    expect(remove).not.toHaveBeenCalled();
  });
});
