import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseRange, startMediaServer, type MediaServer } from './server'

describe('Range 解析', () => {
  it('单段', () => {
    expect(parseRange(undefined, 100)).toBeNull()
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 })
    expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange('bytes=50-500', 100)).toEqual({ start: 50, end: 99 })
  })
  it('不合法', () => {
    expect(parseRange('bytes=100-', 100)).toBe('invalid')
    expect(parseRange('bytes=5-1', 100)).toBe('invalid')
    expect(parseRange('bytes=-', 100)).toBe('invalid')
    expect(parseRange('bytes=0-1,3-4', 100)).toBe('invalid')
    expect(parseRange('items=0-1', 100)).toBe('invalid')
  })
})

describe('本机素材服务', () => {
  let dir: string
  let server: MediaServer
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'wzk-media-srv-'))
    writeFileSync(join(dir, 'audio-1.mp3'), '0123456789')
    server = await startMediaServer((name) => (name === 'audio-1.mp3' ? join(dir, name) : null))
  })
  afterAll(async () => {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  it('只监听 127.0.0.1，地址带口令', () => {
    expect(server.urlFor('audio-1.mp3')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/audio-1\.mp3$/)
  })
  it('给整个文件，类型对', async () => {
    const r = await fetch(server.urlFor('audio-1.mp3'))
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('audio/mpeg')
    expect(await r.text()).toBe('0123456789')
  })
  it('支持 Range（视频要用）', async () => {
    const r = await fetch(server.urlFor('audio-1.mp3'), { headers: { Range: 'bytes=2-4' } })
    expect(r.status).toBe(206)
    expect(r.headers.get('content-range')).toBe('bytes 2-4/10')
    expect(await r.text()).toBe('234')
    const bad = await fetch(server.urlFor('audio-1.mp3'), { headers: { Range: 'bytes=20-' } })
    expect(bad.status).toBe(416)
  })
  it('口令不对、文件不在、带目录一律 404', async () => {
    const base = `http://127.0.0.1:${server.port}`
    expect((await fetch(`${base}/wrongtoken/audio-1.mp3`)).status).toBe(404)
    expect((await fetch(server.urlFor('nope.mp3'))).status).toBe(404)
    expect((await fetch(server.urlFor('../audio-1.mp3'))).status).toBe(404)
    expect((await fetch(server.urlFor('audio-1.mp3'), { method: 'POST' })).status).toBe(404)
  })
})
