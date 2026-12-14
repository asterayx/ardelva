// Runs the exact same SQLite replication engine while the table editor is closed.
import { apiReply, nativeTables } from "./apiBridge";
import { post } from "./bridge";

Object.assign(window,{ardelva:{
  apiReply,
  async sync(account:string) {
    try {
      const result=await nativeTables("/tables/_sync",{method:"GET"},account);
      post("finished",{ok:result?.ok===true});
    } catch { post("finished",{ok:false}); }
  },
}});
post("ready");
