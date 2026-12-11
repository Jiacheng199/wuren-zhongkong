import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RUN_MARKER_FILE, beginRun } from './runMarker'

let root: string
let dir: string
let clock: number
const now = (): number => clock
const dead = (): boolean => false

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wzk-marker-'))
  // 目录还不存在：要能自己建
  dir = join(root, 'stability')
  clock = Date.parse('2026-12-13T20:00:00+08:00')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('运行标记', () => {
  it('第一次启动：不算异常退出，并写下标记', () => {
    const run = beginRun({ dir, now, pid: 100, isAlive: dead })
    expect(run.crashed).toBe(false)
    expect(run.previous).toBeUndefined()
    expect(existsSync(join(dir, RUN_MARKER_FILE))).toBe(true)
  })

  it('正常退出后再启动：不算异常退出', () => {
    beginRun({ dir, now, pid: 100, isAlive: dead }).end()
    expect(existsSync(join(dir, RUN_MARKER_FILE))).toBe(false)
    expect(beginRun({ dir, now, pid: 101, isAlive: dead }).crashed).toBe(false)
  })

  it('没走到正常退出（崩溃、被杀、断电）：下次启动算异常退出', () => {
    beginRun({ dir, now, pid: 100, isAlive: dead })
    clock += 60_000
    const next = beginRun({ dir, now, pid: 101, isAlive: dead })
    expect(next.crashed).toBe(true)
    expect(next.previous?.pid).toBe(100)
    // 这次正常退出后，再下一次就不算了
    next.end()
    expect(beginRun({ dir, now, pid: 102, isAlive: dead }).crashed).toBe(false)
  })

  it('标记文件内容坏了：也算异常退出', () => {
    beginRun({ dir, now, pid: 100, isAlive: dead })
    writeFileSync(join(dir, RUN_MARKER_FILE), '{"pid":', 'utf8')
    expect(beginRun({ dir, now, pid: 101, isAlive: dead }).crashed).toBe(true)
  })

  it('记了崩溃之后，end 不会删标记；下次启动算异常退出，并带上崩溃次数', () => {
    const run = beginRun({ dir, now, pid: 100, isAlive: dead })
    expect(run.recordCrash('boom')).toBe(1)
    run.end()
    expect(existsSync(join(dir, RUN_MARKER_FILE))).toBe(true)

    clock += 5_000
    const second = beginRun({ dir, now, pid: 101, isAlive: dead })
    expect(second.crashed).toBe(true)
    expect(second.previous?.crashReason).toBe('boom')
    expect(second.recordCrash('boom2')).toBe(2)

    clock += 5_000
    const third = beginRun({ dir, now, pid: 102, isAlive: dead })
    expect(third.recordCrash('boom3')).toBe(3)
  })

  it('崩溃次数只算时间窗口内的（默认 10 分钟）', () => {
    beginRun({ dir, now, pid: 100, isAlive: dead }).recordCrash('boom')
    clock += 11 * 60_000
    expect(beginRun({ dir, now, pid: 101, isAlive: dead }).recordCrash('boom')).toBe(1)
  })

  it('标记属于另一个还活着的实例：不算异常退出，也不动它的标记', () => {
    beginRun({ dir, now, pid: 100, isAlive: dead })
    const other = beginRun({ dir, now, pid: 200, isAlive: (pid) => pid === 100 })
    expect(other.crashed).toBe(false)
    expect(other.ownedByOther).toBe(true)
    other.end()
    expect(existsSync(join(dir, RUN_MARKER_FILE))).toBe(true)
  })

  it('上一个实例是崩溃后退出的：即使进程号恰好还在用，也算异常退出', () => {
    beginRun({ dir, now, pid: 100, isAlive: dead }).recordCrash('boom')
    expect(beginRun({ dir, now, pid: 200, isAlive: () => true }).crashed).toBe(true)
  })

  it('目录写不了也不抛错', () => {
    const file = join(root, 'not-a-dir')
    writeFileSync(file, 'x', 'utf8')
    // “目录其实是个文件”时读标记：Mac 上报“不是目录”，Windows 上报“文件不存在”，
    // 所以 crashed 在两边不一样，这里只要求不抛错
    let run: ReturnType<typeof beginRun> | undefined
    expect(() => (run = beginRun({ dir: file, now, pid: 100, isAlive: dead }))).not.toThrow()
    if (!run) return
    expect(() => run!.recordCrash('boom')).not.toThrow()
    expect(() => run!.end()).not.toThrow()
  })
})
