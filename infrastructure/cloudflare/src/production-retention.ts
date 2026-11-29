import { isDeepStrictEqual } from "node:util";
import {
  type ArchiveObject,
  archiveRetention,
  type RetentionKey,
} from "@public-phonebook/cloudflare/archive-retention";
import { readBasePin } from "@public-phonebook/cloudflare/collection-store";
import {
  type ControlStore,
  controlKeys,
  type R2ControlStore,
  readObject,
  sha256Hex,
} from "@public-phonebook/cloudflare/control-store";
import {
  type DatasetVersion,
  databaseSnapshot,
  deployedDatasetVersions,
} from "@public-phonebook/cloudflare/release-provider";
import {
  datasetFiles,
  pendingDataset,
  type RetainedManifest,
  RetainedManifestSchema,
} from "@public-phonebook/cloudflare/remote-data";
import { readShippedSnapshots } from "@public-phonebook/data/shipped-snapshots";
import {
  datasetFileListing,
  directoryDeltaListing,
  manifestObjectKey,
  ProductionDatasetManifestSchema,
} from "@public-phonebook/directory/dataset-storage";
import { directoryArchiveFile } from "@public-phonebook/directory/directory-archive";
import { directoryDeltaFilePattern } from "@public-phonebook/directory/directory-delta";
import {
  environments,
  releaseControl,
} from "@public-phonebook/directory/environment";
import { DatasetFileNameSchema } from "@public-phonebook/directory/models";
import * as v from "valibot";
import { productionDataset } from "../dataset.ts";

const controlBucket = releaseControl.bucket;
const deliveryBucket = environments.production.bucket;
const controlManifestPattern =
  /^datasets\/([a-f0-9]{64})\/manifest\.ready\.json$/u;
const decoder = new TextDecoder();

export interface RetentionStores {
  readonly control: R2ControlStore;
  readonly delivery: R2ControlStore;
}

interface ManifestObject {
  readonly digest: string;
  readonly value: unknown;
  readonly manifest: RetainedManifest;
}

interface ServingManifest extends ManifestObject {
  readonly version: DatasetVersion;
  readonly key: string;
}

type PublicManifest = v.InferOutput<typeof ProductionDatasetManifestSchema>;

interface ProductionRetention {
  readonly plan: ReturnType<typeof archiveRetention>;
  readonly current: ServingManifest;
  readonly previous: ServingManifest;
  readonly pending: readonly string[];
  readonly publicManifest: PublicManifest;
}

function archiveKey(
  snapshot: string,
  file: { readonly sha256: string; readonly file: string },
): string {
  return `${snapshot}/${file.sha256}/${file.file}`;
}

async function readManifest(
  store: ControlStore,
  key: string,
  expectedDigest: string | null,
): Promise<ManifestObject> {
  const object = await readObject(store, key);
  if (!object) throw new Error(`Missing retained manifest: ${key}`);
  const digest = sha256Hex(object.body);
  if (expectedDigest !== null && digest !== expectedDigest)
    throw new Error(`The retained manifest differs from its digest: ${key}`);
  const value: unknown = JSON.parse(decoder.decode(object.body));
  return { digest, value, manifest: v.parse(RetainedManifestSchema, value) };
}

async function servingManifest(
  store: ControlStore,
  version: DatasetVersion,
): Promise<ServingManifest> {
  const snapshot = await databaseSnapshot(version.databaseId);
  const key = manifestObjectKey(snapshot, version.manifestSha256 ?? undefined);
  const result = await readManifest(store, key, version.manifestSha256);
  if (result.manifest.snapshot !== snapshot)
    throw new Error(
      `The D1 snapshot differs from its manifest: ${version.versionId}`,
    );
  return { ...result, version, key };
}

function nativeArchive(
  manifest: RetainedManifest,
): RetainedManifest["files"][number] {
  const archive = manifest.files.find(
    (file) => file.file === directoryArchiveFile,
  );
  if (!archive)
    throw new Error(`No native archive for snapshot ${manifest.snapshot}`);
  return archive;
}

