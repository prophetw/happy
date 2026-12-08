/**
 * Design decisions:
 * - Logging should be done only through file for debugging, otherwise we might disturb the claude session when in interactive mode
 * - Use info for logs that are useful to the user - this is our UI
 * - File output location: ~/.handy/logs/<date time in local timezone>.log
 */

import chalk from 'chalk'
import { appendFileSync } from 'fs'
import { inspect } from 'node:util'
import { configuration } from '@/configuration'
import { existsSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
// Note: readDaemonState is imported lazily inside listDaemonLogFiles() to avoid
// circular dependency: logger.ts ↔ persistence.ts

/**
 * Consistent date/time formatting functions
 */
function createTimestampForFilename(date: Date = new Date()): string {
  return date.toLocaleString('sv-SE', { 
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    year: 'numeric',
    month: '2-digit', 
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).replace(/[: ]/g, '-').replace(/,/g, '') + '-pid-' + process.pid
}

function createTimestampForLogEntry(date: Date = new Date()): string {
  return date.toLocaleTimeString('en-US', { 
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3
  })
}

function getSessionLogPath(): string {
  const timestamp = createTimestampForFilename()
  const filename = configuration.isDaemonProcess ? `${timestamp}-daemon.log` : `${timestamp}.log`
  return join(configuration.logsDir, filename)
}

export const DEFAULT_MAX_LOG_FILE_BYTES = 50 * 1024 * 1024
export const DEFAULT_MAX_LOGS_TOTAL_BYTES = 512 * 1024 * 1024
export const DEFAULT_MAX_LOG_FILES = 500

export type LoggerOptions = {
  maxFileBytes?: number
  maxTotalBytes?: number
  maxFiles?: number
  autoPrune?: boolean
}

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

/**
 * Keep the closed log directory bounded without deleting active live-PID logs.
 */
export function pruneLogDirectory(
  logsDir: string,
  activeLogPath: string,
  maxTotalBytes: number = DEFAULT_MAX_LOGS_TOTAL_BYTES,
  maxFiles: number = DEFAULT_MAX_LOG_FILES,
): number {
  try {
    if (!existsSync(logsDir)) return 0
    const activeFiles = new Set([activeLogPath, `${activeLogPath}.1`])
    const entries: { path: string; size: number; mtimeMs: number; alive: boolean }[] = []
    let totalBytes = 0
    let fileCount = 0
    for (const name of readdirSync(logsDir)) {
      if (!name.endsWith('.log') && !name.endsWith('.log.1')) continue
      const fullPath = join(logsDir, name)
      let stats
      try {
        stats = statSync(fullPath)
      } catch {
        continue
      }
      if (!stats.isFile()) continue
      totalBytes += stats.size
      fileCount += 1
      if (activeFiles.has(fullPath)) continue
      const pidMatch = /-pid-(\d+)(?:-daemon)?\.log(?:\.1)?$/.exec(name)
      const alive = !name.endsWith('.log.1') && pidMatch ? isPidAlive(Number(pidMatch[1])) : false
      entries.push({ path: fullPath, size: stats.size, mtimeMs: stats.mtimeMs, alive })
    }
    if (totalBytes <= maxTotalBytes && fileCount <= maxFiles) return 0
    entries.sort((a, b) => Number(a.alive) - Number(b.alive) || a.mtimeMs - b.mtimeMs)
    let removed = 0
    for (const entry of entries) {
      if (totalBytes <= maxTotalBytes && fileCount <= maxFiles) break
      if (entry.alive) continue
      try {
        unlinkSync(entry.path)
        totalBytes = Math.max(0, totalBytes - entry.size)
        fileCount = Math.max(0, fileCount - 1)
        removed += 1
      } catch {
        // Ignore concurrent removals by sibling processes.
      }
    }
    return removed
  } catch {
    return 0
  }
}

class Logger {
  private dangerouslyUnencryptedServerLoggingUrl: string | undefined
  private currentFileBytes: number | undefined
  private prunedOnStart = false
  private readonly maxFileBytes: number
  private readonly maxTotalBytes: number
  private readonly maxFiles: number
  private readonly autoPrune: boolean

  constructor(
    public readonly logFilePath = getSessionLogPath(),
    options: LoggerOptions = {},
  ) {
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_LOG_FILE_BYTES
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_LOGS_TOTAL_BYTES
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_LOG_FILES
    this.autoPrune = options.autoPrune ?? true
    // Remote logging enabled only when explicitly set with server URL
    if (process.env.DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING 
      && process.env.HAPPY_SERVER_URL) {
      this.dangerouslyUnencryptedServerLoggingUrl = process.env.HAPPY_SERVER_URL
      console.log(chalk.yellow('[REMOTE LOGGING] Sending logs to server for AI debugging'))
    }
  }

  // Use local timezone for simplicity of locating the logs,
  // in practice you will not need absolute timestamps
  localTimezoneTimestamp(): string {
    return createTimestampForLogEntry()
  }

  debug(message: string, ...args: unknown[]): void {
    this.logToFile(`[${this.localTimezoneTimestamp()}]`, message, ...args)

    // NOTE: @kirill does not think its a good ideas,
    // as it will break us using claude in interactive mode.
    // Instead simply open the debug file in a new editor window.
    //
    // Also log to console in development mode
    // if (process.env.DEBUG) {
    //   this.logToConsole('debug', '', message, ...args)
    // }
  }

  debugLargeJson(
    message: string,
    object: unknown,
    maxStringLength: number = 100,
    maxArrayLength: number = 10,
  ): void {
    if (!process.env.DEBUG) {
      this.debug(`In production, skipping message inspection`)
    }

    // Some of our messages are huge, but we still want to show them in the logs
    const truncateStrings = (obj: unknown): unknown => {
      if (typeof obj === 'string') {
        return obj.length > maxStringLength 
          ? obj.substring(0, maxStringLength) + '... [truncated for logs]'
          : obj
      }
      
      if (Array.isArray(obj)) {
        const truncatedArray = obj.map(item => truncateStrings(item)).slice(0, maxArrayLength)
        if (obj.length > maxArrayLength) {
          truncatedArray.push(`... [truncated array for logs up to ${maxArrayLength} items]` as unknown)
        }
        return truncatedArray
      }
      
      if (obj && typeof obj === 'object') {
        const result: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(obj)) {
          if (key === 'usage') {
            // Drop usage, not generally useful for debugging
            continue
          }
          if (key === 'displayTitle' || key === 'HAPPY_TASK_TITLE') {
            result[key] = '[REDACTED]'
            continue
          }
          result[key] = truncateStrings(value)
        }
        return result
      }
      
      return obj
    }

    const truncatedObject = truncateStrings(object)
    const json = JSON.stringify(truncatedObject, null, 2)
    this.logToFile(`[${this.localTimezoneTimestamp()}]`, message, '\n', json)
  }
  
  info(message: string, ...args: unknown[]): void {
    this.logToConsole('info', '', message, ...args)
    this.debug(message, args)
  }
  
  infoDeveloper(message: string, ...args: unknown[]): void {
    // Always write to debug
    this.debug(message, ...args)
    
    // Write to info if DEBUG mode is on
    if (process.env.DEBUG) {
      this.logToConsole('info', '[DEV]', message, ...args)
    }
  }
  
  warn(message: string, ...args: unknown[]): void {
    this.logToConsole('warn', '', message, ...args)
    this.debug(`[WARN] ${message}`, ...args)
  }
  
  getLogPath(): string {
    return this.logFilePath
  }
  
  private logToConsole(level: 'debug' | 'error' | 'info' | 'warn', prefix: string, message: string, ...args: unknown[]): void {
    switch (level) {
      case 'debug': {
        console.log(chalk.gray(prefix), message, ...args)
        break
      }

      case 'error': {
        console.error(chalk.red(prefix), message, ...args)
        break
      }

      case 'info': {
        console.log(chalk.blue(prefix), message, ...args)
        break
      }

      case 'warn': {
        console.log(chalk.yellow(prefix), message, ...args)
        break
      }

      default: {
        this.debug('Unknown log level:', level)
        console.log(chalk.blue(prefix), message, ...args)
        break
      }
    }
  }

  private async sendToRemoteServer(level: string, message: string, ...args: unknown[]): Promise<void> {
    if (!this.dangerouslyUnencryptedServerLoggingUrl) return
    
    try {
      await fetch(this.dangerouslyUnencryptedServerLoggingUrl + '/logs-combined-from-cli-and-mobile-for-simple-ai-debugging', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timestamp: new Date().toISOString(),
          level,
          message: `${message} ${args.map(a => 
            typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a)
          ).join(' ')}`,
          source: 'cli',
          platform: process.platform
        })
      })
    } catch (error) {
      // Silently fail to avoid disrupting the session
    }
  }

  private logToFile(prefix: string, message: string, ...args: unknown[]): void {
    const logLine = `${prefix} ${message} ${args.map(arg =>
      typeof arg === 'string' ? arg : inspect(arg, { depth: 5, breakLength: 120 })
    ).join(' ')}\n`
    
    // Send to remote server if configured
    if (this.dangerouslyUnencryptedServerLoggingUrl) {
      // Determine log level from prefix
      let level = 'info'
      if (prefix.includes(this.localTimezoneTimestamp())) {
        level = 'debug'
      }
      // Fire and forget, with explicit .catch to prevent unhandled rejection
      this.sendToRemoteServer(level, message, ...args).catch(() => {
        // Silently ignore remote logging errors to prevent loops
      })
    }
    
    const lineBytes = Buffer.byteLength(logLine, 'utf8')
    this.prepareLogFileForAppend(lineBytes)

    // Handle async file path
    try {
      appendFileSync(this.logFilePath, logLine)
      this.currentFileBytes = (this.currentFileBytes ?? 0) + lineBytes
    } catch (appendError) {
      if (process.env.DEBUG) {
        console.error('[DEV MODE ONLY THROWING] Failed to append to log file:', appendError)
        throw appendError
      }
      // In production, fail silently to avoid disturbing Claude session
    }
  }

  private prepareLogFileForAppend(incomingBytes: number): void {
    try {
      if (!this.prunedOnStart && this.autoPrune) {
        this.prunedOnStart = true
        pruneLogDirectory(dirname(this.logFilePath), this.logFilePath, this.maxTotalBytes, this.maxFiles)
      }
      if (this.currentFileBytes === undefined) {
        this.currentFileBytes = existsSync(this.logFilePath) ? statSync(this.logFilePath).size : 0
      }
      if (this.currentFileBytes > 0 && this.currentFileBytes + incomingBytes > this.maxFileBytes) {
        const actualSize = existsSync(this.logFilePath) ? statSync(this.logFilePath).size : 0
        this.currentFileBytes = actualSize
        if (actualSize > 0 && actualSize + incomingBytes > this.maxFileBytes) {
          const backupPath = `${this.logFilePath}.1`
          rmSync(backupPath, { force: true })
          renameSync(this.logFilePath, backupPath)
          this.currentFileBytes = 0
          if (this.autoPrune) {
            pruneLogDirectory(dirname(this.logFilePath), this.logFilePath, this.maxTotalBytes, this.maxFiles)
          }
        }
      }
    } catch {
      // Never interrupt session output on log housekeeping errors.
    }
  }
}

