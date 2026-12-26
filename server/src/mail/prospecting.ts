import { Schema, ToolError, argNumber, argString, type AgentToolDef } from "../tool";

type Person = {
  id?: string;
  name?: string;
  first_name?: string;
  last_name_obfuscated?: string;
  title?: string;
  organization?: { name?: string; primary_domain?: string };
  linkedin_url?: string;
  has_email?: boolean;
  email?: string;
  email_status?: string;
};

// Only return fields needed for business contacts. A search hit may be
// partially redacted and is never proof that the person subscribed.
function contact(p: Person, enriched: boolean) {
  return {
    source: "Apollo",
    id: p.id,
    name: p.name ?? p.first_name,
    title: p.title,
    company: p.organization?.name,
    domain: p.organization?.primary_domain,
    linkedin: p.linkedin_url,
    has_email: p.has_email,
    email: enriched ? p.email : undefined,
    email_status: enriched ? p.email_status : undefined,
  };
}

export function prospectingTools(key: () => Promise<string>, dispatch = fetch): AgentToolDef[] {
  const request = async (path: string, body: object, signal: AbortSignal) => {
    const secret = await key();
    if (!secret) throw new ToolError("请在邮件设置中重新配置 Apollo");
    const res = await dispatch("https://api.apollo.io/api/v1/" + path, {
      method: "POST",
      signal,
      // workerd throws on "error". A 3xx is not ok, so it fails below without forwarding the key.
      redirect: "manual",
      headers: { "Content-Type": "application/json", "X-Api-Key": secret, Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new ToolError("Apollo HTTP " + res.status);
    return res.json<{ people?: Person[]; person?: Person | null }>();
  };
  return [
    {
      name: "apollo_people_search",
      where: "server",
      untrusted: true,
      external: true,
      description:
        "通过用户的 Apollo API 按职位、地区、公司域名搜索商务联系人。结果可能隐藏姓氏，不提供邮箱。保存 Apollo ID 以便用户选择补全。",
      schema: Schema.object({
        title: Schema.string("职位"),
        location: Schema.string("地区"),
        domain: Schema.string("公司域名"),
        page: Schema.number("从 1 起"),
        limit: Schema.number("每页 1 至 50 人"),
      }),
      async run(args, ctx) {
        const title = argString(args, "title")?.trim();
        const location = argString(args, "location")?.trim();
        const domain = argString(args, "domain")?.trim();
        if (!title && !location && !domain) throw new ToolError("请指定职位、地区或公司域名");
        const limit = Math.max(1, Math.min(50, Math.floor(argNumber(args, "limit") ?? 10)));
        const data = await request(
          "mixed_people/api_search",
          {
            person_titles: title ? [title] : undefined,
            person_locations: location ? [location] : undefined,
            q_organization_domains_list: domain ? [domain] : undefined,
            page: Math.max(1, Math.floor(argNumber(args, "page") ?? 1)),
            per_page: limit,
          },
          ctx.signal,
        );
        if (!Array.isArray(data.people)) throw new ToolError("Apollo 未返回人员列表");
        return { text: JSON.stringify(data.people.slice(0, limit).map((p) => contact(p, false))) };
      },
    },
    {
      name: "apollo_enrich_person",
      where: "server",
      untrusted: true,
      sideEffect: true,
      needsApproval: () => true,
      description:
        "仅为选中的一名联系人查询工作邮箱和验证状态。可能消耗 Apollo 额度，需要用户确认。不请求私人邮箱或电话。",
      schema: Schema.object({ id: Schema.string("所选人员的 Apollo ID") }, ["id"]),
      async run(args, ctx) {
        const id = argString(args, "id")?.trim();
        if (!id || !/^[\w-]{1,100}$/.test(id)) throw new ToolError("请提供 Apollo ID");
        const { person } = await request(
          "people/match",
          {
            id,
            reveal_personal_emails: false,
            reveal_phone_number: false,
          },
          ctx.signal,
        );
        if (person && person.id !== id) throw new ToolError("Apollo 返回的人员 ID 不匹配");
        return { text: JSON.stringify(person ? contact(person, true) : null) };
      },
    },
  ];
}
