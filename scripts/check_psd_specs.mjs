// Local, read-only check. One SKU per invocation. No file names or full text in the report.
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'
import {readQuantities,specLabels,pullTotalIssue} from '../app/src/bj/quantities.ts'

function usage(){
  console.error('node --experimental-strip-types scripts/check_psd_specs.mjs --rolls 12 --ply 4 front.psd side.psd top.psd\n可选字段 --rolls 卷数、--packs 包数、--pulls 抽数、--total-pulls 整提总抽数、--ply 层数。每个文件都应包含指定字段。')
}
function main(){
  const options=Object.fromEntries(Object.keys(specLabels).map(k=>[k==='totalPulls'?'total-pulls':k,{type:'string',multiple:true}]))
  let args
  try{args=parseArgs({options,allowPositionals:true})}catch{usage();return 2}
  const {values,positionals}=args
  for(const key of Object.keys(values)){
    if(values[key].length!==1){usage();return 2}
    values[key]=values[key][0]
  }
  if(values['total-pulls']!==undefined){
    values.totalPulls=values['total-pulls']
    delete values['total-pulls']
  }
  if(!positionals.length||!Object.keys(values).length||Object.values(values).some(x=>!/^[1-9]\d{0,5}$/.test(x))){
    usage();return 2
  }
  const reader=fileURLToPath(new URL('./read_psd_text.py',import.meta.url))
  const checks=positionals.map((file,i)=>{
    const child=spawnSync(process.env.PYTHON||'python3',['-B',reader,file],{encoding:'utf8',timeout:60000})
    if(child.status!==0)return {file:i+1,error:'无法读取。请检查 PSD 文件、Python 和 psd-tools 环境。'}
    const facts=readQuantities(JSON.parse(child.stdout))
    const issues=[]
    for(const key of Object.keys(specLabels)){
      const valuesFound=[...new Set(facts.filter(f=>f.unit===key).map(f=>f.value))]
      if(valuesFound.length>1)issues.push(key+':conflict')
      if(values[key]===undefined)continue
      if(!valuesFound.length)issues.push(key+':unverified')
      else if(valuesFound.some(v=>v!==Number(values[key])))issues.push(key+':unexpected')
    }
    const relation=pullTotalIssue(facts)
    if(relation)issues.push('totalPulls:'+relation)
    if(values.packs&&values.pulls&&facts.some(f=>f.unit==='totalPulls'&&f.value!==Number(values.packs)*Number(values.pulls)))
      issues.push('totalPulls:order-product')
    return {file:i+1,facts,issues}
  })
  const code=checks.some(c=>c.error)?2:checks.some(c=>c.issues.length)?1:0
  console.log(JSON.stringify({productionApproved:false,scope:'enabled-text-only',expected:values,checks},null,2))
  return code
}
process.exitCode=main()
