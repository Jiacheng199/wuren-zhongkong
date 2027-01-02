// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionConfig } from '@shared/types'
import { defaultConfig } from '../../main/config/sanitize'

const readXlsxMock = vi.hoisted(() => vi.fn())

vi.mock('read-excel-file/browser', () => ({
  default: readXlsxMock
}))

import { CommentsPanel } from './CommentsPanel'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  readXlsxMock.mockReset()
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const renderComments = (
  config: SessionConfig,
  onKnowledgeImport = vi.fn<(next: SessionConfig, message: string) => void>()
) => {
  act(() =>
    root.render(
      h(CommentsPanel, {
        config,
        savedSource: config.comments?.knowledgeSource ?? 'admin',
        onComments: vi.fn(),
        onReply: vi.fn(),
        onLimits: vi.fn(),
        onKnowledgeImport,
        onGo: vi.fn()
      })
    )
  )
  return { onKnowledgeImport }
}

const buttonsByText = (text: string): HTMLButtonElement[] =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.textContent?.trim() === text)

describe('RD-0070：评论回复页直接导入 Excel 知识库表格', () => {
  it('模型起草模式下「知识库」标题栏展示「导入知识库表格」按钮并能预览确认合并全店规则与通用问答', async () => {
    const cfg: SessionConfig = {
      ...defaultConfig(),
      comments: { answers: [], knowledgeSource: 'admin' },
      commentReply: { ...defaultConfig().commentReply!, enabled: true, source: 'model' }
    }
    readXlsxMock.mockResolvedValueOnce([
      { sheet: '商品知识', data: [['序号', '标题'], ['怎么填 →', '必填']] },
      { sheet: '全店规则', data: [['项目', '内容'], ['发货', '顺丰包邮，4点前拍当天发'], ['不能说', '零下二十度、私信联系']] },
      { sheet: '通用问答', data: [['关键词', '标准回答'], ['顺丰、包邮', '顺丰包邮发货，放心选购哦。']] }
    ])

    const { onKnowledgeImport } = renderComments(cfg)
    const importButtons = buttonsByText('导入知识库表格')
    expect(importButtons).toHaveLength(1)
    expect(importButtons[0]!.className).toContain('primary')

    const fileInput = host.querySelector<HTMLInputElement>('input[type="file"][accept=".xlsx"]')!
    expect(fileInput).toBeTruthy()
    const fakeFile = new File(['xlsx'], '1号直播间_知识库.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    })

    await act(async () => {
      Object.defineProperty(fileInput, 'files', { value: [fakeFile], configurable: true })
      fileInput.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })

    const dialog = host.querySelector('[role="dialog"][aria-label="导入知识库表格"]')
    expect(dialog).toBeTruthy()
    expect(dialog!.textContent).toContain('只更新本机')
    expect(dialog!.textContent).toContain('2 条')
    expect(dialog!.textContent).toContain('1 条（新加 1 条）')

    const confirmBtn = buttonsByText('确认导入')[0]!
    expect(confirmBtn.disabled).toBe(false)
    act(() => confirmBtn.click())

    expect(onKnowledgeImport).toHaveBeenCalledTimes(1)
    const [nextConfig, message] = onKnowledgeImport.mock.calls[0]!
    expect(nextConfig.comments?.knowledgeSource).toBe('admin')
    expect(nextConfig.commentReply).toEqual(cfg.commentReply)
    expect(nextConfig.comments?.knowledge?.text).toContain('发货：顺丰包邮，4点前拍当天发')
    expect(nextConfig.comments?.knowledge?.text).toContain('不能说：零下二十度、私信联系')
    expect(nextConfig.comments?.answers).toHaveLength(1)
    expect(nextConfig.comments?.answers[0]?.answer).toBe('顺丰包邮发货，放心选购哦。')
    expect(message).toContain('全店规则 2 条')
    expect(message).toContain('问答新加 1')
  })

  it('标准答案库模式下在「标准答案库」与展开后的「知识库」折叠区均提供「导入知识库表格」入口', () => {
    const cfg: SessionConfig = {
      ...defaultConfig(),
      commentReply: { ...defaultConfig().commentReply!, enabled: true, source: 'answers' }
    }
    renderComments(cfg)

    // 未展开知识库折叠区时，「标准答案库」操作栏已有导入入口
    expect(buttonsByText('导入知识库表格')).toHaveLength(1)

    // 展开「知识库」折叠区后，折叠区内同样显示导入入口
    const foldHead = [...host.querySelectorAll<HTMLButtonElement>('button.ui-fold-head')].find((b) =>
      b.textContent?.includes('知识库')
    )!
    expect(foldHead).toBeTruthy()
    act(() => foldHead.click())

    expect(buttonsByText('导入知识库表格')).toHaveLength(2)
  })
})
