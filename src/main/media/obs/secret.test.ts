import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createObsSecretStore } from './secret'

/** 假的加密：反转再加前缀，够看出“不是明文存的” */
const fakeSafe = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s: string) => Buffer.from(`enc:${[...s].reverse().join('')}`),
  decryptString: (b: Buffer) => [...b.toString().replace(/^enc:/, '')].reverse().join('')
})

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wzk-obs-secret-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('OBS 密码（加密存本机，只写不读）', () => {
  it('填了：文件里不是明文；has 为 true；连接用的 get 拿得到', () => {
    const s = createObsSecretStore({ dir, safeStorage: fakeSafe() })
    expect(s.has()).toBe(false)
    s.set('obs-密码')
    expect(s.has()).toBe(true)
    expect(s.get()).toBe('obs-密码')
    expect(readFileSync(join(dir, 'media-obs-secret.json'), 'utf8')).not.toContain('obs-密码')
  })
  it('空字符串清空', () => {
    const s = createObsSecretStore({ dir, safeStorage: fakeSafe() })
    s.set('x1')
    s.set('')
    expect(s.has()).toBe(false)
  })
  it('按连接 id 各存各的（以后多个 OBS）', () => {
    const s = createObsSecretStore({ dir, safeStorage: fakeSafe() })
    s.set('a', 'room1')
    s.set('b', 'room2')
    expect(s.get('room1')).toBe('a')
    expect(s.get('room2')).toBe('b')
    expect(s.has()).toBe(false)
  })
  it('这台电脑不能加密保存：不保存，说清楚', () => {
    const s = createObsSecretStore({ dir, safeStorage: fakeSafe(false) })
    expect(() => s.set('x')).toThrow('不能加密保存')
    expect(s.canStore()).toBe(false)
  })
  it('换行、太长不收', () => {
    const s = createObsSecretStore({ dir, safeStorage: fakeSafe() })
    expect(() => s.set('a\nb')).toThrow('换行')
    expect(() => s.set('x'.repeat(201))).toThrow('太长')
  })
})
