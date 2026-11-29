import {
  type ArchiveObject,
  applyArchiveRetention,
  RetentionKeySchema,
  retentionBuckets,
} from "@public-phonebook/cloudflare/archive-retention";
import { acquireLease } from "@public-phonebook/cloudflare/control-lease";
import { controlStoreFromEnvironment } from "@public-phonebook/cloudflare/control-store";
import {
  inspectProductionRetention,
  type RetentionStores,
  verifyPublicRetention,
} from "@public-phonebook/cloudflare/production-retention";
import {
  isTerminal,
  type ReleaseJournal,
  type ReleaseTarget,
} from "@public-phonebook/cloudflare/release-lifecycle";
import { requireRecoveryVersion } from "@public-phonebook/cloudflare/release-provider";
import {
  RemoteEnvironmentSchema,
  releaseHistory,
  runProvenance,
} from "@public-phonebook/cloudflare/release-store";
import {
  environments,
  releaseControl,
} from "@public-phonebook/directory/environment";
import { DigestSchema } from "@public-phonebook/directory/models";
import { canRetireResource } from "@public-phonebook/directory/publication-policy";
import * as v from "valibot";

const commandArgumentOffset = 2;
const recoveryArgumentCount = 3;
const applyArgumentCount = 4;
const applyWithSelectionArgumentCount = 5;
const CommitSchema = v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/u));
const retentionWorkflow = `${releaseControl.repository}/.github/workflows/retention.yml@refs/heads/main`;

export interface RetainedDatabase {
  readonly databaseId: string;
  readonly databaseSha256: string;
  readonly retireable: boolean;
  readonly active: boolean;
  readonly rollback: boolean;
  readonly pending: boolean;
}
export function databaseRetention(
  journals: readonly ReleaseJournal[],
  latest: ReleaseJournal,
  activeVersionId: string,
): readonly RetainedDatabase[] {
  const active = [latest.candidate, latest.previous].find(
    (target) => target?.versionId === activeVersionId,
  );
  if (!active)
    throw new Error(
      "Retention requires an active version bound to the current journal",
    );
  const rollback =
    latest.phase === "verified"
      ? latest.previous
      : (journals.find(
          (journal) =>
            journal.phase === "verified" &&
            journal.candidate.versionId === activeVersionId,
        )?.previous ?? null);
  return retainDatabases(journals, active, rollback);
}

type DatabaseTarget = Pick<ReleaseTarget, "databaseId" | "databaseSha256">;

function retainDatabases(
  journals: readonly ReleaseJournal[],
  active: DatabaseTarget,
  rollback: DatabaseTarget | null,
  preparing: readonly string[] = [],
): readonly RetainedDatabase[] {
  const pending = journals
    .filter((journal) => !isTerminal(journal.phase))
    .flatMap((journal) => [
      journal.candidate,
      ...(journal.previous ? [journal.previous] : []),
    ]);
  const targets = new Map<string, ReleaseTarget>();
  for (const journal of journals)
    for (const target of [
      journal.candidate,
      ...(journal.previous ? [journal.previous] : []),
    ]) {
      const found = targets.get(target.databaseId);
      if (found && found.databaseSha256 !== target.databaseSha256)
        throw new Error("Conflicting retained database identities");
      targets.set(target.databaseId, target);
    }
  const databases = new Map<string, DatabaseTarget>(targets);
  for (const target of [active, rollback]) {
    if (!target) continue;
    const recorded = databases.get(target.databaseId);
    if (recorded && recorded.databaseSha256 !== target.databaseSha256)
      throw new Error("Conflicting retained database identities");
    databases.set(target.databaseId, target);
  }
  return [...databases.values()].map((target) => {
    const isActive = target.databaseId === active.databaseId;
    const isRollback = target.databaseId === rollback?.databaseId;
    const recorded = targets.get(target.databaseId);
    const isPending =
      pending.some((pending) => pending.databaseId === target.databaseId) ||
      (recorded !== undefined && preparing.includes(recorded.manifestSha256));
    return {
      databaseId: target.databaseId,
      databaseSha256: target.databaseSha256,
      active: isActive,
      rollback: isRollback,
      pending: isPending,
      retireable: canRetireResource(
        recorded?.manifestBinding === "digest",
        isActive,
        isRollback,
        isPending,
      ),
    };
  });
}

export function latestPerRelease(
  history: readonly ReleaseJournal[],
): readonly ReleaseJournal[] {
  const latest = new Map<string, ReleaseJournal>();
  for (const journal of history) {
    latest.delete(journal.candidate.releaseId);
    latest.set(journal.candidate.releaseId, journal);
  }
  return [...latest.values()];
}

