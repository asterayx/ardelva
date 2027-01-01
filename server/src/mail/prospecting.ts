import { Schema, ToolError, argNumber, argString, type AgentToolDef } from "../tool";

type Person = {
  id?: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  last_name_obfuscated?: string;
  title?: string;
  city?: string;
  state?: string;
  country?: string;
  organization?: {
    name?: string;
    primary_domain?: string;
    website_url?: string;
    estimated_num_employees?: number;
    industry?: string;
  };
  linkedin_url?: string;
  has_email?: boolean;
  email?: string;
  email_status?: string;
};

// Only return fields needed for business contacts. A search hit may be
// partially redacted and is never proof that the person subscribed.
function contact(p: Person, enriched: boolean) {
  const location = [p.city, p.state, p.country].filter(Boolean).join(", ") || undefined;
  return {
    source: "Apollo",
    id: p.id,
    name: p.name ?? ([p.first_name, p.last_name ?? p.last_name_obfuscated].filter(Boolean).join(" ") || undefined),
    first_name: p.first_name,
    last_name_obfuscated: !enriched ? p.last_name_obfuscated : undefined,
    title: p.title,
    company: p.organization?.name,
    domain: p.organization?.primary_domain,
    website: p.organization?.website_url,
    employees: p.organization?.estimated_num_employees,
    industry: p.organization?.industry,
    location,
    linkedin: p.linkedin_url,
    has_email: p.has_email,
    email: enriched ? p.email : undefined,
    email_status: enriched ? p.email_status : undefined,
  };
}

function stringList(args: Record<string, unknown>, plural: string, singular?: string): string[] | undefined {
  const raw = args[plural];
  const out: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) out.push(item.trim());
    }
  } else if (typeof raw === "string" && raw.trim()) {
    for (const part of raw.split(/[,，\n]+/)) if (part.trim()) out.push(part.trim());
  }
  const single = singular ? argString(args, singular)?.trim() : undefined;
  if (single) out.push(single);
  const unique = [...new Set(out)].slice(0, 20);
  return unique.length ? unique : undefined;
}

function apolloError(status: number): ToolError {
  if (status === 401) return new ToolError("Apollo API Key 无效或已失效，请在邮件设置中重新配置");
  if (status === 403) return new ToolError("当前 Apollo 套餐或 API Key 没有该接口权限（HTTP 403）");
  if (status === 429) return new ToolError("Apollo 请求频率受限或积分额度不足（HTTP 429）");
  return new ToolError("Apollo HTTP " + status);
}

export async function testApolloConnection(secret: string, dispatch: typeof fetch = fetch) {
  if (!secret) throw new Error("请先配置 Apollo API Key");
  const res = await dispatch("https://api.apollo.io/api/v1/mixed_people/api_search", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
    headers: { "Content-Type": "application/json", "X-Api-Key": secret, Accept: "application/json" },
    body: JSON.stringify({ person_titles: ["CEO"], page: 1, per_page: 1 }),
  });
  if (!res.ok) throw apolloError(res.status);
  const data = (await res.json().catch(() => ({}))) as { people?: unknown[] };
  if (!Array.isArray(data.people)) throw new Error("Apollo 返回格式异常");
  return { ok: true };
}

type EnrichCandidate = {
  id?: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  domain?: string;
  organization_name?: string;
  linkedin_url?: string;
};

function sanitizeCandidate(raw: unknown): EnrichCandidate | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const pick = (k: string, max = 160) => (typeof o[k] === "string" ? o[k].trim().slice(0, max) : "");
  const id = pick("id", 100);
  const name = pick("name", 120);
  const first_name = pick("first_name", 80);
  const last_name = pick("last_name", 80);
  const domain = pick("domain", 120);
  const organization_name = pick("organization_name", 120) || pick("company", 120);
  const linkedin_url = pick("linkedin_url", 250) || pick("linkedin", 250);
  if (id) {
    if (!/^[\w-]{1,100}$/.test(id)) return null;
    return { id, ...(name ? { name } : {}), ...(organization_name ? { organization_name } : {}) };
  }
  if (linkedin_url && /^https?:\/\/([a-z0-9-]+\.)?linkedin\.com\/in\//i.test(linkedin_url)) {
    return { linkedin_url, ...(name ? { name } : {}), ...(organization_name ? { organization_name } : {}) };
  }
  if ((name || (first_name && last_name)) && (domain || organization_name)) {
    return {
      ...(name ? { name } : {}),
      ...(first_name ? { first_name } : {}),
      ...(last_name ? { last_name } : {}),
      ...(domain ? { domain } : {}),
      ...(organization_name ? { organization_name } : {}),
    };
  }
  return null;
}

function candidateLabel(c: EnrichCandidate): string {
  const who = c.name || [c.first_name, c.last_name].filter(Boolean).join(" ") || c.id || c.linkedin_url || "未知联系人";
  const org = [c.organization_name, c.domain].filter(Boolean).join(" / ");
  const keyDesc = c.id
    ? `Apollo ID: ${c.id}`
    : c.linkedin_url
      ? `LinkedIn: ${c.linkedin_url}`
      : `姓名+公司/域名: ${org || "未指定"}`;
  return `${who}${org && (c.id || c.linkedin_url) ? `（${org}）` : ""} · ${keyDesc}`;
}

