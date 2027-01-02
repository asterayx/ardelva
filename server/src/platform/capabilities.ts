import type { Env } from "../types";
import { localAI } from "../localModels";

import type { Runtime, Capabilities } from "./contract";

// Only for authenticated /me. These are UI hints, never an authorization source.
// Knowledge management additionally requires canManageKnowledge on the target org.
export function capabilities(env: Env, runtime: Runtime, admin: boolean, defaultsAdmin=false): Capabilities {
  const node = runtime === "node";
  const serverAdmin = node && admin && !!env.SERVER_ADMIN && env.DEMO_SSO !== "on";
  return {
    serverAdmin,
    ...(node && defaultsAdmin && env.DEFAULT_CONTROL && env.DEMO_SSO!=="on" ? {editDefaults:true} : {}),
    telemetry: serverAdmin && !!env.TELEMETRY_SOCKET,
    offlineKnowledge: env.SELFHOSTED === "1" && !!env.ANALYTICS,
    localInference: !!localAI(env) || (node && !!env.INFERENCE_GATEWAY_URL && !!env.SERVER_DEFAULTS),
    dynamicSSO: serverAdmin,
  };
}
