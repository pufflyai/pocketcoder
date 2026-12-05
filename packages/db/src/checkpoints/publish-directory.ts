import { basename, dirname, resolve } from "node:path";
import { destinationRenameExchange, destinationRenameNoReplace } from "./destination-native";
import { openCheckpointDirectory } from "./directory-reader";

export function publishCheckpointDirectory(staging: string, destination: string, replace: boolean) {
  const parentPath = dirname(resolve(destination));
  if (dirname(resolve(staging)) !== parentPath) throw new Error("Checkpoint staging must be beside its destination.");
  const parent = openCheckpointDirectory(parentPath, () => {});
  try {
    const publish = replace ? destinationRenameExchange : destinationRenameNoReplace;
    publish(parent.descriptor, basename(staging), parent.descriptor, basename(destination));
  } finally {
    parent.close();
  }
}
