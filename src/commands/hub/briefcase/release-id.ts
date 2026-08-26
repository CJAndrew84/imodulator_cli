import type { CommandModule } from "yargs";
import { startIModelHost } from "../../../host/imodel-host";
import { getHubAccess } from "../../../host/hub-access";
import { getCacheDb } from "../../../cache/cache-db";

export interface ReleaseIdArgs {
  imodelId: string;
  briefcaseId: number;
}

export interface ReleaseIdResult {
  /** Path of the downloaded briefcase left on disk, which the hub no longer recognises. */
  orphanedFile?: string;
}

export async function runReleaseId(args: ReleaseIdArgs): Promise<ReleaseIdResult> {
  await startIModelHost();
  await getHubAccess().releaseBriefcase({
    iModelId: args.imodelId,
    briefcaseId: args.briefcaseId,
  });

  const db = getCacheDb();
  db.prepare("DELETE FROM briefcase_ids WHERE imodel_id = ? AND briefcase_id = ?")
    .run(args.imodelId, args.briefcaseId);

  // The download has to go too. Left behind, `imod hub briefcase push` still finds the file and
  // pushes against an id the hub has taken back, failing inside the client rather than here.
  const downloaded = db
    .prepare("SELECT file_path FROM downloaded_briefcases WHERE imodel_id = ? AND briefcase_id = ?")
    .get(args.imodelId, args.briefcaseId) as { file_path: string } | undefined;
  if (!downloaded)
    return {};

  db.prepare("DELETE FROM downloaded_briefcases WHERE imodel_id = ? AND briefcase_id = ?")
    .run(args.imodelId, args.briefcaseId);
  return { orphanedFile: downloaded.file_path };
}

export const releaseIdCommand: CommandModule<unknown, ReleaseIdArgs> = {
  command: "release-id",
  describe: "Release a briefcase id back to the hub",
  builder: (y) =>
    y
      .option("imodel-id", { type: "string", demandOption: true, describe: "The iModel id (GUID)" })
      .option("briefcase-id", { type: "number", demandOption: true, describe: "The briefcase id to release" }) as never,
  handler: async (argv) => {
    const result = await runReleaseId({ imodelId: argv.imodelId, briefcaseId: argv.briefcaseId });
    console.log(`Released briefcase id ${argv.briefcaseId} for iModel ${argv.imodelId}`);
    if (result.orphanedFile) {
      console.log(`The downloaded briefcase is no longer usable and was removed from the cache listing:`);
      console.log(`  ${result.orphanedFile}`);
      console.log(`Delete it with: imod local clear --imodel-id ${argv.imodelId}`);
    }
  },
};