async function verifyArchive(
  store: ControlStore,
  key: string,
  file: { readonly sha256: string; readonly bytes: number },
): Promise<void> {
  const object = await readObject(store, key);
  if (
    !object ||
    object.body.length !== file.bytes ||
    sha256Hex(object.body) !== file.sha256
  )
    throw new Error(`The protected archive differs from its manifest: ${key}`);
}

export async function inspectProductionRetention(
  stores: RetentionStores,
  selected: readonly string[],
): Promise<ProductionRetention> {
  const [controlObjects, deliveryObjects, live, base, shipped, preparing] =
    await Promise.all([
      stores.control.list(),
      stores.delivery.list(),
      deployedDatasetVersions("production"),
      readBasePin(),
      readShippedSnapshots(),
      pendingDataset(stores.control),
    ]);
  if (
    live.current.databaseId !== productionDataset.databaseId ||
    live.current.manifestSha256 !== productionDataset.manifestSha256
  )
    throw new Error(
      "The active Worker dataset differs from the production pin on main",
    );
  if (!live.previous)
    throw new Error("The Worker deployment history has no preceding dataset");
  const [current, previous] = await Promise.all([
    servingManifest(stores.delivery, live.current),
    servingManifest(stores.delivery, live.previous),
  ]);
  if (
    current.manifest.snapshot !== productionDataset.snapshot ||
    current.manifest.databaseSha256 !== productionDataset.databaseSha256
  )
    throw new Error(
      "The active Worker dataset differs from the production pin on main",
    );
  const publicManifest = v.parse(
    ProductionDatasetManifestSchema,
    current.value,
  );
  const controlInventory = new Map(
    controlObjects.map(({ key, bytes }) => [key, bytes]),
  );
  const deliveryInventory = new Map(
    deliveryObjects.map(({ key, bytes }) => [key, bytes]),
  );
  const protectedKeys: RetentionKey[] = [];
  function protect(
    bucket: RetentionKey["bucket"],
    key: string,
    bytes?: number,
    allowMissing = false,
  ): void {
    protectedKeys.push({ bucket, key });
    const present = (
      bucket === controlBucket ? controlInventory : deliveryInventory
    ).get(key);
    if (present === undefined && allowMissing) return;
    if (present === undefined || (bytes !== undefined && present !== bytes))
      throw new Error(
        `Missing or mismatched protected object: ${bucket}/${key}`,
      );
  }

  const known = new Map<string, RetainedManifest>();
  const generated = new Set<string>();
  for (const object of controlObjects) {
    const digest = controlManifestPattern.exec(object.key)?.[1];
    if (!digest) continue;
    const { manifest } = await readManifest(stores.control, object.key, digest);
    known.set(digest, manifest);
    generated.add(controlKeys.blob(manifest.databaseSha256));
    for (const file of datasetFiles(manifest))
      generated.add(controlKeys.blob(file.sha256));
  }

  function storedManifest(digest: string): RetainedManifest {
    const manifest = known.get(digest);
    if (!manifest)
      throw new Error(`Missing protected control manifest: ${digest}`);
    return manifest;
  }
  function protectBundle(digest: string): RetainedManifest {
    const manifest = storedManifest(digest);
    protect(controlBucket, controlKeys.dataset(digest, "catalog.json"));
    protect(controlBucket, controlKeys.blob(manifest.databaseSha256));
    for (const file of datasetFiles(manifest))
      protect(controlBucket, controlKeys.blob(file.sha256), file.bytes);
    return manifest;
  }
  function protectDelivery(
    manifest: RetainedManifest,
    key: string,
    allowMissing = false,
  ): void {
    protect(deliveryBucket, key, undefined, allowMissing);
    for (const file of datasetFiles(manifest))
      protect(
        deliveryBucket,
        archiveKey(manifest.snapshot, file),
        file.bytes,
        allowMissing,
      );
  }

  if (
    storedManifest(base.manifestSha256).databaseSha256 !== base.database.sha256
  )
    throw new Error("The collection base manifest differs from its pin");
  protect(controlBucket, base.database.key, base.database.bytes);
  protectBundle(current.digest);
  const verifiedArchives = new Set<string>();
  for (const serving of [current, previous]) {
    protectDelivery(serving.manifest, serving.key);
    const archive = serving.manifest.files.find(
      (file) => file.file === directoryArchiveFile,
    );
    if (archive) {
      const key = archiveKey(serving.manifest.snapshot, archive);
      await verifyArchive(stores.delivery, key, archive);
      verifiedArchives.add(key);
    }
  }

  const pending = new Set(selected);
  if (
    preparing &&
    preparing !== current.digest &&
    preparing !== previous.digest
  )
    pending.add(preparing);
  for (const digest of pending) {
    const manifest = protectBundle(digest);
    const key = manifestObjectKey(manifest.snapshot, digest);
    const ready = deliveryInventory.has(key);
    if (ready) await readManifest(stores.delivery, key, digest);
    protectDelivery(manifest, key, !ready);
  }
  if (live.candidate) {
    const candidate = await servingManifest(stores.delivery, live.candidate);
    pending.add(candidate.digest);
    protectBundle(candidate.digest);
    protectDelivery(candidate.manifest, candidate.key);
  }

  for (const shippedBase of shipped.datasets) {
    const manifest = storedManifest(shippedBase.manifestSha256);
    if (manifest.snapshot !== shippedBase.snapshot)
      throw new Error("A shipped manifest differs from its declared snapshot");
    const archive = nativeArchive(manifest);
    const blob = controlKeys.blob(archive.sha256);
    const key = archiveKey(manifest.snapshot, archive);
    protect(controlBucket, blob, archive.bytes);
    protect(deliveryBucket, key, archive.bytes);
    await verifyArchive(stores.control, blob, archive);
    if (!verifiedArchives.has(key))
      await verifyArchive(stores.delivery, key, archive);
  }

  const objects: ArchiveObject[] = [
    ...controlObjects.map((object) => ({ ...object, bucket: controlBucket })),
    ...deliveryObjects.map((object) => ({ ...object, bucket: deliveryBucket })),
  ];
  return {
    plan: archiveRetention(objects, generated, protectedKeys),
    current,
    previous,
    pending: [...pending],
    publicManifest,
  };
}

