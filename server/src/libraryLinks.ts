// Persist resource IDs; the label is presentation only. Never infer another library.
export type EnterpriseLink = {org:string;space:string;item:string};
const ref=/^org:(o-[a-z0-9]+)\/([A-Za-z0-9-]{1,80})\/([A-Za-z0-9-]{1,80})$/;
export function enterpriseLinkTarget(link:EnterpriseLink) {
  const target=`org:${link.org}/${link.space}/${link.item}`;
  if(!ref.test(target))throw new Error("Invalid enterprise document reference");
  return target;
}
export function parseEnterpriseLink(target:string):EnterpriseLink|null {
  const match=ref.exec(target);
  return match?{org:match[1],space:match[2],item:match[3]}:null;
}
