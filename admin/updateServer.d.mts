import type { Server } from 'node:http'

export const DEFAULT_UPDATES_DIR: string
export const DEFAULT_UPDATES_PORT: number

export function createUpdateServer(options?: { dir?: string }): {
  server: Server
  rootDir: string
}
