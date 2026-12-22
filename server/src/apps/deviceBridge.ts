import type { ChatMessage } from "../protocol";
import type { ShareView } from "../shareContent";

export interface DeviceApps {
  language:"zh"|"en";
  messages(id:string):Promise<ChatMessage[]>;
  complete(action:"generate"|"execute",data:string):Promise<string>;
  search(query:string):Promise<{title:string;url:string;snippet:string}[]>;
  read(key:string,ticket?:string):Promise<ShareView>;
}