export { Logger }

// Will be initialized immideately on startup
export let logger = new Logger()

/**
 * Information about a log file on disk
 */
export type LogFileInfo = {
  file: string;
  path: string;
  modified: Date;
};

/**
 * List daemon log files in descending modification time order.
 * Returns up to `limit` entries; empty array if none.
 */
export async function listDaemonLogFiles(limit: number = 50): Promise<LogFileInfo[]> {
  try {
    const logsDir = configuration.logsDir;
    if (!existsSync(logsDir)) {
      return [];
    }

    const logs = readdirSync(logsDir)
      .filter(file => file.endsWith('-daemon.log'))
      .map(file => {
        const fullPath = join(logsDir, file);
        const stats = statSync(fullPath);
        return { file, path: fullPath, modified: stats.mtime } as LogFileInfo;
      })
      .sort((a, b) => b.modified.getTime() - a.modified.getTime());

    // Prefer the path persisted by the daemon if present (return 0th element if present)
    try {
      // Lazy import to avoid circular dependency: logger.ts ↔ persistence.ts
      const { readDaemonState } = await import('@/persistence');
      const state = await readDaemonState();

      if (!state) {
        return logs;
      }

      if (state.daemonLogPath && existsSync(state.daemonLogPath)) {
        const stats = statSync(state.daemonLogPath);
        const persisted: LogFileInfo = {
          file: basename(state.daemonLogPath),
          path: state.daemonLogPath,
          modified: stats.mtime
        };
        const idx = logs.findIndex(l => l.path === persisted.path);
        if (idx >= 0) {
          const [found] = logs.splice(idx, 1);
          logs.unshift(found);
        } else {
          logs.unshift(persisted);
        }
      }
    } catch {
      // Ignore errors reading daemon state; fall back to directory listing
    }

    return logs.slice(0, Math.max(0, limit));
  } catch {
    return [];
  }
}

/**
 * Get the most recent daemon log file, or null if none exist.
 */
export async function getLatestDaemonLog(): Promise<LogFileInfo | null> {
  const [latest] = await listDaemonLogFiles(1);
  return latest || null;
}
