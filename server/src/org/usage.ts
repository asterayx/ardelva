import type { RunLog } from "../protocol";

type Usage = { day: string; logId: string; orgId: string; inputTokens: number; outputTokens: number };

export class UsageQueue {
  constructor(private sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS org_usage_queue (logId TEXT, orgId TEXT, day TEXT, inputTokens INTEGER, outputTokens INTEGER, PRIMARY KEY (logId, orgId))");
  }

  enqueue(log: RunLog) {
    const day = new Date(log.endedAt ?? Date.now()).toISOString().slice(0, 10);
    const totals = new Map<string, { input: number; output: number }>();
    for (const step of log.stepDetails ?? []) {
      if (!step.orgId) continue;
      const sum = totals.get(step.orgId) ?? { input: 0, output: 0 };
      sum.input += step.inputTokens;
      sum.output += step.outputTokens;
      totals.set(step.orgId, sum);
    }
    for (const [org, sum] of totals) {
      this.sql.exec("INSERT OR IGNORE INTO org_usage_queue VALUES (?, ?, ?, ?, ?)", log.id, org, day, sum.input, sum.output);
    }
    if (totals.size > 0 && this.sending) this.rerun = true;
    return totals.size;
  }

  // A team completion runs outside the personal conversation runner.
  enqueueTeam(orgId: string, input: number, output: number) {
    this.sql.exec("INSERT INTO org_usage_queue VALUES (?, ?, ?, ?, ?)",
      crypto.randomUUID(), orgId, new Date().toISOString().slice(0, 10), input, output);
    if (this.sending) this.rerun = true;
  }

  pending() {
    return this.sql.exec("SELECT 1 FROM org_usage_queue LIMIT 1").toArray().length > 0;
  }

  private sending?: Promise<void>;
  private rerun = false;

  flush(send: (usage: Usage) => Promise<void>) {
    if (this.sending) return this.sending;
    this.rerun = false;
    return this.sending = this.drain(send).finally(() => { this.sending = undefined; });
  }

  private async drain(send: (usage: Usage) => Promise<void>) {
    do {
      this.rerun = false;
      await this.sendBatch(send);
    } while (this.rerun);
  }

  private async sendBatch(send: (usage: Usage) => Promise<void>) {
    for (const row of this.sql.exec<Usage>("SELECT * FROM org_usage_queue ORDER BY rowid LIMIT 50").toArray()) {
      try {
        await send(row);
        this.sql.exec("DELETE FROM org_usage_queue WHERE logId = ? AND orgId = ?", row.logId, row.orgId);
      } catch (e) {
        // 失败项排到队尾，防止故障组织占满一批，其他组织一直得不到上报。
        this.sql.exec("INSERT OR REPLACE INTO org_usage_queue VALUES (?, ?, ?, ?, ?)",
          row.logId, row.orgId, row.day, row.inputTokens, row.outputTokens);
        console.error("org usage", e);
      }
    }
  }
}

// 调用方在同一事务中保存回执和汇总。组织只接收用户对象发来的计数，不接收消息内容。
export function recordUsage(sql: SqlStorage, uid: string, u: Usage) {
  if (!sql.exec("INSERT OR IGNORE INTO usage_receipts(user_id, log_id) VALUES (?, ?) RETURNING log_id", uid, u.logId).toArray().length) return;
  sql.exec(`INSERT INTO usage_daily (day, user_id, runs, tokens_in, tokens_out) VALUES (?, ?, 1, ?, ?)
    ON CONFLICT(day, user_id) DO UPDATE SET runs = runs + 1, tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out`,
  u.day, uid, Math.max(0, Number(u.inputTokens) || 0), Math.max(0, Number(u.outputTokens) || 0));
}
