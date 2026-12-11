/**
 * 安装版里哪些环境变量不认。
 *
 * 环境变量谁都能设（快捷方式、启动脚本、别的程序），安装版只认正式配置需要的那几个：
 * - ELECTRON_RENDERER_URL：开发服务器地址。安装版不认，否则带预加载脚本的麦克风窗口会从外面的网址加载。
 * - WZK_VOICE_REPLAY：回放脚本。安装版不认，否则可以拿一份假脚本冒充语音口令往引擎里提交请求。
 * - WZK_ASR_URL：识别服务地址。安装版只认阿里云（wss 且域名以 .aliyuncs.com 结尾），
 *   否则密钥和直播音频会被发到别的服务器。开发版不限。
 *
 * 照常认的：DASHSCOPE_API_KEY（正式配置就靠它）、WZK_ASR_VOCABULARY_ID、WZK_ASR_MODEL、
 * WZK_MIC_DEVICE、WZK_MIC_LABEL（只影响用哪个热词表、模型和麦克风，不会把数据送到别处）。
 */
export type Env = Record<string, string | undefined>

export const DEV_ONLY_ENV = ['ELECTRON_RENDERER_URL', 'WZK_VOICE_REPLAY'] as const

/** 识别服务地址在安装版里能不能用：只认 wss://*.aliyuncs.com */
export function isTrustedAsrUrl(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'wss:' && (u.hostname === 'aliyuncs.com' || u.hostname.endsWith('.aliyuncs.com'))
  } catch {
    return false
  }
}

export interface FilteredEnv {
  env: Env
  /** 被忽略的变量名，给告警或日志用 */
  ignored: string[]
}

/** 开发版原样返回；安装版去掉只该开发时生效的变量，识别地址不可信也去掉 */
export function filterEnv(env: Env, isPackaged: boolean): FilteredEnv {
  if (!isPackaged) return { env, ignored: [] }
  const out: Env = { ...env }
  const ignored: string[] = []
  for (const key of DEV_ONLY_ENV) {
    if (out[key]) ignored.push(key)
    delete out[key]
  }
  const asrUrl = out['WZK_ASR_URL']
  if (asrUrl && !isTrustedAsrUrl(asrUrl)) {
    ignored.push('WZK_ASR_URL')
    delete out['WZK_ASR_URL']
  }
  return { env: out, ignored }
}
