import type { RulesHotfixManifest, SignedHotfixEnvelope, UiHotfixManifest } from '../src/shared/hotfix'

export const HOTFIX_LIMITS: {
  manifestMaxBytes: number
  rulesArtifactMaxBytes: number
  uiBundleMaxBytes: number
  uiUncompressedMaxBytes: number
  uiMaxFiles: number
}

export const DEFAULT_PRIVATE_KEY_PATH: string

export function canonicalJson(value: unknown): string
export function sha256Hex(data: Buffer | string): string
export function publicKeyFingerprint(publicKeyPem: string): string
export function deriveKeyFingerprint(privateKeyPem: string): string
export function signManifest<T extends RulesHotfixManifest | UiHotfixManifest>(
  manifest: T,
  privateKeyPem: string,
  keyFingerprint?: string
): SignedHotfixEnvelope<T>
export function isSafeUiRelativePath(raw: unknown): boolean

export interface BuildRulesHotfixOptions {
  version: string
  minAppVersion: string
  maxAppVersion?: string
  channels?: string[]
  rollback?: boolean
  privateKeyPem?: string
  keyPath?: string
  rulesFile?: string
  outDir: string
  publishedAt?: string
  note?: string
}

export interface BuildRulesHotfixResult {
  manifestPath: string
  artifactPath: string | null
  envelope: SignedHotfixEnvelope<RulesHotfixManifest>
}

export function buildRulesHotfix(options: BuildRulesHotfixOptions): BuildRulesHotfixResult

export interface BuildUiHotfixOptions {
  version: string
  minAppVersion: string
  maxAppVersion?: string
  channels?: string[]
  rollback?: boolean
  privateKeyPem?: string
  keyPath?: string
  rendererDir?: string
  outDir: string
  publishedAt?: string
  note?: string
}

export interface BuildUiHotfixResult {
  manifestPath: string
  artifactPath: string | null
  envelope: SignedHotfixEnvelope<UiHotfixManifest>
}

export function buildUiHotfix(options: BuildUiHotfixOptions): BuildUiHotfixResult

export function parseCliArgs(argv: string[]): {
  kind: 'rules' | 'ui'
  version: string
  minAppVersion: string
  maxAppVersion?: string
  channels: string[]
  rollback: boolean
  keyPath: string
  rulesFile?: string
  rendererDir: string
  outDir?: string
  note?: string
  uploadOss?: string
}

export function uploadToOss(ossBaseUri: string, artifactPath: string | null, manifestPath: string): void
