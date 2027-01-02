import { emptyConfig, serviceCategory, type UserConfig, type ServiceCategory } from "../types";
import type { OrgConfig, TeamPolicy } from "./model";

// Keep each selection with its credential scope. IDs need only be unique within a scope.
export function teamServices(entry: TeamPolicy & {config: OrgConfig}, personal?: UserConfig, selectedOrgProvider?: string) {
  const org = { personal:false, config:entry.config };
  const own = personal && !selectedOrgProvider && entry.teamPersonalApi === "on" ? { personal:true, config:personal } : undefined;
  const order = own ? [own,org] : [org];
  function model() {
    for (const {personal, config} of order) {
      const providers = config.providers.filter(p=>p.model && !p.managedBy);
      if (selectedOrgProvider) {
        const item = providers.find(p=>p.id.toUpperCase()===selectedOrgProvider.toUpperCase());
        return item && {personal:false,item};
      }
      const item = providers.find(p=>p.id===config.selectedProviderID) ?? providers[0];
      if (item) return {personal,item};
    }
  }
  function service(category: ServiceCategory) {
    if (category==="tts") return;
    for (const {personal,config} of (category==="embedding" || category==="rerank") ? [org] : order) {
      const list=config.services.filter(s=>!s.managedBy && serviceCategory[s.kind]===category);
      const selected=list.find(s=>s.id===config.activeServiceIDs?.[category]);
      const item=selected ?? (list[0]?.kind==="exa" && list.find(s=>s.kind==="parallelSearch") || list[0]);
      if (item && item.kind!=="appleSpeech") return {personal,item};
    }
  }
  const llm=model();
  const speech=service("speech");
  const extract=service("extract");
  const rerank=service("rerank");
  return {llm,speech,extract,rerank,service,
    modelConfig:{...emptyConfig(),providers:llm?[llm.item]:[],selectedProviderID:llm?.item.id}};
}
