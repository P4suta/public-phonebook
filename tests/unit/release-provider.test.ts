import {
  activeVersion,
  type CloudflareRunner,
  deployedDatasetVersions,
  deployedVersions,
  deploymentTraffic,
  requireRecoveryVersion,
} from "@public-phonebook/cloudflare/release-provider";
import { describe, expect, it } from "vitest";

const current = "11111111-1111-4111-8111-111111111111";
const candidate = "22222222-2222-4222-8222-222222222222";
const other = "33333333-3333-4333-8333-333333333333";
const codeUpdate = "44444444-4444-4444-8444-444444444444";
const preceding = "55555555-5555-4555-8555-555555555555";

function provider(versions: unknown): {
  run: CloudflareRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    async run(args): Promise<unknown> {
      calls.push([...args]);
      if (args[1] === "deployments")
        return { deployments: [{ id: "deployment", versions }] };
      const id = args[3];
      return {
        id,
        annotations: { "workers/tag": `release-${id}` },
        bindings: [],
      };
    },
  };
}

describe("deployment traffic", () => {
  it("reads the current version at 100% and an optional candidate at 0% in either order", () => {
    expect(
      deploymentTraffic([{ version_id: current, percentage: 100 }]),
    ).toEqual({ current, candidate: null });
    expect(
      deploymentTraffic([
        { version_id: candidate, percentage: 0 },
        { version_id: current, percentage: 100 },
      ]),
    ).toEqual({ current, candidate });
  });

  it("refuses intermediate splits, extra candidates, and deployments without one full version", () => {
    for (const versions of [
      [],
      [
        { version_id: current, percentage: 50 },
        { version_id: candidate, percentage: 50 },
      ],
      [
        { version_id: current, percentage: 100 },
        { version_id: candidate, percentage: 0 },
        { version_id: other, percentage: 0 },
      ],
      [{ version_id: candidate, percentage: 0 }],
      [
        { version_id: current, percentage: 100 },
        { version_id: current, percentage: 0 },
      ],
      [{ version_id: "not-a-uuid", percentage: 100 }],
    ])
      expect(
        () => deploymentTraffic(versions),
        JSON.stringify(versions),
      ).toThrow();
  });
});

describe("deployed versions", () => {
  it("exposes both versions of a 0% candidate deployment with their release tags", async () => {
    const fake = provider([
      { version_id: current, percentage: 100 },
      { version_id: candidate, percentage: 0 },
    ]);
    expect(await deployedVersions("production", fake.run)).toEqual({
      current: { versionId: current, releaseId: `release-${current}` },
      candidate: { versionId: candidate, releaseId: `release-${candidate}` },
    });
    expect(fake.calls[0]).toEqual([
      "workers",
      "deployments",
      "list",
      "--worker",
      "dial-production",
      "--per-page",
      "1",
    ]);
    expect(await activeVersion("production", fake.run)).toEqual({
      versionId: current,
      releaseId: `release-${current}`,
    });
  });

  it("reports no candidate for a single version and refuses an empty deployment list", async () => {
    expect(
      (
        await deployedVersions(
          "production",
          provider([{ version_id: current, percentage: 100 }]).run,
        )
      ).candidate,
    ).toBeNull();
    await expect(
      deployedVersions("production", async () => ({ deployments: [] })),
    ).rejects.toThrow("no active deployment");
  });
});

describe("dataset recovery window", () => {
  const run: CloudflareRunner = async (args) => {
    if (args[1] === "deployments")
      return {
        deployments: [
          {
            id: "current",
            versions: [
              { version_id: current, percentage: 100 },
              { version_id: candidate, percentage: 0 },
            ],
          },
          {
            id: "code-only",
            versions: [{ version_id: codeUpdate, percentage: 100 }],
          },
          {
            id: "partial",
            versions: [
              { version_id: current, percentage: 80 },
              { version_id: other, percentage: 20 },
            ],
          },
          {
            id: "preceding",
            versions: [{ version_id: preceding, percentage: 100 }],
          },
          {
            id: "superseded",
            versions: [{ version_id: other, percentage: 100 }],
          },
        ],
      };
    const id = args[3];
    const database = id === codeUpdate ? current : id;
    const manifests = new Map([
      [current, "c"],
      [preceding, "b"],
      [candidate, "d"],
      [other, "a"],
    ]);
    return {
      id,
      bindings: [
        { name: "DB", type: "d1", database_id: database },
        {
          name: "DATASETS",
          type: "r2_bucket",
          bucket_name: "dial-production-datasets",
        },
        {
          name: "DATASET_MANIFEST_SHA256",
          type: "plain_text",
          text: manifests.get(database ?? "")?.repeat(64),
        },
      ],
    };
  };

  it("finds the preceding fully served data across code-only deployments and a traffic split", async () => {
    await expect(
      deployedDatasetVersions("production", run),
    ).resolves.toMatchObject({
      current: { versionId: current },
      previous: { versionId: preceding },
      candidate: { versionId: candidate },
    });
  });

  it("admits both retained bindings and refuses an older dataset and an unserved candidate", async () => {
    for (const versionId of [current, codeUpdate, preceding])
      await expect(
        requireRecoveryVersion("production", versionId, run),
      ).resolves.toMatchObject({ versionId });
    for (const versionId of [other, candidate])
      await expect(
        requireRecoveryVersion("production", versionId, run),
      ).rejects.toThrow("current or preceding dataset bindings");
  });

  it("admits current bindings even when an older version record has expired", async () => {
    const withExpiredVersion: CloudflareRunner = async (args) => {
      if (args[1] === "versions" && args[3] === codeUpdate)
        throw new Error("The older version expired");
      return run(args);
    };
    await expect(
      requireRecoveryVersion("production", current, withExpiredVersion),
    ).resolves.toMatchObject({ versionId: current });
    await expect(
      requireRecoveryVersion("production", preceding, withExpiredVersion),
    ).rejects.toThrow("The older version expired");
  });
});