export async function verifyPublicRetention(
  manifest: PublicManifest,
  retired: readonly RetentionKey[],
): Promise<void> {
  const current = datasetFileListing(manifest);
  const deltas = directoryDeltaListing(manifest);
  const origin = environments.production.origin;
  const options = (): RequestInit => ({
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  for (const [url, expected] of [
    [`/api/datasets?snapshot=${current.snapshot}`, current],
    [current.datasetDeltas, deltas],
  ] as const) {
    const response = await fetch(new URL(url, origin), options());
    if (!response.ok || !isDeepStrictEqual(await response.json(), expected))
      throw new Error(
        `The public listing differs from the retained manifest: ${url}`,
      );
  }
  for (const file of [...current.files, ...deltas.deltas]) {
    const native =
      file.file === directoryArchiveFile ||
      directoryDeltaFilePattern.test(file.file);
    const response = await fetch(new URL(file.url, origin), {
      ...options(),
      method: native ? "GET" : "HEAD",
    });
    if (
      !response.ok ||
      response.headers.get("Content-Length") !== String(file.bytes)
    )
      throw new Error(
        `The public file differs from the retained manifest: ${file.url}`,
      );
    if (
      native &&
      sha256Hex(new Uint8Array(await response.arrayBuffer())) !== file.sha256
    )
      throw new Error(
        `The native download differs from its digest: ${file.url}`,
      );
  }
  for (const object of retired) {
    const file = object.key.split("/").at(-1) ?? "";
    if (
      object.bucket !== deliveryBucket ||
      (!v.is(DatasetFileNameSchema, file) &&
        !directoryDeltaFilePattern.test(file))
    )
      continue;
    const url = new URL(`/api/datasets/${object.key}`, origin);
    const response = await fetch(url, { ...options(), method: "HEAD" });
    if (response.status !== 404)
      throw new Error(
        `The retired URL returned ${response.status}: ${url.pathname}`,
      );
  }
}
