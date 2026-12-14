// DAV:bind permits a new resource without granting edit or delete on existing events.
export type CreationAccess = "write" | "bind" | "read" | "unknown";

export function canCreate(cal: { creation?: CreationAccess | null; writable: boolean }) {
  // Google, ICS and pre-upgrade rows use the original capability.
  return cal.creation == null ? cal.writable : cal.creation === "write" || cal.creation === "bind";
}
