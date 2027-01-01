import { lightApps } from "./lightApps";
import { campaigns } from "./campaigns";
import { forum } from "./forum";
import { team } from "./team";
import { links } from "./links";
// English dictionary (web UI). One file per area so that areas can be translated independently.
import { chat } from "./chat";
import { editor } from "./editor";
import { insights } from "./insights";
import { notes } from "./notes";
import { plan } from "./plan";
import { settings } from "./settings";
import { org } from "./org";
import { tables } from "./tables";

export const en: Record<string, string> = { ...lightApps, ...campaigns, ...team, ...forum, ...links, ...settings, ...org, ...notes, ...editor, ...plan, ...chat, ...insights, ...tables };
