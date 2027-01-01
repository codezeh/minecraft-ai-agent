export type MindserverEnvironment = Record<string, string | undefined>

export function resolveMindserverPort(env?: MindserverEnvironment, basePort?: number | string): number
export function mindserverUrl(env?: MindserverEnvironment): string
