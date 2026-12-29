export interface PublishLanInstallerOptions {
  distDir: string
  updatesDir?: string
  privateKeyPath?: string
  publicKeyPath?: string
}

export interface PublishLanInstallerResult {
  version: string
  file: string
  size: number
  sha512: string
  keyFingerprint: string
  updatesDir: string
  hasBlockmap: boolean
}

export interface PublishLanHotfixOptions {
  version: string
  minAppVersion?: string
  maxAppVersion?: string
  channels?: string[]
  rendererDir?: string
  /** rules 必填：规则 JSON 的路径 */
  rulesFile?: string
  updatesDir?: string
  privateKeyPath?: string
  notes?: string
}

export interface PublishLanHotfixResult {
  kind: 'ui' | 'rules'
  version: string
  maxAppVersion?: string
  artifactPath: string
  manifestPath: string
  keyFingerprint: string
  updatesDir: string
}

export function publishLanInstaller(options: PublishLanInstallerOptions): PublishLanInstallerResult
export function publishLanHotfix(kind: 'ui' | 'rules', options: PublishLanHotfixOptions): PublishLanHotfixResult
