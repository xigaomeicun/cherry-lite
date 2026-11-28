import { describe, expect, it } from 'vitest'

import {
  balanceInlineTags,
  escapeInline,
  htmlVisibleLength,
  markdownToRichHtml,
  markdownToTelegramHtmlSafe,
  planTelegramSend,
  renderTelegramHtml,
  splitMarkdownByHtmlLimit
} from '../markdownTg'

/** 行内/块级标签是否严格嵌套；返回错误描述，合法返回 null */
function nestingError(html: string): string | null {
  const stack: string[] = []
  for (const t of html.matchAll(/<(\/?)(b|i|u|s|tg-spoiler|a|pre|code|blockquote)(\s[^>]*)?>/gi)) {
    const name = t[2].toLowerCase()
    if (!t[1]) stack.push(name)
    else {
      const top = stack.pop()
      if (top !== name) return `expected </${top}> found </${name}>`
    }
  }
  return stack.length ? `unclosed <${stack.join('>, <')}>` : null
}

function tableHeavy(rows: number): string {
  return (
    '## 一、概览\n\n| 关键属性 | 说明 |\n|---|---|\n' +
    Array.from({ length: rows }, (_, i) => `| **属性${i}** | 这是第${i}行的说明，包含一些中文内容与 **粗体** |`).join(
      '\n'
    ) +
    '\n\n---\n\n## 二、结论\n\n结尾段落。'
  )
}

/** Markdown 仍 < 4096 的前提下尽量多放行：线上「3811 字符 → 可见 4647」的形态 */
function denseTable(): string {
  let rows = 10
  while (tableHeavy(rows + 1).length < 4096) rows++
  return tableHeavy(rows)
}

describe('escapeInline / balanceInlineTags (crossing inline tags)', () => {
  it.each([
    '**粗体里 *斜体** 还没闭合*',
    '*斜体里 **粗体* 还没闭合**',
    '价格 **$4,500 万 *约** 合 3 亿*',
    '~~删除 **粗~~ 体**',
    '__下划 **粗__ 体**',
    '**a ~~b** c~~'
  ])('never emits crossing tags: %s', (md) => {
    expect(nestingError(escapeInline(md))).toBeNull()
  })

  it('repairs crossing: close inner, close target, reopen inner', () => {
    expect(balanceInlineTags('<b>a <i>b</b> c</i>')).toBe('<b>a <i>b</i></b><i> c</i>')
  })

  it('drops orphan closers, closes dangling openers, strips empty tags', () => {
    expect(balanceInlineTags('x</b>y')).toBe('xy')
    expect(balanceInlineTags('<b>x')).toBe('<b>x</b>')
    expect(balanceInlineTags('<b></b>x')).toBe('x')
  })

  it('leaves valid html untouched (incl. <br> / <blockquote>)', () => {
    const ok = '正常 <b>bold</b> <i>it</i> <a href="https://x.y">l</a> <br> <blockquote>q</blockquote>'
    expect(balanceInlineTags(ok)).toBe(ok)
  })

  it('does not change ordinary bold / italic / code', () => {
    expect(escapeInline('**b** *i* `c`')).toBe('<b>b</b> <i>i</i> <code>c</code>')
  })
})

describe('splitMarkdownByHtmlLimit (expansion-aware split)', () => {
  it('fixture really expands beyond 4096 after conversion', () => {
    const md = denseTable()
    expect(md.length).toBeLessThan(4096)
    expect(htmlVisibleLength(renderTelegramHtml(md))).toBeGreaterThan(4096)
  })

  it('every part stays within the limit and has balanced tags', () => {
    const parts = splitMarkdownByHtmlLimit(denseTable(), renderTelegramHtml)
    expect(parts.length).toBeGreaterThan(1)
    for (const p of parts) {
      const html = renderTelegramHtml(p)
      expect(htmlVisibleLength(html)).toBeLessThanOrEqual(4096)
      expect(nestingError(html)).toBeNull()
    }
  })

  it('splits big tables by row, repeats the header, keeps all rows', () => {
    const parts = splitMarkdownByHtmlLimit(tableHeavy(200), renderTelegramHtml)
    expect(parts.length).toBeGreaterThanOrEqual(3)
    for (const p of parts.slice(1)) {
      if (/^\|/m.test(p)) expect(p).toContain('| 关键属性 | 说明 |')
    }
    const joined = parts.join('\n')
    for (let i = 0; i < 200; i++) expect(joined).toContain(`属性${i}**`)
  })

  it('does not leave a lone heading as its own message', () => {
    const parts = splitMarkdownByHtmlLimit(tableHeavy(200), renderTelegramHtml)
    expect(parts[0].trim()).not.toBe('## 一、概览')
  })

  it('never splits inside a fenced code block', () => {
    const md = '说明\n\n```js\nconst a = 1\n\nconst b = 2\n```\n\n' + '文字段落。'.repeat(900)
    const parts = splitMarkdownByHtmlLimit(md, renderTelegramHtml)
    expect(parts.some((p) => p.includes('const a = 1\n\nconst b = 2'))).toBe(true)
    for (const p of parts) expect(nestingError(renderTelegramHtml(p))).toBeNull()
  })

  it('keeps short messages in one piece', () => {
    expect(splitMarkdownByHtmlLimit('你好 **世界**', renderTelegramHtml)).toEqual(['你好 **世界**'])
  })
})

