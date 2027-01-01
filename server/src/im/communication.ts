import type { ContactKind, ContactPolicy } from "../org/model";
import { actorAssistantOwnerId, actorUserId, actorBotId } from "./types";

export type Communication = {policy:ContactPolicy;grants:Record<ContactKind,string[]>};

export function mayContact(rules:Communication|undefined, user:string, actor:string, kind:ContactKind) {
  // Organization bots have no peer inbox. A personal assistant represents its owner.
  if (actorBotId(actor)) return kind==="directMessages";
  const peer=actorUserId(actor) ?? actorAssistantOwnerId(actor);
  if (!peer || !rules) return false;
  if (peer===user) return kind==="directMessages";
  const mode=rules.policy[kind];
  return mode==="allow" || (mode==="consent" && rules.grants[kind].includes(peer));
}
