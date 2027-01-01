import { sha256Hex } from "../notes/paths";

// An address, not a credential. Only a verified server-side identity can redeem a link.
export const recipientCode=async (userId:string)=>(await sha256Hex("demo-app:"+userId)).slice(0,24);
export const validRecipient=(code:unknown):code is string=>typeof code==="string" && /^[a-f0-9]{24}$/.test(code);
