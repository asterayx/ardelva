export type Runtime = "workerd" | "node";
export interface Capabilities {
  serverAdmin: boolean;
  editDefaults?: boolean;
  telemetry: boolean;
  offlineKnowledge: boolean;
  localInference: boolean;
  dynamicSSO: boolean;
}
