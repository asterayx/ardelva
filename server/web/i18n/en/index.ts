// English dictionary (web UI). One file per area so that areas can be translated independently.
import { chat } from "./chat";
import { editor } from "./editor";
import { insights } from "./insights";
import { notes } from "./notes";
import { plan } from "./plan";
import { settings } from "./settings";
import { tables } from "./tables";

export const en: Record<string, string> = { ...settings, ...notes, ...editor, ...plan, ...chat, ...insights, ...tables };