function usage(objects: readonly ArchiveObject[]): Record<string, number> {
  return Object.fromEntries(
    retentionBuckets.map((bucket) => [
      bucket,
      objects.reduce(
        (bytes, object) =>
          bytes + (object.bucket === bucket ? object.bytes : 0),
        0,
      ),
    ]),
  );
}

async function main(args: readonly string[]): Promise<void> {
  const environment = v.parse(RemoteEnvironmentSchema, args[0]);
  const [, action, first, second, third] = args;
  if (
    action === "--recover" &&
    first &&
    args.length === recoveryArgumentCount
  ) {
    console.info(
      JSON.stringify(await requireRecoveryVersion(environment, first)),
    );
    return;
  }
  const applying =
    action === "--apply" &&
    (args.length === applyArgumentCount ||
      args.length === applyWithSelectionArgumentCount);
  if (
    args.length !== 1 &&
    !(action === "--pending" && args.length === recoveryArgumentCount) &&
    !applying
  )
    throw new Error(
      "Usage: release-retention production [--pending MANIFEST | --recover VERSION | --apply RELEASE_COMMIT APPROVED_KEYS [PENDING_MANIFEST]]",
    );
  const pending = applying ? third : first;
  const selected = pending ? [v.parse(DigestSchema, pending)] : [];
  const stores: RetentionStores = {
    control: controlStoreFromEnvironment(),
    delivery: controlStoreFromEnvironment(environments[environment].bucket),
  };
  async function inspect(): Promise<{
    readonly report: Awaited<ReturnType<typeof inspectProductionRetention>>;
    readonly journals: readonly ReleaseJournal[];
  }> {
    const journals = latestPerRelease(
      await releaseHistory(stores.control, environment),
    );
    const inProgress = journals
      .filter(({ phase }) => !isTerminal(phase))
      .map(({ candidate }) => candidate.manifestSha256);
    const report = await inspectProductionRetention(stores, [
      ...selected,
      ...inProgress,
    ]);
    return { report, journals };
  }
  if (applying) {
    const provenance = runProvenance();
    if (
      provenance.kind !== "github-actions" ||
      provenance.workflow !== retentionWorkflow ||
      process.env.GITHUB_EVENT_NAME !== "workflow_dispatch"
    )
      throw new Error(
        "Archive deletion requires the manual retention workflow on main",
      );
    const releaseCommit = v.parse(CommitSchema, first);
    const approved = v.parse(
      v.array(RetentionKeySchema),
      JSON.parse(second ?? ""),
    );
    const lease = await acquireLease(stores.control, environment, provenance);
    try {
      const result = await applyArchiveRetention(
        approved,
        async () => {
          const { report } = await inspect();
          if (report.current.version.releaseId !== releaseCommit)
            throw new Error("The successful release is no longer serving");
          await verifyPublicRetention(report.publicManifest, []);
          return report.plan;
        },
        async ({ bucket, key }) => {
          lease.assertHeld();
          await (bucket === releaseControl.bucket
            ? stores.control
            : stores.delivery
          ).delete(key);
        },
      );
      const { report } = await inspect();
      if (
        report.current.version.releaseId !== releaseCommit ||
        report.plan.removable.length > 0
      )
        throw new Error("The retention state changed during deletion");
      await verifyPublicRetention(report.publicManifest, approved);
      console.info(
        JSON.stringify({
          operation: "publication.retention",
          mutation: true,
          ...result,
          bytes: usage(report.plan.objects),
        }),
      );
    } finally {
      await lease.release();
    }
    return;
  }
  const { report, journals } = await inspect();
  await verifyPublicRetention(report.publicManifest, []);
  const database = ({
    version,
    manifest,
  }: typeof report.current): DatabaseTarget => ({
    databaseId: version.databaseId,
    databaseSha256: manifest.databaseSha256,
  });
  console.info(
    JSON.stringify({
      operation: "publication.retention",
      environment,
      current: report.current.version,
      previous: report.previous.version,
      pending: report.pending,
      databases: retainDatabases(
        journals,
        database(report.current),
        database(report.previous),
        report.pending,
      ),
      archives: report.plan.removable,
      approvedKeys: report.plan.removable.map(({ bucket, key }) => ({
        bucket,
        key,
      })),
      bytes: usage(report.plan.objects),
      removableBytes: usage(report.plan.removable),
      mutation: false,
    }),
  );
}
if (import.meta.main) await main(process.argv.slice(commandArgumentOffset));
