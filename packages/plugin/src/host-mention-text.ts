/** The composer inserts this text on pick. Only a claimed user message activates tools. */
export function formatRemoteHostMention(label: string, deviceId: string): string {
  return `@${label} (Remote hostId=${JSON.stringify(deviceId)}) `
}

export function hasRemoteHostMention(text: string): boolean {
  return /@.{1,128} \(Remote hostId="[A-Za-z0-9_-]{1,256}"\)/su.test(text)
}
