import type { LsInfo, StepDetail, SwarmView } from './model';

export interface ReportOptions {
  generatedAt?: string;
  ls?: LsInfo;
  /** Ultime tracce step indicizzate per nome membro. */
  memberSteps?: Record<string, StepDetail[]>;
}

/** Genera un nome file sicuro per l'export di un report swarm. */
export function defaultReportFilename(swarm: Pick<SwarmView, 'id' | 'title'>, ext: 'json' | 'md', now = new Date()): string {
  const slug = (swarm.title || swarm.id || 'swarm')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'swarm';
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
  return `swarm-report-${slug}-${stamp}.${ext}`;
}

/** Serializza lo stato completo dello swarm (inclusi step recenti se forniti) in JSON formattato. */
export function formatSwarmReportJson(swarm: SwarmView, opts: ReportOptions = {}): string {
  const payload = {
    exportedAt: opts.generatedAt || new Date().toISOString(),
    languageServer: opts.ls || null,
    swarm,
    memberSteps: opts.memberSteps || {},
  };
  return JSON.stringify(payload, null, 2);
}

function mdCell(val: unknown): string {
  return String(val ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

/** Formatta uno swarm come report Markdown leggibile per debug post-mortem o condivisione. */
export function formatSwarmReportMarkdown(swarm: SwarmView, opts: ReportOptions = {}): string {
  const exportedAt = opts.generatedAt || new Date().toISOString();
  const lines: string[] = [];

  lines.push(`# Swarm Report: ${swarm.title || swarm.id}`);
  lines.push('');
  lines.push(`- **Swarm ID:** \`${swarm.id}\``);
  lines.push(`- **Status:** \`${swarm.status}\`${swarm.statusReason ? ` (${swarm.statusReason})` : ''}`);
  lines.push(`- **Product / Backend:** \`${swarm.product}\` / \`${swarm.backend}\``);
  lines.push(`- **Exported at:** ${exportedAt}`);
  if (swarm.createdAt) lines.push(`- **Created at:** ${swarm.createdAt}`);
  if (swarm.lastActivity) lines.push(`- **Last activity:** ${swarm.lastActivity}`);
  if (swarm.branch) lines.push(`- **Branch:** \`${swarm.branch}\``);
  if (swarm.workspace) lines.push(`- **Workspace:** \`${swarm.workspace}\``);
  if (opts.ls) {
    lines.push(
      `- **Language Server:** ${opts.ls.connected ? `connected (${opts.ls.version || '?'} · :${opts.ls.httpsPort || '?'})` : `disconnected (${opts.ls.error || 'unreachable'})`}`,
    );
  }
  lines.push('');

  if (swarm.prompt) {
    lines.push('## Original Prompt');
    lines.push('');
    lines.push(swarm.prompt);
    lines.push('');
  }

  const p = swarm.progress;
  lines.push('## Progress');
  lines.push('');
  lines.push(
    `- **${p.percent}%** (${p.done}/${p.total} done · ${p.doing} doing · ${p.waiting} waiting · ${p.blocked} blocked · board head #${swarm.head})`,
  );
  lines.push('');

  if (swarm.alerts.length) {
    lines.push('## Proactive Alerts');
    lines.push('');
    for (const a of swarm.alerts) {
      lines.push(`- **[${a.severity.toUpperCase()}] ${a.title}**${a.detail ? ` — ${a.detail}` : ''}`);
    }
    lines.push('');
  }

  lines.push('## Members');
  lines.push('');
  if (!swarm.members.length) {
    lines.push('_No members recorded._');
  } else {
    lines.push('| Name | Role | State | Model | Steps | Tokens (in/out/cache) | Errors | Task / Activity |');
    lines.push('| --- | --- | --- | --- | ---: | --- | ---: | --- |');
    for (const m of swarm.members) {
      const tok = m.tokens ? `${m.tokens.input}/${m.tokens.output}/${m.tokens.cache}` : '—';
      const taskOrAct = m.taskTitle || m.activity || '—';
      lines.push(
        `| ${mdCell(m.name)} | ${mdCell(m.role)} | ${mdCell(m.state)} | ${mdCell(m.modelDisplayName || m.model || '—')} | ${m.steps} | ${tok} | ${m.errors} | ${mdCell(taskOrAct)} |`,
      );
    }
  }
  lines.push('');

  lines.push('## Tasks');
  lines.push('');
  if (!swarm.tasks.length) {
    lines.push('_No tasks extracted._');
  } else {
    for (const t of swarm.tasks) {
      const meta = [
        t.assignee ? `@${t.assignee}` : '',
        t.briefSeq ? `brief #${t.briefSeq}` : '',
        t.doneSeq ? `done #${t.doneSeq}` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      lines.push(`- [${t.status === 'done' ? 'x' : ' '}] **${t.title}** (\`${t.status}\`${meta ? ` · ${meta}` : ''})`);
      if (t.summary) lines.push(`  - Result: ${t.summary.replace(/\r?\n/g, ' ')}`);
    }
  }
  lines.push('');

  lines.push('## Activity & Board Events');
  lines.push('');
  if (!swarm.activity.length) {
    lines.push('_No activity events._');
  } else {
    for (const e of swarm.activity) {
      const prefix = [e.at ? `\`${e.at}\`` : '', e.seq ? `#${e.seq}` : '', `[${e.kind}]`, e.agent ? `@${e.agent}` : '']
        .filter(Boolean)
        .join(' ');
      lines.push(`- ${prefix}: ${e.title}${e.detail ? ` — ${e.detail.replace(/\r?\n/g, ' ')}` : ''}`);
    }
  }
  lines.push('');

  const stepEntries = Object.entries(opts.memberSteps || {}).filter(([, steps]) => steps.length > 0);
  if (stepEntries.length) {
    lines.push('## Recent Member Steps');
    lines.push('');
    for (const [memberName, steps] of stepEntries) {
      lines.push(`### @${memberName} (${steps.length} steps)`);
      lines.push('');
      for (const st of steps) {
        lines.push(`- **#${st.index}** [\`${st.status}\`] \`${st.kind}\` — ${st.title}${st.at ? ` (${st.at})` : ''}`);
        if (st.command) {
          lines.push(`  - Command: \`${st.command}\`${st.exitCode !== undefined && st.exitCode !== null ? ` (exit ${st.exitCode})` : ''}`);
        }
        if (st.error) lines.push(`  - Error: ${st.error.replace(/\r?\n/g, ' ')}`);
        if (st.stderr) lines.push(`  - Stderr: ${st.stderr.slice(0, 400).replace(/\r?\n/g, ' ')}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}
