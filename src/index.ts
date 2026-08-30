/**
 * dsh-cron-manager — 定时任务管理
 *
 * 功能：
 * 1. 列出系统 cron 任务
 * 2. 添加定时任务
 * 3. 删除/启用/禁用任务
 * 4. 查看执行日志
 * 5. Cron 表达式解析
 *
 * 工具：cron_list, cron_add, cron_remove, cron_enable, cron_logs
 * 命令：/cron
 * 配置：enabled, shell
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

export const name = 'dsh-cron-manager';
export const inject = ['settings', 'tools', 'commands'];

const configSchema = z.object({
  enabled: z.boolean().default(true),
  shell: z.string().default('/bin/bash'),
  logFile: z.string().default('.cron-logs.json'),
});

type Config = z.infer<typeof configSchema>;

function parseCrontab(): { schedule: string; command: string; enabled: boolean }[] {
  try {
    const output = execSync('crontab -l 2>/dev/null', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    return output.split('\n').filter(l => l.trim() && !l.startsWith('#')).map(line => {
      const parts = line.trim().split(/\s+/);
      return { schedule: parts.slice(0, 5).join(' '), command: parts.slice(5).join(' '), enabled: true };
    });
  } catch { return []; }
}

function explainCron(expr: string): string {
  const parts = expr.split(/\s+/);
  if (parts.length !== 5) return '无效的 cron 表达式';
  const [min, hour, dom, month, dow] = parts;
  const desc: string[] = [];
  if (min !== '*') desc.push(`分钟: ${min}`);
  if (hour !== '*') desc.push(`小时: ${hour}`);
  if (dom !== '*') desc.push(`日期: ${dom}`);
  if (month !== '*') desc.push(`月份: ${month}`);
  if (dow !== '*') desc.push(`星期: ${dow}`);
  return desc.length > 0 ? desc.join(', ') : '每分钟执行';
}

function loadLogs(filePath: string): any[] {
  if (!existsSync(filePath)) return [];
  try { return JSON.parse(readFileSync(filePath, 'utf-8')); } catch { return []; }
}

function saveLogs(filePath: string, logs: any[]) {
  writeFileSync(filePath, JSON.stringify(logs.slice(-500), null, 2));
}

export function apply(ctx: any, config: Config) {
  if (!config.enabled) return;

  ctx.tools.register({
    name: 'cron_list',
    description: '列出所有 cron 任务',
    parameters: z.object({}),
    async execute() {
      const jobs = parseCrontab();
      return { total: jobs.length, jobs };
    },
  });

  ctx.tools.register({
    name: 'cron_add',
    description: '添加 cron 任务',
    parameters: z.object({
      schedule: z.string().describe('cron 表达式 (分 时 日 月 周)'),
      command: z.string().describe('要执行的命令'),
    }),
    async execute({ schedule, command }: any) {
      const explanation = explainCron(schedule);
      const newLine = `${schedule} ${command}`;
      try {
        const existing = execSync('crontab -l 2>/dev/null', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
        const newCrontab = `${existing}\n${newLine}`;
        execSync(`echo '${newCrontab}' | crontab -`, { stdio: 'pipe' });
        return { success: true, schedule, command, explanation, message: `已添加定时任务: ${explanation}` };
      } catch (e: any) {
        return { error: e.message };
      }
    },
  });

  ctx.tools.register({
    name: 'cron_remove',
    description: '删除 cron 任务',
    parameters: z.object({
      command: z.string().describe('要删除的任务命令关键词'),
    }),
    async execute({ command }: any) {
      try {
        const existing = execSync('crontab -l 2>/dev/null', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
        const lines = existing.split('\n').filter(l => !l.includes(command));
        execSync(`echo '${lines.join('\n')}' | crontab -`, { stdio: 'pipe' });
        return { success: true, removed: existing.split('\n').length - lines.length };
      } catch (e: any) {
        return { error: e.message };
      }
    },
  });

  ctx.tools.register({
    name: 'cron_enable',
    description: '启用/禁用 cron 任务',
    parameters: z.object({
      command: z.string().describe('任务命令关键词'),
      enable: z.boolean().describe('启用或禁用'),
    }),
    async execute({ command, enable }: any) {
      try {
        const existing = execSync('crontab -l 2>/dev/null', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
        const lines = existing.split('\n').map(l => {
          if (!l.includes(command)) return l;
          if (enable && l.startsWith('# ')) return l.substring(2);
          if (!enable && !l.startsWith('# ')) return `# ${l}`;
          return l;
        });
        execSync(`echo '${lines.join('\n')}' | crontab -`, { stdio: 'pipe' });
        return { success: true, command, enabled: enable };
      } catch (e: any) {
        return { error: e.message };
      }
    },
  });

  ctx.tools.register({
    name: 'cron_logs',
    description: '查看 cron 执行日志',
    parameters: z.object({ limit: z.number().default(20) }),
    async execute({ limit }: any) {
      const logs = loadLogs(resolve(config.logFile));
      return { total: logs.length, recent: logs.slice(-limit) };
    },
  });

  ctx.commands.register({
    name: 'cron',
    description: '定时任务管理',
    async execute(args: string) {
      const parts = args.trim().split(/\s+/);
      const action = parts[0] || 'list';
      const result = await ctx.tools.execute(`cron_${action}`, { command: parts[1], schedule: parts.slice(1, 6).join(' '), enable: parts[1] !== 'disable' });
      return { content: JSON.stringify(result, null, 2) };
    },
  });

  ctx.settings.register({ title: 'cron-manager', description: '定时任务管理', config: configSchema });
}