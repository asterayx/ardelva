// SQLite evaluates the same clock for every row of one statement, including
// nested views. Times are Unix milliseconds. Old certified approvals lack
// approvedRev and are verified against the activity ledger by initDiscussion.
const ms = "round(unixepoch('now','subsec') * 1000)";
export const activeFact = `(
  json_extract(i.extra,'$.approved')=1
  AND coalesce(json_extract(i.extra,'$.approvedRev'),i.rev)=i.rev
  AND coalesce(json_extract(i.extra,'$.effectiveFrom'),0)<=${ms}
  AND coalesce(json_extract(i.extra,'$.effectiveUntil'),9007199254740991)>${ms}
)`;
