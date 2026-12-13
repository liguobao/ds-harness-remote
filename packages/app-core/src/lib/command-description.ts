export function isCommandTool(key: string): boolean {
  const name = key.toLowerCase().split(/[./]/).at(-1)!
  return key === 'codex.command' || name.startsWith('terminal_') || [
    'bash', 'pwsh', 'shell', 'shell_command', 'run_shell_command', 'exec_command',
    'write_stdin', 'run_command', 'command_status', 'send_command_input',
  ].includes(name)
}

/** Harness/Claude use description, while native AGY uses lower-camel toolSummary. */
export function commandDescription(input: unknown): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined
  const fields = input as Record<string, unknown>
  for (const key of ['description', 'toolSummary', 'ToolSummary', 'tool_summary']) {
    const value = fields[key]
    if (typeof value !== 'string') continue
    const text = value.replace(/\s+/g, ' ').trim()
    if (text !== '') return text
  }
  return undefined
}