describe('expandable quotes and details', () => {
  it('keeps short quotes as plain blockquote', () => {
    const html = markdownToTelegramHtmlSafe('> a\n> b')
    expect(html).toMatch(/<blockquote>/)
    expect(html).not.toMatch(/expandable/)
    expect(nestingError(html)).toBeNull()
  })

  it('expands long quotes by line count', () => {
    const md = Array.from({ length: 8 }, (_, i) => `> line ${i}`).join('\n')
    const html = markdownToTelegramHtmlSafe(md)
    expect(html).toMatch(/<blockquote expandable>/)
    expect(nestingError(html)).toBeNull()
  })

  it('keeps long quotes expanded when expandableQuotes is false', () => {
    const md = [
      '> 🎬 **draw_status**',
      '>',
      '> **总览**',
      '> • 本地队列：3',
      '>',
      '> **队列**',
      '> 1. 人物1',
      '>    • 场景：x'
    ].join('\n')
    const html = markdownToTelegramHtmlSafe(md, { expandableQuotes: false })
    expect(html).toMatch(/<blockquote>/)
    expect(html).not.toMatch(/expandable/)
    expect(html).toContain('总览')
  })

  it('maps MarkdownV2 **> and || to expandable', () => {
    const html = markdownToTelegramHtmlSafe('**>头\n>中\n>尾||')
    expect(html).toMatch(/<blockquote expandable>/)
    expect(html).not.toMatch(/\|\|/)
    expect(html).toContain('头')
    expect(html).toContain('尾')
  })

  it('maps details to expandable blockquote on the safe path', () => {
    const html = markdownToTelegramHtmlSafe('<details><summary>标题</summary>\n\n里面 **粗**\n</details>')
    expect(html).toMatch(/<blockquote expandable>/)
    expect(html).toContain('<b>标题</b>')
    expect(html).toContain('<b>粗</b>')
    expect(html).not.toMatch(/<details/i)
    expect(html).not.toContain('▶')
  })

  it('leaves details inside fences as literals', () => {
    const html = markdownToTelegramHtmlSafe('```\n<details>\n<summary>x</summary>\ny\n</details>\n```')
    expect(html).toContain('&lt;details&gt;')
    expect(html).not.toMatch(/<blockquote expandable>/)
  })

  it('keeps official details on the rich path', () => {
    const { html } = markdownToRichHtml('<details><summary>折叠</summary>\n\n内容 **粗**\n</details>')
    expect(html).toMatch(/<details>/)
    expect(html).toContain('<summary>折叠</summary>')
    expect(html).toContain('<b>粗</b>')
  })

  it('keeps blockquotes inside rich details', () => {
    const { html } = markdownToRichHtml('<details><summary>折</summary>\n\n> 引用行\n</details>')
    expect(html).toMatch(/<details>/)
    expect(html).toMatch(/<blockquote>/)
  })

  it('renders rich HTML tables with bordered striped', () => {
    const { html, hasTables } = markdownToRichHtml('| A | B |\n|---|---|\n| 1 | 2 |')
    expect(hasTables).toBe(true)
    expect(html).toContain('<table bordered striped>')
  })

  it('shifts rich headings down 3 levels (#→h4, ###+→h6)', () => {
    const { html } = markdownToRichHtml('# 一\n\n## 二\n\n### 三\n\n###### 六')
    expect(html).toContain('<h4>一</h4>')
    expect(html).toContain('<h5>二</h5>')
    expect(html).toContain('<h6>三</h6>')
    expect(html).toContain('<h6>六</h6>')
    expect(html).not.toMatch(/<h[123]>/)
  })
})

describe('planTelegramSend', () => {
  it('markdown: each piece is valid HTML under 4096, plain fallback is per piece', () => {
    const md = denseTable()
    const pieces = planTelegramSend(md)
    expect(pieces.length).toBeGreaterThan(1)
    for (const piece of pieces) {
      expect(htmlVisibleLength(piece.html)).toBeLessThanOrEqual(4096)
      expect(nestingError(piece.html)).toBeNull()
      // 降级文本只含本段，绝不是整篇原文
      expect(piece.plain.length).toBeLessThan(md.length)
    }
  })

  it('markdown: drops whitespace-only input (nothing to send)', () => {
    expect(planTelegramSend('')).toEqual([])
    expect(planTelegramSend('  \n \n')).toEqual([])
  })

  it('richTables: table pieces go via sendRichMessage HTML and keep <table>', () => {
    const md = '| A | B |\n|---|---|\n| 1 | 2 |\n\n正文 **粗**'
    const off = planTelegramSend(md)
    expect(off.every((p) => p.via === 'html')).toBe(true)
    expect(off.some((p) => p.html.includes('<table'))).toBe(false)

    const on = planTelegramSend(md, { richTables: true })
    expect(on.length).toBeGreaterThan(0)
    expect(on.every((p) => p.via === 'rich')).toBe(true)
    expect(on.some((p) => p.html.includes('<table'))).toBe(true)
  })

  it('rawHtml: passes through and chunks by raw length (legacy behaviour)', () => {
    const html = `<b>${'a'.repeat(5000)}</b>`
    const pieces = planTelegramSend(html, { rawHtml: true })
    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.map((p) => p.html).join('')).toContain('a'.repeat(100))
    expect(planTelegramSend('', { rawHtml: true })).toEqual([])
  })
})
