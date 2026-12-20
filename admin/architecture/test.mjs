import http from "node:http"
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAdmin } from '../server.mjs'

const dir = mkdtempSync(join(tmpdir(), 'admin-test-'))
const {ui,lan,token} = createAdmin(dir,'127.0.0.1')
try {
  for (const server of [ui,lan]) {
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  const request = (server, key, origin='http://127.0.0.1:18640') => new Promise((resolve,reject)=>{
    const req = http.request({hostname:'127.0.0.1',port:server.address().port,path:'/api',method:'POST',
      headers:{host:'127.0.0.1:18640',origin,authorization:'Bearer '+key}}, res=>{
      let data=''
      res.on('data',part=>data+=part)
      res.on('end',()=>resolve({status:res.statusCode,data}))
    })
    req.on('error',reject)
    req.end(JSON.stringify({action:'architecture'}))
  })
  assert.equal((await request(ui,'')).status,403)
  assert.equal((await request(ui,token,'http://example.invalid')).status,403)
  assert.equal((await request(lan,token)).status,403)
  const result = await request(ui,token)
  assert.equal(result.status,200)
  assert.equal(JSON.parse(result.data).flows,readFileSync(new URL('flows.txt',import.meta.url),'utf8'))
} finally {
  ui.close()
  lan.close()
  rmSync(dir,{recursive:true,force:true})
}
