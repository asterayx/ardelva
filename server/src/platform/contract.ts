export type Runtime = "workerd" | "node";
export interface Capabilities {
  serverAdmin: boolean;
  telemetry: boolean;
  offlineKnowledge: boolean;
  localInference: boolean;
  dynamicSSO: boolean;
}
