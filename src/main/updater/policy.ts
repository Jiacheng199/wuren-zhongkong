/** 只认正式流水线产生的 0.1.<运行序号>，不把试用版或坏数据当作升级依据。 */
export function buildNumber(version: unknown): number {
  return typeof version === 'string' && /^0\.1\.(0|[1-9]\d{0,8})$/.test(version) ? Number(version.slice(4)) : -1
}

export type Policy = { schema: 1; revision: number } & (
  | { minimum: string; sha512: string }
  | { minimum: null }
)

export type RequiredUpdate = Policy & { minimum: string }

export function parsePolicy(text: string): Policy | undefined {
  try {
    const p = JSON.parse(text)
    if (p?.schema !== 1 || !Number.isSafeInteger(p.revision) || p.revision <= 0) return
    if (p.minimum === null && p.sha512 === undefined) return p
    if (buildNumber(p.minimum) > 0 && typeof p.sha512 === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(p.sha512)) return p
  } catch {
    // 未上架、网络错误页或缓存损坏都不构成新的限制。
  }
}

export function validTarget(policy: RequiredUpdate, version: string, file: string, sha512: string): boolean {
  return buildNumber(version) >= buildNumber(policy.minimum) &&
    file === 'wuren-zhongkong-Setup-' + version + '.exe' &&
    /^[A-Za-z0-9+/]{86}==$/.test(sha512) && (version !== policy.minimum || policy.sha512 === sha512)
}

/** electron-builder 固定生成的顶层字段。不能用内嵌 files 列表里的另一份摘要替代。 */
export function manifest(text: string) {
  const field = (key: string) => {
    const rows = text.split(/\r?\n/).filter(line => line.startsWith(key + ':'))
    return rows.length === 1 ? rows[0]!.slice(key.length + 1).trim() : ''
  }
  return { version: field('version'), file: field('path'), sha512: field('sha512') }
}

export async function startupPolicy(current: string, cached: Policy | undefined, read: (file: string, method?: 'HEAD') => Promise<string>): Promise<Policy | undefined> {
  try {
    const remote = parsePolicy(await read('important-update.json'))
    if (!remote || remote.revision <= (cached?.revision ?? 0)) return cached
    if (remote.minimum === null) return remote
    if (buildNumber(current) >= buildNumber(remote.minimum)) return cached
    const latest = manifest(await read('latest.yml'))
    if (!validTarget(remote, latest.version, latest.file, latest.sha512)) return cached
    await read(latest.file, 'HEAD')
    return remote
  } catch {
    // 首次离线放行；已经确认的门槛只能由有效新策略撤销。
  }
  return cached
}

export function required(current: string, policy?: Policy): policy is RequiredUpdate {
  return !!policy?.minimum && buildNumber(current) >= 0 && buildNumber(current) < buildNumber(policy.minimum)
}
