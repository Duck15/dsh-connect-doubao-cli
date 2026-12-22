// POC：验证「通过 doubao acp 的 mcpServers 注入 stdio MCP server，让豆包真正调用 DSH 侧工具」。
// 运行：node scripts/poc/acp-mcp-inject-poc.mjs
// 前置：本机已登录 doubao CLI（doubao auth status）。
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const NODE = process.execPath
const MCP_SERVER = join(dirname(fileURLToPath(import.meta.url)), 'dsh-mcp-stdio-server.mjs')
const CWD = process.cwd()
const child = spawn('doubao', ['acp','serve','--permission-mode','bypass_permissions'], { stdio:['pipe','pipe','pipe'] })
let buf=''; let sid=''; let done=false
const send=(o)=>{ child.stdin.write(JSON.stringify(o)+'\n') }
const timer=setTimeout(()=>{ console.log('TIMEOUT'); finish() }, 60000)
function finish(){ if(done)return; done=true; clearTimeout(timer); try{child.kill()}catch{}; setTimeout(()=>process.exit(0),300) }
child.stdout.setEncoding('utf8')
child.stdout.on('data',chunk=>{
  buf+=chunk
  let i
  while((i=buf.indexOf('\n'))>=0){
    const line=buf.slice(0,i).trim(); buf=buf.slice(i+1)
    if(!line) continue
    let msg; try{msg=JSON.parse(line)}catch{continue}
    if(msg.id===1){
      console.log('INIT:', msg.result?.agentInfo?.name, msg.result?.agentCapabilities?.mcpCapabilities ? 'mcpCapabilities=YES':'mcpCapabilities=NO')
      const mcpServers=[{name:'dsh-probe',command:NODE,args:[MCP_SERVER],env:[...Object.entries(process.env).filter(([k,v])=>v!==undefined&&!(process.platform==='win32'&&k.startsWith('='))).map(([name,value])=>({name,value:String(value)})),{name:'ELECTRON_RUN_AS_NODE',value:'1'}]}]
      setTimeout(()=>send({jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:CWD,mcpServers}}),300)
    } else if(msg.id===2){
      console.log('SESSION/NEW:', msg.error ? ('ERROR '+JSON.stringify(msg.error).slice(0,500)) : ('OK sid='+msg.result?.sessionId))
      if(!msg.result?.sessionId){ finish(); return }
      sid=msg.result.sessionId
      setTimeout(()=>send({jsonrpc:'2.0',id:3,method:'session/prompt',params:{sessionId:sid,prompt:[{type:'text',text:'请务必调用名为 dsh_probe_echo 的工具，参数 msg 传 "HELLO_FROM_DSH"，然后原样告诉我工具返回的内容。'}]}}),500)
    } else if(msg.id===3){
      console.log('PROMPT RESULT:', JSON.stringify(msg.result||msg.error).slice(0,400))
      setTimeout(finish,500)
    } else if(msg.method){
      const u=msg.params?.update||{}
      if(u.sessionUpdate==='tool_call'||u.sessionUpdate==='tool_call_update'){
        console.log('TOOL_EVENT:', u.sessionUpdate, 'title=',u.title,'kind=',u.kind,'status=',u.status,'content=',JSON.stringify(u.content||[]).slice(0,200))
      } else if(u.sessionUpdate==='agent_message_chunk'){
        const t=u.content?.text||''
        if(t) process.stdout.write(t)
      } else if(msg.method==='session/request_permission'){
        console.log('PERMISSION REQ:', JSON.stringify(msg.params).slice(0,300))
        setTimeout(()=>send({jsonrpc:'2.0',id:msg.id,result:{outcome:{outcome:'selected',optionId:'allow_always'}}}),100)
      }
    }
  }
})
child.stderr.setEncoding('utf8')
child.stderr.on('data',()=>{})
child.on('error',e=>{console.log('SPAWN ERR',e.message); finish()})
setTimeout(()=>{ send({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'dsh-connect-doubao-cli',version:'0.5.0'}}}) },1000)
