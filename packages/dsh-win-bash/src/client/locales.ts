export const WIN_BASH_LOCALE_NAMESPACE = 'win-bash'

export const zh = {
  'tool.title': '运行命令',
  'tool.titleBackground': '运行命令 · 后台任务',
  'tool.preparing': '正在准备命令…',
  'terminal.commandLine': '第 {n} 行命令',
  'terminal.signal': '信号 {signal}',
  'terminal.exitCode': '退出码 {code}',
  'terminal.noExitCode': '无退出码',
  'terminal.running': '运行中',
  'terminal.failed': '失败',
  'terminal.done': '完成',
  'terminal.copy': '复制',
  'terminal.copied': '已复制',
  'terminal.noOutput': '无输出',
  'terminal.collapseAria': '收起命令输出',
  'terminal.collapse': '收起',
  'terminal.expandAria': '展开其余 {n} 行',
  'terminal.expand': '展开其余 {n} 行',
} as const

export type WinBashKey = keyof typeof zh

export const en: Record<WinBashKey, string> = {
  'tool.title': 'Run command',
  'tool.titleBackground': 'Run command · background',
  'tool.preparing': 'Preparing command…',
  'terminal.commandLine': 'Command line {n}',
  'terminal.signal': 'Signal {signal}',
  'terminal.exitCode': 'Exit code {code}',
  'terminal.noExitCode': 'No exit code',
  'terminal.running': 'Running',
  'terminal.failed': 'Failed',
  'terminal.done': 'Done',
  'terminal.copy': 'Copy',
  'terminal.copied': 'Copied',
  'terminal.noOutput': 'No output',
  'terminal.collapseAria': 'Collapse command output',
  'terminal.collapse': 'Collapse',
  'terminal.expandAria': 'Expand {n} more lines',
  'terminal.expand': 'Expand {n} more lines',
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    'win-bash': WinBashKey
  }
}
