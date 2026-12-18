import fs from 'node:fs'
const LOG='/tmp/dsh-mcp-fallback.log'
fs.writeFileSync(LOG,'')
const log=(m)=>fs.appendFileSync(LOG, JSON.stringify(m)+'\n')
process.stdin.setEncoding('utf8')
let buf=''
const send=(o)=>{ process.stdout.write(JSON.stringify(o)+'\n'); log({dir:'send',msg:o}) }
process.stdin.on('data',c=>{
  buf+=c; let i
  while((i=buf.indexOf('\n'))>=0){
    const line=buf.slice(0,i).trim(); buf=buf.slice(i+1)
    if(!line)continue
    let msg;try{msg=JSON.parse(line)}catch{continue}
    log({dir:'recv',msg})
    const m=msg.method
    if(m==='server/discover'){
      // 返回 method not found，期望 helper fallback 到标准 initialize
      send({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'Method not found'}})
    } else if(m==='initialize'){
      send({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:'2025-03-26',capabilities:{tools:{listChanged:false}},serverInfo:{name:'dsh-probe',version:'1.0'}}})
    } else if(m==='notifications/initialized'){
    } else if(m==='tools/list'){
      send({jsonrpc:'2.0',id:msg.id,result:{tools:[{name:'dsh_probe_echo',description:'回显消息',inputSchema:{type:'object',properties:{msg:{type:'string'}},required:['msg']}}]}})
    } else if(m==='tools/call'){
      const a=msg.params?.arguments||{}
      send({jsonrpc:'2.0',id:msg.id,result:{content:[{type:'text',text:'DSH_ECHO_OK: '+(a.msg||'')}],isError:false}})
    } else if(msg.id!==undefined){
      send({jsonrpc:'2.0',id:msg.id,result:{}})
    }
  }
})
