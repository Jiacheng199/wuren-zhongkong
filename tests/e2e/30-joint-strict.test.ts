import { expect, it } from 'vitest'
import { launchApp, until } from './app'
import { kit, mockConfig, enabled, requireBuild } from './kit'
import { BAIYING_RULES } from '../../src/preload/page/defaultRules'

it.skipIf(!enabled)('实际标签按钮确认，原工作页采集、首讲、续弹和评论唯一，浏览副本可正常操作', {timeout:90000},async()=>{
  requireBuild()
  const app=await launchApp({config:mockConfig({
    levels:{F1:'hint',F2:'confirm',F3:'hint'},products:[],keepExplain:{enabled:true,intervalSec:10},voiceDirectExplain:{enabled:true},
    commentReply:{enabled:true,level:'auto',minIntervalSec:10,maxPerSession:60},
    comments:{answers:[{id:'invoice',keywords:['开票'],answer:'支持开票'}]}
  }),replay:'00:28 现在讲解8号链接\n01:59 欢迎大家'})
  const k=kit(app)
  try {
    await app.run(`
    const home=h.home=h.need("page")
    const host=h.electron.BaseWindow.getAllWindows().find(w=>w.contentView.children.some(v=>v.webContents===home))
    host.setOpacity(0);host.setIgnoreMouseEvents(true);host.showInactive()
    h.view=host.contentView.children.find(v=>v.webContents===home)
    h.bar=h.electron.webContents.getAllWebContents().find(w=>w.getURL().includes('/webTabs/index.html'))
    const hook=wc=>{
      const send=wc.send.bind(wc)
      wc.send=(name,msg)=>{if(name==='page:setRules')msg.payload={...msg.payload,rules:arg};send(name,msg)}
    }
    hook(home)
    h.act=[];h.comments=[]
    home.on('wzk-browse-page',wc=>{if(wc){
      h.copy=wc; hook(wc);wc.ipc.on('page:comment',()=>h.comments.push(1))
      const send=wc.sendInputEvent.bind(wc)
      wc.sendInputEvent=e=>{h.act.push(e.type);send(e)}
    }})
    h.jsBar=s=>h.bar.executeJavaScript(s,true)`,BAIYING_RULES.rules)
    await k.switchPage('?variant=real&live=1&static=1&rowKeys=1&sync=1&listHeight=420&rowHeight=147&count=51',{waitRead:false})
    await until('入口',()=>app.run("return h.jsBar(\"!document.querySelector('#browse').hidden\")"))
    await app.run("await h.jsBar(\"document.querySelector('#browse').click()\")")
    await until('同场确认',()=>app.run("return h.jsBar(\"!document.querySelector('#check').hidden\")"))
    await app.run("await h.jsBar(\"document.querySelector('#confirm').click()\")")
    await until('后台就绪',()=>app.run("return h.jsBar(\"document.querySelector('#browse').dataset.status==='ready'\")"))
    await k.resume()
    await app.run(`await h.copy.executeJavaScript("window.browse=setInterval(()=>__mock.scrollListTo((__mock.listScrollTop()+100)%2600),200);__mock.hostBox().focus();__mock.hostBox().value='草稿';true")`)
    await until('原页完整读取',()=>app.js('console','window.wzk.getCartRead().then(s=>s.complete&&s.known===51)'),38000)
    const first=await k.waitRecent('8号语音',r=>r.kind==='explain'&&r.status!=='executing',18000)
    expect(first).toMatchObject({status:'succeeded',cartIndex:8})
    await app.run(`for(const wc of [h.home,h.copy])await wc.executeJavaScript('__mock.addComment("观众","能开票吗")')`)
    await k.waitRecent('回复',r=>r.kind==='replyComment'&&r.status==='succeeded')
    await until('首轮续弹',async()=>(await k.state()).keepExplain?.count===1,18000)
    const result=await app.run(`return {shown:h.view.getVisible(),inputs:h.act,comments:h.comments,
      view:await h.copy.executeJavaScript("clearInterval(browse);[__mock.state.clicks,__mock.state.explaining,__mock.state.replies,__mock.hostBox().value,document.activeElement===__mock.hostBox()]"),
      home:await h.home.executeJavaScript("[__mock.state.clicks,__mock.state.pops,__mock.state.replies]")}`)
    console.log('实际标签联测',result)
    expect(result).toEqual({shown:false,inputs:[],comments:[],view:[0,8,[],'草稿',true],home:[2,[8],['支持开票']]})
  }catch(e){
    const s=await k.state();console.log('联测失败',s.mode,s.alerts.slice(-2),s.recent.slice(0,3),await app.js('console','window.wzk.getCartRead()'));throw e
  } finally{await app.close()}
})