function matchPayload(c: EnrichCandidate): Record<string, unknown> {
  if (c.id) return { id: c.id };
  const payload: Record<string, unknown> = {};
  if (c.linkedin_url) payload.linkedin_url = c.linkedin_url;
  if (c.name) payload.name = c.name;
  if (c.first_name) payload.first_name = c.first_name;
  if (c.last_name) payload.last_name = c.last_name;
  if (c.domain) payload.domain = c.domain;
  if (c.organization_name) payload.organization_name = c.organization_name;
  return payload;
}

export function prospectingTools(key: () => Promise<string>, dispatch = fetch): AgentToolDef[] {
  const request = async <T>(path: string, body: object, signal: AbortSignal): Promise<T> => {
    const secret = await key();
    if (!secret) throw new ToolError("请在邮件设置中重新配置 Apollo");
    const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
    const res = await dispatch("https://api.apollo.io/api/v1/" + path, {
      method: "POST",
      signal: combined,
      redirect: "manual",
      headers: { "Content-Type": "application/json", "X-Api-Key": secret, Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw apolloError(res.status);
    return res.json<T>();
  };
  return [
    {
      name: "apollo_people_search",
      where: "server",
      untrusted: true,
      external: true,
      description:
        "通过用户的 Apollo API 免费搜索商务联系人（0 积分，不返回邮箱）。支持职位、地区、公司域名、行业关键词、公司人数规模、职级等多条件筛选，返回总数和 Apollo ID 以便去重与选择性补全。",
      schema: Schema.object({
        title: Schema.string("单个职位（兼容参数）"),
        titles: { type: "array", items: { type: "string" }, description: "职位列表（可多选，例如 ['VP Operations','Head of Warehouse']）" },
        location: Schema.string("单个地区（兼容参数）"),
        locations: { type: "array", items: { type: "string" }, description: "地区列表（例如 ['United States']）" },
        domain: Schema.string("单个公司域名（兼容参数）"),
        domains: { type: "array", items: { type: "string" }, description: "公司域名列表" },
        industries: { type: "array", items: { type: "string" }, description: "行业或公司关键词标签（例如 ['logistics','3PL']）" },
        employee_ranges: { type: "array", items: { type: "string" }, description: "公司人数规模区间（例如 ['100,1000']）" },
        seniorities: { type: "array", items: { type: "string" }, description: "职级（例如 ['vp','director','c_suite','head']）" },
        email_status: { type: "array", items: { type: "string" }, description: "邮箱验证状态筛选（例如 ['verified']）" },
        include_pagination: Schema.boolean("返回包含 total/page/per_page 的分页对象（使用多条件筛选参数时默认返回分页对象，旧版单条件默认返回数组以保持兼容）"),
        page: Schema.number("从 1 起"),
        limit: Schema.number("每页 1 至 50 人"),
      }),
      async run(args, ctx) {
        const person_titles = stringList(args, "titles", "title");
        const person_locations = stringList(args, "locations", "location");
        const q_organization_domains_list = stringList(args, "domains", "domain");
        const q_organization_keyword_tags = stringList(args, "industries");
        const organization_num_employees_ranges = stringList(args, "employee_ranges");
        const person_seniorities = stringList(args, "seniorities");
        const contact_email_status = stringList(args, "email_status");
        if (
          !person_titles &&
          !person_locations &&
          !q_organization_domains_list &&
          !q_organization_keyword_tags &&
          !organization_num_employees_ranges &&
          !person_seniorities
        ) {
          throw new ToolError("请至少指定职位、地区、公司域名、行业关键词或公司规模之一");
        }
        const page = Math.max(1, Math.floor(argNumber(args, "page") ?? 1));
        const limit = Math.max(1, Math.min(50, Math.floor(argNumber(args, "limit") ?? 10)));
        const data = await request<{
          people?: Person[];
          pagination?: { total_entries?: number; total_pages?: number };
          total_entries?: number;
        }>(
          "mixed_people/api_search",
          {
            person_titles,
            person_locations,
            q_organization_domains_list,
            q_organization_keyword_tags,
            organization_num_employees_ranges,
            person_seniorities,
            contact_email_status,
            reveal_personal_emails: false,
            reveal_phone_number: false,
            page,
            per_page: limit,
          },
          ctx.signal,
        );
        if (!Array.isArray(data.people)) throw new ToolError("Apollo 未返回人员列表");
        const list = data.people.slice(0, limit).map((p) => contact(p, false));
        const total = data.pagination?.total_entries ?? data.total_entries ?? list.length;
        const usedV2Filter =
          args.include_pagination === true ||
          args.titles !== undefined ||
          args.locations !== undefined ||
          args.domains !== undefined ||
          args.industries !== undefined ||
          args.employee_ranges !== undefined ||
          args.seniorities !== undefined ||
          args.email_status !== undefined;
        if (args.include_pagination === false || !usedV2Filter) {
          return { text: JSON.stringify(list) };
        }
        return { text: JSON.stringify({ total, page, per_page: limit, people: list }) };
      },
    },
    {
      name: "apollo_enrich_person",
      where: "server",
      untrusted: true,
      sideEffect: true,
      needsApproval: () => true,
      prepareApproval(args) {
        const c = sanitizeCandidate(args);
        const label = c ? candidateLabel(c) : String(args.id ?? "未知联系人");
        return {
          args,
          detail: `将向 Apollo 查询 1 位联系人的工作邮箱与验证状态（不请求私人邮箱或电话，预计最多消耗 1 积分）：\n${label}`,
        };
      },
      description:
        "为单个联系人查询工作邮箱和验证状态（多人请优先使用 apollo_enrich_people 合并审批）。支持 Apollo ID、姓名+域名/公司或 LinkedIn 链接。不请求私人邮箱或电话。",
      schema: Schema.object({
        id: Schema.string("所选人员的 Apollo ID"),
        name: Schema.string("姓名（可选）"),
        domain: Schema.string("公司域名（无 ID 时配合姓名使用）"),
        organization_name: Schema.string("公司名称（无 ID 时配合姓名使用）"),
        linkedin_url: Schema.string("LinkedIn 公开档案链接（可选）"),
      }),
      async run(args, ctx) {
        const c = sanitizeCandidate(args);
        if (!c) throw new ToolError("请提供 Apollo ID，或提供姓名与公司/域名，或 LinkedIn 链接");
        const { person } = await request<{ person?: Person | null }>(
          "people/match",
          {
            ...matchPayload(c),
            reveal_personal_emails: false,
            reveal_phone_number: false,
          },
          ctx.signal,
        );
        if (c.id && person && person.id !== c.id) throw new ToolError("Apollo 返回的人员 ID 不匹配");
        return { text: JSON.stringify(person ? contact(person, true) : null) };
      },
    },
    {
      name: "apollo_enrich_people",
      where: "server",
      untrusted: true,
      sideEffect: true,
      needsApproval: () => true,
      prepareApproval(args) {
        const raw = Array.isArray(args.people) ? args.people : [];
        const items = raw.map(sanitizeCandidate).filter((x): x is EnrichCandidate => !!x).slice(0, 10);
        const lines = items.map((c, i) => `${i + 1}. ${candidateLabel(c)}`);
        return {
          args: { people: items },
          detail: [
            `将向 Apollo 查询 ${items.length} 位联系人的工作邮箱、验证状态及公司官网/规模（不请求私人邮箱或电话）。`,
            `预计最多消耗 ${items.length} 个 Apollo 积分（未命中不扣费）：`,
            ...lines,
          ].join("\n"),
        };
      },
      description:
        "批量为 1 至 10 名选中的联系人查询工作邮箱、验证状态与公司官网/规模（合并为单次确认卡）。支持按 Apollo ID、姓名+公司/域名或 LinkedIn 档案链接匹配。不请求私人邮箱或电话。",
      schema: Schema.object(
        {
          people: {
            type: "array",
            description: "待补全联系人列表（每次 1 至 10 人）",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Apollo ID（优先使用）" },
                name: { type: "string", description: "姓名（用于展示确认或无 ID 时匹配）" },
                first_name: { type: "string", description: "名（无 ID 时可选）" },
                last_name: { type: "string", description: "姓（无 ID 时可选）" },
                domain: { type: "string", description: "公司域名（无 ID 时配合姓名使用）" },
                organization_name: { type: "string", description: "公司名称（无 ID 时配合姓名使用）" },
                linkedin_url: { type: "string", description: "LinkedIn 公开档案链接（无 ID 时可选）" },
              },
            },
          },
        },
        ["people"],
      ),
      async run(args, ctx) {
        const raw = Array.isArray(args.people) ? args.people : [];
        const items = raw.map(sanitizeCandidate).filter((x): x is EnrichCandidate => !!x);
        if (!items.length || items.length > 10) throw new ToolError("每次批量补全请提供 1 至 10 位有效联系人");
        if (items.length === 1) {
          const c = items[0];
          const { person } = await request<{ person?: Person | null }>(
            "people/match",
            {
              ...matchPayload(c),
              reveal_personal_emails: false,
              reveal_phone_number: false,
            },
            ctx.signal,
          );
          if (c.id && person && person.id !== c.id) throw new ToolError("Apollo 返回的人员 ID 不匹配");
          return { text: JSON.stringify([person ? contact(person, true) : null]) };
        }
        const data = await request<{ matches?: (Person | null)[] }>(
          "people/bulk_match",
          {
            reveal_personal_emails: false,
            reveal_phone_number: false,
            details: items.map(matchPayload),
          },
          ctx.signal,
        );
        if (!Array.isArray(data.matches)) throw new ToolError("Apollo 未返回批量补全结果");
        const results = items.map((c, i) => {
          const p = data.matches?.[i] ?? null;
          if (!p) return null;
          if (c.id && p.id !== c.id) return null;
          return contact(p, true);
        });
        return { text: JSON.stringify(results) };
      },
    },
  ];
}
