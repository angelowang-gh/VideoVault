// Minimal, dependency-free log channel. Every line carries an ISO timestamp and
// a level, so starting the server with output redirected to a file yields
// something diagnosable instead of bare console output locked inside a
// terminal window. New server code should route through here; the older
// console.* calls keep working exactly as before.
function line(level: string, message: string, rest: unknown[]): string {
  return `${new Date().toISOString()} [${level}] ${message}`
}

export function logInfo(message: string, ...rest: unknown[]): void {
  console.log(line('info', message, rest), ...rest)
}

export function logWarn(message: string, ...rest: unknown[]): void {
  console.warn(line('warn', message, rest), ...rest)
}

export function logError(message: string, ...rest: unknown[]): void {
  console.error(line('error', message, rest), ...rest)
}
