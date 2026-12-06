// Linux loads this file and the non-hidden JSON files directly inside managed-settings.d.
export const linuxManagedSettingsRecheckFile = /^\/etc\/claude-code\/managed-settings(?:\.json|\.d\/(?!\.)[^/\0]+\.json)$(?![\s\S])/

export function canRecheckLinuxManagedSettings(rows?: readonly { file: string; errno?: string }[]): boolean {
  return rows?.some(row => row.errno === 'EACCES' && linuxManagedSettingsRecheckFile.test(row.file)) ?? false
}
