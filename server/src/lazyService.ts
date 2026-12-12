import type { AgentToolDef } from "./tool";

// 仅访问组织和配置的用户无需初始化邮件、日历、笔记等数据库。初始化失败时允许重试。
export function lazyService<T extends { init(): void }>(create: () => T, existingTable?: () => boolean) {
  let instance: T | undefined;
  const get = () => {
    if (!instance) {
      const service = create();
      service.init();
      instance = service;
    }
    return instance;
  };
  // 没有配置过的账号不需要在每轮对话时为这些后台服务建表。
  let exists: boolean | undefined;
  return Object.assign(get, { existing: () => instance ?? ((exists ??= existingTable?.() ?? true) ? get() : undefined) });
}

// 仅适用于空库列出工具和判断权限时不访问数据库的服务。工具本身仍然可用，实际调用前建表。
export function lazyToolService<T extends { init(): void; tools(options?: { empty: boolean }): AgentToolDef[] }>(
  create: () => T, existingTable: () => boolean,
) {
  let service: T | undefined;
  const instance = () => service ??= create();
  const get = lazyService(instance, existingTable);
  const tools = (): AgentToolDef[] => {
    const ready = get.existing();
    if (ready) return ready.tools();
    return instance().tools({ empty: true }).map(tool => {
      const run = tool.run;
      if (!run) return tool;
      return { ...tool, run: async (args, ctx) => { get(); return run(args, ctx); } };
    });
  };
  return Object.assign(get, { tools });
}
