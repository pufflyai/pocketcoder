import type { Argv } from "yargs";
import { addResource } from "../command";
import { addActivityCommand } from "./activity";
import { addAttachCommand } from "./attach";
import { addAttachLeaseCommands } from "./attach-leases";
import { addCancelCommand } from "./cancel";
import { addChatCommand } from "./chat";
import { addConversationsCommand } from "./conversations";
import { addCreateCommand } from "./create";
import { addDisplayCommand } from "./display";
import { addForwardCommand } from "./forward";
import { addGetCommand } from "./get";
import { addListCommand } from "./list";
import { addLogsCommand } from "./logs";
import { addNetworkEventsCommand } from "./network-events";
import { addOutputsCommand } from "./outputs";
import { addPreserveCommand } from "./preserve";
import { addPreviewCommand } from "./preview";
import { addPurgeCommand } from "./purge";
import { addRecreateCommand } from "./recreate";
import { addRestoreCommand } from "./restore";
import { addResumeCommand } from "./resume";
import { addTerminalCommand } from "./terminal";
import { addTerminalSessionsCommand } from "./terminal-sessions";

export function addWorkspaceCommands(parser: Argv) {
  const actions = [
    addListCommand,
    addActivityCommand,
    addCreateCommand,
    addGetCommand,
    addPreviewCommand,
    addDisplayCommand,
    addForwardCommand,
    addLogsCommand,
    addNetworkEventsCommand,
    addTerminalSessionsCommand,
    addTerminalCommand,
    addCancelCommand,
    addPreserveCommand,
    addPurgeCommand,
    addRestoreCommand,
    addRecreateCommand,
    addResumeCommand,
    addOutputsCommand,
    addConversationsCommand,
    addAttachCommand,
    addAttachLeaseCommands,
    addChatCommand,
  ];
  return addResource(parser, "workspaces", "Manage workspaces", (commands) =>
    actions.reduce((configured, add) => add(configured), commands),
  );
}
