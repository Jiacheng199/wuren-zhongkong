// node admin/architecture/build.mjs 输出目录 [现有服务文件 双击入口]
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const [out, service, launcher] = process.argv.slice(2)
const read = f => readFileSync(new URL(f, import.meta.url), 'utf8')
const js = read('atlas.js'), css = read('atlas.css'), data = read('flows.txt')
const rows = data.trim().split('\n')
const names = new Set()
for (const r of rows) {
  if (r.startsWith('#')) continue
  const fields = r.split('|')
  assert([8,9].includes(fields.length) && fields.every(Boolean) && !names.has(fields[0]), r)
  names.add(fields[0])
}
assert(!/[<>&"]|https?:|\/Users\//.test(data))
mkdirSync(out,{recursive:true,mode:0o700})
const save = (file, value, mode=0o600) => writeFileSync(join(out,file),value,{mode})
save('功能架构.html',`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>功能架构</title><style>body{margin:0}${css}</style><body><div id="atlas"></div><script>${js}\nshowAtlas(document.getElementById("atlas"),${JSON.stringify(data)})</script></body></html>`)
save('覆盖清单.md', '# 功能架构\n\nWindows 0.1.122 cceb7ce · Mac 0.1.121 6aba403\n\n未发布的对照实现包括 RD-0050 83caedd、RD-0052 574d1be、RD-0056 dd1852a、RD-0048 dba5e82 和 RD-0051 e2a2d9d。滚动保护与连续补读来自不同分支。网页多标签按 RD-0057 5f854dd 核对，严格隐藏执行按 RD-0048 开发工作树核对，待组合联测。\n\n模块以 src/main 为起点，@ 表示仓库根目录。\n'+rows.map(r=>{
  if (r.startsWith('#')) return '\n## '+r.slice(1)+'\n'
  const [name,,,,,,,ref,state] = r.split('|')
  return '- '+name+' · '+(state || (ref.startsWith('@')?'Mac 本机':'正式版'))+' · '+ref
}).join('\n')+'\n')
if (service && launcher) {
  const assets = {'/index.html': read('../index.html'), '/style.css': read('../style.css')+'\n'+css, '/admin.js': read('../admin.js')+'\n'+js, flows:data}
  const route = "    if (x.action === 'architecture') return { flows: assets.flows }"
  for (const [path,file,mode] of [[service,'server.mjs',0o600],[launcher,'无人中控台管理.command',0o700]]) {
    const src = readFileSync(path,'utf8')
    const match = src.match(/^const assets = (.+)$/m)
    const old = JSON.parse(match[1])
    for (const key of ['/index.html','/style.css','/admin.js']) {
      const previous = old[key].split(key==='/admin.js'?'\nfunction showAtlas(':key==='/style.css'?'\n#guide{':'\0')[0]
      assert(assets[key].includes(previous.trim()) || (key==='/index.html' && assets[key].replace(' <button id="guide">功能架构</button>','')===old[key]), '后台源码不匹配 '+key)
    }
    const point = "    if (x.action === 'list')"
    assert(src.includes(point) && src.indexOf('req.headers.authorization') < src.indexOf(point) && src.includes('req.headers.authorization'))
    const updated = src.includes(route) ? src : src.replace(point,route+'\n'+point)
    save(file,updated.replace(match[0],()=> 'const assets = '+JSON.stringify(assets)),mode)
  }
}
