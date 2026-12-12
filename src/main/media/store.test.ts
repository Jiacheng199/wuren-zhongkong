import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMediaFiles } from './files'
import { SETTINGS_FILE, createMediaStore } from './store'
import { cue, settingsWith } from './testkit'
import { ttsConfigFromEnv } from './tts'
import { defaultMediaSettings } from './types'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wzk-media-store-'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function make(opts: { key?: boolean; synth?: (t: string, v: string) => Promise<Uint8Array> } = {}) {
  const files = createMediaFiles(join(root, 'media'))
  const synthesize = vi.fn(opts.synth ?? (async (t: string) => Buffer.from(`mp3:${t}`)))
  const store = createMediaStore({ dir: root, files, tts: () => ttsConfigFromEnv(opts.key === false ? {} : { DASHSCOPE_API_KEY: 'k' }), synthesize })
  return { store, files, synthesize }
}

const ttsCue = (text = '已备注加急') => cue({ id: 'jiaji', name: '已备注加急', triggers: ['备注加急'], source: { type: 'tts', text, voice: 'longanwen_v3' } })

describe('素材配置读写', () => {
  it('没有文件时用默认配置', () => {
    expect(make().store.get()).toEqual(defaultMediaSettings())
  })
  it('文件坏了用默认配置，不崩', () => {
    writeFileSync(join(root, SETTINGS_FILE), '{坏的')
    expect(make().store.get()).toEqual(defaultMediaSettings())
  })
  it('保存时合成文字，存成 media 里的 mp3，配置里只存文件名；重启读回来一样', async () => {
    const { store, files, synthesize } = make()
    const r = await store.save(settingsWith([ttsCue()]))
    expect(r.ok).toBe(true)
    const s = r.settings.cues[0]!.source
    expect(s.type === 'tts' && s.file).toMatch(/^tts-[0-9a-f]{16}\.mp3$/)
    expect(synthesize).toHaveBeenCalledWith('已备注加急', 'longanwen_v3')
    expect(readFileSync(files.resolve((s as { file: string }).file)!, 'utf8')).toBe('mp3:已备注加急')
    expect(make().store.get()).toEqual(r.settings)
  })
  it('文字没变不重新合成；改了文字或音色重新合成', async () => {
    const { store, synthesize } = make()
    const first = await store.save(settingsWith([ttsCue()]))
    await store.save(first.settings)
    expect(synthesize).toHaveBeenCalledTimes(1)
    const changed = structuredClone(first.settings)
    const src = changed.cues[0]!.source
    if (src.type === 'tts') src.voice = 'longhua_v3'
    await store.save(changed)
    expect(synthesize).toHaveBeenCalledTimes(2)
  })
  it('合成的文件被删了，保存时补合成', async () => {
    const { store, files, synthesize } = make()
    const first = await store.save(settingsWith([ttsCue()]))
    const file = (first.settings.cues[0]!.source as { file: string }).file
    unlinkSync(files.resolve(file)!)
    const again = await store.save(first.settings)
    expect(synthesize).toHaveBeenCalledTimes(2)
    expect(files.resolve((again.settings.cues[0]!.source as { file: string }).file)).not.toBeNull()
  })
  it('合成失败：照常保存，这条没有音频，返回提醒', async () => {
    const { store } = make({ synth: async () => Promise.reject(new Error('网络断了')) })
    const r = await store.save(settingsWith([ttsCue()]))
    expect(r.ok).toBe(true)
    expect(r.settings.cues[0]!.source).not.toHaveProperty('file')
    expect(r.warnings[0]?.message).toMatch(/没合成成功.*网络断了/)
  })
  it('没有密钥：照常保存，提醒原因，不发请求', async () => {
    const { store, synthesize } = make({ key: false })
    const r = await store.save(settingsWith([ttsCue()]))
    expect(r.ok).toBe(true)
    expect(synthesize).not.toHaveBeenCalled()
    expect(r.warnings[0]?.message).toMatch(/DASHSCOPE_API_KEY/)
  })
  it('有错（触发词太短）不保存，文件不动', async () => {
    const { store } = make()
    const r = await store.save(settingsWith([cue({ id: 'a', name: 'A', triggers: ['急'] })]))
    expect(r.ok).toBe(false)
    expect(r.errors[0]?.message).toMatch(/至少 2 个字/)
    expect(existsSync(join(root, SETTINGS_FILE))).toBe(false)
    expect(store.get()).toEqual(defaultMediaSettings())
  })
  it('保存后通知订阅者', async () => {
    const { store } = make()
    const seen: unknown[] = []
    store.subscribe((s) => seen.push(s))
    await store.save(settingsWith([]))
    expect(seen).toHaveLength(1)
  })
  it('连点保存：一次一份排着来', async () => {
    let calls = 0
    const { store } = make({ synth: async (t) => (calls++, Buffer.from(t)) })
    await Promise.all([store.save(settingsWith([ttsCue()])), store.save(settingsWith([ttsCue()]))])
    expect(calls).toBe(1)
  })
})
