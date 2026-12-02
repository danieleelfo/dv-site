import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import bgImage from '../assets/DataInFlames.jpg'
import StoryTrialAdvancedTest7 from './StoryTrialAdvancedTest7'

const API = 'https://api.danielevillanova.com'
const TOKEN_KEY = 'dv_google_id_token'
const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID
const AGENT_LANGS = {
  'Story Whisper': [
    ['it','🇮🇹','Italiano','Italian'],['es','🇪🇸','Español','Spanish'],
    ['en','🇬🇧','English','English'],['fr','🇫🇷','Français','French'],
    ['nl','🇳🇱','Nederlands','Dutch'],['ca','CATALAN','Català','Catalan'],
    ['ru','🇷🇺','Русский','Russian'],['uk','🇺🇦','Українська','Ukrainian'],
  ],
  'Night Story': [
    ['it','🇮🇹','Italiano','Italian'],['es','🇪🇸','Español','Spanish'],
    ['en','🇬🇧','English','English'],['fr','🇫🇷','Français','French'],
    ['nl','🇳🇱','Nederlands','Dutch'],['ca','CATALAN','Català','Catalan'],
    ['uk','🇺🇦','Українська','Ukrainian'],['pt','🇵🇹','Português','Portuguese'],
    ['fi','🇫🇮','Suomi','Finnish'],
  ],
}
const AGENTS = ['Story Whisper','Night Story']
const IDEAS = ['idea1','idea2','idea3','idea4']

function decodeToken(token) {
  try {
    const raw = token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')
    return JSON.parse(decodeURIComponent(atob(raw).split('').map(c => '%' + ('00'+c.charCodeAt(0).toString(16)).slice(-2)).join('')))
  } catch { return null }
}
function readToken() {
  try {
    const token = localStorage.getItem(TOKEN_KEY)
    return decodeToken(token)?.exp * 1000 > Date.now() + 5000 ? token : null
  } catch { return null }
}

export default function Test7StoryLab() {
  const { t, i18n } = useTranslation()
  const [token,setToken] = useState(readToken)
  const [role,setRole] = useState(() => readToken() ? 'loading' : 'none')
  const [email,setEmail] = useState('')
  const [chatId,setChatId] = useState(null)
  const [agent,setAgent] = useState('Story Whisper')
  const [lang,setLang] = useState(() => AGENT_LANGS['Story Whisper'].some(x=>x[0]===String(i18n.language).slice(0,2)) ? String(i18n.language).slice(0,2) : 'it')
  const [prompt,setPrompt] = useState('')
  const [audio,setAudio] = useState(true)
  const [fresh,setFresh] = useState(false)
  const [kidsMode,setKidsMode] = useState(false)
  const [busy,setBusy] = useState(false)
  const [elapsed,setElapsed] = useState(0)
  const [story,setStory] = useState('')
  const [audioUrl,setAudioUrl] = useState('')
  const [audioRequested,setAudioRequested] = useState(false)
  const [audioError,setAudioError] = useState(false)
  const [downloading,setDownloading] = useState(false)
  const [downloadError,setDownloadError] = useState('')
  const [error,setError] = useState('')
  const [copied,setCopied] = useState(false)
  const [activeTab,setActiveTab] = useState('standard')
  const loginRef = useRef(null)
  const resultRef = useRef(null)
  const abortRef = useRef(null)
  const [recording,setRecording] = useState(false)
  const [recordedBlob,setRecordedBlob] = useState(null)
  const [recordedUrl,setRecordedUrl] = useState('')
  const recorderRef = useRef(null)
  const chunksRef = useRef([])
  const streamRef = useRef(null)
  const authorized = ['admin','super','demo'].includes(role)
  const canGenerate = authorized && Number.isSafeInteger(chatId) && chatId > 0

  useEffect(() => {
    const onStorage = e => { if(e.key===TOKEN_KEY) setToken(e.newValue && decodeToken(e.newValue)?.exp*1000>Date.now()+5000 ? e.newValue : null) }
    window.addEventListener('storage',onStorage)
    return () => window.removeEventListener('storage',onStorage)
  },[])

  useEffect(() => {
    if(!token){setRole('none');setEmail('');setChatId(null);return}
    setRole('loading');setChatId(null)
    const controller=new AbortController()
    fetch(API+'/api/users/me',{headers:{Authorization:'Bearer '+token},signal:controller.signal})
      .then(r=>r.ok?r.json():null)
      .then(d=>{
        if(!d?.email){setRole('none');setChatId(null);return}
        setEmail(d.email);setRole(d.role||'none')
        const id=Number(d.chat_id);setChatId(Number.isSafeInteger(id)&&id>0?id:null)
      })
      .catch(()=>{if(!controller.signal.aborted){setRole('none');setChatId(null)}})
    return ()=>controller.abort()
  },[token])

  useEffect(() => {
    if(token||!CLIENT_ID)return
    let cancelled=false,tries=0,timer
    const init=()=>{
      if(cancelled)return
      if(!window.google?.accounts?.id){if(++tries<80)timer=setTimeout(init,150);return}
      window.google.accounts.id.initialize({client_id:CLIENT_ID,callback:r=>{
        const value=r?.credential
        const claims=value?decodeToken(value):null
        if(!claims?.exp||claims.exp*1000<=Date.now()+5000)return
        try{localStorage.setItem(TOKEN_KEY,value)}catch{}
        setToken(value)
      }})
      if(loginRef.current){loginRef.current.innerHTML='';window.google.accounts.id.renderButton(loginRef.current,{theme:'filled_black',size:'small',shape:'pill',text:'signin'})}
    }
    init()
    return ()=>{cancelled=true;clearTimeout(timer)}
  },[token])

  useEffect(()=>{if(!busy)return;setElapsed(0);const id=setInterval(()=>setElapsed(x=>x+1),1000);return()=>clearInterval(id)},[busy])
  useEffect(()=>()=>abortRef.current?.abort(),[])
  useEffect(()=>()=> {
    streamRef.current?.getTracks().forEach(track=>track.stop())
    if(recordedUrl)URL.revokeObjectURL(recordedUrl)
  },[recordedUrl])

  function logout(){
    try{localStorage.removeItem(TOKEN_KEY);window.google?.accounts?.id?.disableAutoSelect?.()}catch{}
    setToken(null)
  }
  async function submit(e){
    e.preventDefault()
    if(!token||!canGenerate||!prompt.trim()||busy)return
    setBusy(true);setError('');setStory('');setAudioUrl('');setAudioRequested(audio);setAudioError(false);setDownloadError('')
    const controller=new AbortController();abortRef.current=controller
    const timeout=setTimeout(()=>controller.abort('timeout'),310000)
    const selected=AGENT_LANGS[agent].find(x=>x[0]===lang)
    try{
      const r=await fetch(API+'/api/chat',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},signal:controller.signal,
        body:JSON.stringify({agent,prompt:(audio?'audio e testo ':'')+(kidsMode?'Write a child-friendly story suitable for young children: safe, wholesome, friendly and age-appropriate, with no scary, violent or adult content. ':'')+'Write the story in '+selected[3]+'. '+prompt.trim(),chat_id:chatId,language:lang,fresh_context:fresh})})
      if(!r.ok)throw new Error('HTTP '+r.status)
      const data=await r.json(),answer=String(data.answer||'').trim()
      if(!answer)throw new Error(t('storyTrial.noReply'))
      setStory(answer)
      const rawAudio = [data.audio_filename,data.audio_path,data.audio].find(value => typeof value === 'string' && value.trim()) || ''
      const path = rawAudio.trim()
      const filename = path.split(/[\\/]/).pop().split(/[?#]/)[0]
      if(audio&&filename)setAudioUrl(API+'/api/chat/tts/'+encodeURIComponent(agent)+'/'+encodeURIComponent(filename))
      else if(audio)setAudioError(true)
      setTimeout(()=>resultRef.current?.scrollIntoView({behavior:'smooth',block:'start'}),50)
    }catch(err){
      if(err.name==='AbortError'){if(controller.signal.reason==='timeout')setError(t('storyTrial.timeout'))}
      else setError(t('storyTrial.error',{error:err.message||String(err)}))
    }finally{clearTimeout(timeout);setBusy(false)}
  }
  async function startRecording(){
    try{
      setError('')
      const stream=await navigator.mediaDevices.getUserMedia({audio:true})
      streamRef.current=stream
      const options=MediaRecorder.isTypeSupported('audio/webm;codecs=opus')?{mimeType:'audio/webm;codecs=opus'}:{}
      const recorder=new MediaRecorder(stream,options)
      recorderRef.current=recorder;chunksRef.current=[]
      recorder.ondataavailable=e=>{if(e.data.size)chunksRef.current.push(e.data)}
      recorder.onstop=()=>{
        const blob=new Blob(chunksRef.current,{type:recorder.mimeType||'audio/webm'})
        setRecordedBlob(blob)
        setRecordedUrl(URL.createObjectURL(blob))
        stream.getTracks().forEach(track=>track.stop())
        streamRef.current=null
      }
      recorder.start();setRecording(true)
    }catch(err){setError('Microfono non disponibile: '+(err.message||String(err)))}
  }
  function stopRecording(){
    if(recorderRef.current&&recorderRef.current.state!=='inactive')recorderRef.current.stop()
    setRecording(false)
  }
  async function sendRecording(){
    if(!recordedBlob||busy)return
    setBusy(true);setError('');setStory('');setAudioUrl('');setAudioRequested(audio);setAudioError(false);setDownloadError('')
    try{
      const form=new FormData()
      form.append('audio',recordedBlob,'recording.webm')
      form.append('agent',agent);form.append('language',lang)
      form.append('wants_tts',audio?'true':'false')
      form.append('chat_id',String(chatId))
      form.append('fresh_context',fresh?'true':'false')
      const r=await fetch(API+'/api/chat/audio',{method:'POST',headers:{Authorization:'Bearer '+token},body:form})
      if(!r.ok)throw new Error('HTTP '+r.status)
      const data=await r.json(),answer=String(data.answer||data.content||'').trim()
      if(!answer)throw new Error(t('storyTrial.noReply'))
      setStory(answer)
      const rawAudio=[data.audio_filename,data.audio_path,data.audio].find(value=>typeof value==='string'&&value.trim())||''
      const filename=rawAudio.trim().replace(/\\/g,'/').split('/').pop().split(/[?#]/)[0]
      if(audio&&filename)setAudioUrl(API+'/api/chat/tts/'+encodeURIComponent(agent)+'/'+encodeURIComponent(filename))
      else if(audio)setAudioError(true)
      setRecordedBlob(null);setRecordedUrl('')
      setTimeout(()=>resultRef.current?.scrollIntoView({behavior:'smooth',block:'start'}),50)
    }catch(err){setError(t('storyTrial.error',{error:err.message||String(err)}))}
    finally{setBusy(false)}
  }
  async function copy(){
    try{await navigator.clipboard.writeText(story);setCopied(true);setTimeout(()=>setCopied(false),1800)}catch{}
  }
  async function downloadAudio(){
    if(!audioUrl||downloading)return
    setDownloading(true);setDownloadError('')
    try{
      const response=await fetch(audioUrl)
      if(!response.ok)throw new Error('HTTP '+response.status)
      const blob=await response.blob()
      if(!blob.size)throw new Error(t('storyTrial.emptyAudio'))
      const objectUrl=URL.createObjectURL(blob)
      const link=document.createElement('a')
      link.href=objectUrl
      link.download='story-'+agent.toLowerCase().replace(/\s+/g,'-')+'.ogg'
      document.body.appendChild(link);link.click();link.remove()
      setTimeout(()=>URL.revokeObjectURL(objectUrl),1000)
    }catch(err){setDownloadError(err.message||String(err))}
    finally{setDownloading(false)}
  }
  const styles={
    wrap:{position:'relative',minHeight:'70vh',display:'flex',flexDirection:'column',justifyContent:'center',overflow:'hidden'},
    bg:{position:'absolute',inset:0,width:'100%',height:'100%',objectFit:'cover',opacity:.6},
    overlay:{position:'absolute',inset:0,background:'linear-gradient(180deg,rgba(11,16,21,.25),rgba(11,16,21,.88))'},
    content:{position:'relative',width:'100%',maxWidth:760,margin:'0 auto'},
    card:{background:'rgba(255,255,255,.1)',border:'1px solid rgba(255,255,255,.2)',borderRadius:12,padding:22,backdropFilter:'blur(10px)',marginTop:20},
    label:{display:'block',color:'#e2e8f0',fontWeight:600,marginBottom:8},
    hint:{color:'#94a3b8',fontSize:13,margin:0},
    row:{display:'flex',flexWrap:'wrap',gap:8,alignItems:'center'},
    chip:{padding:'8px 12px',borderRadius:8,border:'1px solid rgba(255,255,255,.3)',background:'rgba(255,255,255,.08)',color:'#cbd5e1',cursor:'pointer'},
    textarea:{width:'100%',boxSizing:'border-box',padding:14,borderRadius:8,border:'1px solid rgba(255,255,255,.3)',background:'rgba(255,255,255,.1)',color:'#e2e8f0',fontSize:16,resize:'vertical',fontFamily:'inherit'},
    small:{padding:'6px 10px',borderRadius:6,border:'1px solid rgba(255,255,255,.3)',background:'rgba(255,255,255,.08)',color:'#cbd5e1',cursor:'pointer'},
    primary:{padding:'14px 18px',borderRadius:10,border:0,background:'#6366f1',color:'#fff',fontSize:17,fontWeight:600,cursor:'pointer'},
    error:{background:'rgba(255,100,100,.2)',border:'1px solid #ff6b6b',borderRadius:8,padding:12,marginTop:16,color:'#ff8585'},
    story:{color:'#e2e8f0',fontSize:17,lineHeight:1.65,whiteSpace:'pre-wrap',margin:0},
  }
  const header = <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,marginBottom:12,minWidth:0}}>
    <h2 style={{color:'#f8fafc',fontSize:'clamp(1.15rem,4.5vw,2rem)',lineHeight:1.15,whiteSpace:'nowrap',margin:0,letterSpacing:'-.025em',minWidth:0}}>🌙 {t('storyTrial.title')}</h2>
    <div style={{display:'flex',justifyContent:'flex-end',alignItems:'center',gap:6,minHeight:28,minWidth:0,flexShrink:0}}>
      {token && role!=='loading' ? <><span title={email} style={{color:'#94a3b8',fontSize:10,maxWidth:145,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{email}</span><button onClick={logout} style={{...styles.small,padding:'4px 7px',fontSize:10,whiteSpace:'nowrap'}}>{t('storyTrial.logout')}</button></> : token ? <span style={styles.hint}>…</span> : <div ref={loginRef} style={{transform:'scale(.88)',transformOrigin:'top right'}}/>}
    </div>
  </div>
  if(!token||role==='loading')return <section className="section container" style={styles.wrap}><img src={bgImage} alt="" style={styles.bg}/><div style={styles.overlay}/><div style={styles.content}>{header}<div style={{...styles.card,marginTop:12}}><h3 style={styles.label}>{t('storyTrial.loginTitle')}</h3><p style={styles.hint}>{t('storyTrial.loginHint')}</p>{!CLIENT_ID&&<p style={styles.error}>{t('storyTrial.clientIdMissing')}</p>}</div></div></section>
  if(!authorized||!chatId)return <section className="section container" style={styles.wrap}><img src={bgImage} alt="" style={styles.bg}/><div style={styles.overlay}/><div style={styles.content}>{header}<div style={styles.card}><p style={styles.error} role="alert">{authorized?t('storyTrial.chatIdMissing'):t('storyTrial.notAuthorized')}</p></div></div></section>
  return <section className="section container" style={styles.wrap}><img src={bgImage} alt="" style={styles.bg}/><div style={styles.overlay}/><div style={styles.content}>
    {header}
    <div style={{display:'flex',flexWrap:'nowrap',gap:8,marginTop:18,width:'100%'}} role="tablist" aria-label={t('storyTrial.title')}>
      <button type="button" role="tab" aria-selected={activeTab==='standard'} onClick={()=>setActiveTab('standard')} style={{...styles.chip,flex:'1 1 0',minWidth:0,whiteSpace:'nowrap',textAlign:'center',...(activeTab==='standard'?{background:'rgba(99,102,241,.4)',borderColor:'#818cf8',color:'#fff'}:{})}}>{t('storyTrial.standardTab')}</button>
      <button type="button" role="tab" aria-selected={activeTab==='advanced'} onClick={()=>setActiveTab('advanced')} style={{...styles.chip,flex:'1 1 0',minWidth:0,whiteSpace:'nowrap',textAlign:'center',...(activeTab==='advanced'?{background:'rgba(99,102,241,.4)',borderColor:'#818cf8',color:'#fff'}:{})}}>{t('storyTrial.advancedTab')}</button>
    </div>
    {activeTab==='advanced' ? <StoryTrialAdvancedTest7 token={token} chatId={chatId} role={role} initialAgent={agent} initialLang={lang}/> : <>
    <div style={styles.card}><form onSubmit={submit} style={{display:'flex',flexDirection:'column',gap:18}}>
      <div style={{display:'flex',alignItems:'center',gap:6,width:'100%',minWidth:0}}>
        <select id="story-trial-agent" aria-label={t('storyTrial.agent')} title={t('storyTrial.agent')} value={agent} disabled={busy||recording} onChange={e=>{const next=e.target.value;setAgent(next);if(!AGENT_LANGS[next].some(x=>x[0]===lang))setLang('it');setStory('');setAudioUrl('');setAudioRequested(false);setAudioError(false)}} style={{flex:'0 0 28%',width:'28%',minWidth:0,boxSizing:'border-box',padding:'6px 4px',borderRadius:7,border:'1px solid rgba(255,255,255,.35)',background:'rgba(15,23,42,.72)',color:'#e2e8f0',fontSize:12,fontFamily:'inherit'}}>{AGENTS.map(name=><option key={name} value={name}>{name==='Story Whisper'?'🌈 ':'🌙 '}{name}</option>)}</select>
        <div style={{display:'flex',alignItems:'center',gap:3,flex:'1 1 0',minWidth:0}}>
          {AGENT_LANGS[agent].map(x=><button key={x[0]} type="button" title={x[2]} aria-label={x[2]} aria-pressed={lang===x[0]} disabled={busy||recording} onClick={()=>setLang(x[0])} style={{display:'flex',alignItems:'center',justifyContent:'center',flex:'1 1 0',minWidth:0,padding:'4px 1px',borderRadius:5,border:'1px solid rgba(203,213,225,.42)',background:lang===x[0]?'rgba(99,102,241,.32)':'rgba(255,255,255,.035)',color:'#e2e8f0',cursor:'pointer',fontSize:9,lineHeight:1.1,whiteSpace:'nowrap',textAlign:'center',...(lang===x[0]?{borderColor:'#a5b4fc',boxShadow:'inset 0 0 0 1px rgba(165,180,252,.18)'}:{})}}>{x[1]==='CATALAN'?<span aria-hidden="true" style={{display:'inline-block',width:12,height:8,verticalAlign:'middle',borderRadius:1,background:'repeating-linear-gradient(to bottom,#f5c842 0 1.2px,#c62828 1.2px 2.4px)'}}/>:x[1]}<span style={{fontSize:8,marginLeft:1}}>{x[0].toUpperCase()}</span></button>)}
        </div>
      </div>
      <div><div style={styles.label}>{t('storyTrial.ideas')}</div><div style={styles.row}>{IDEAS.map(k=><button key={k} type="button" disabled={busy} onClick={()=>setPrompt(t('storyTrial.'+k))} style={styles.small}>{t('storyTrial.'+k)}</button>)}</div></div>
      <div><label htmlFor="story-trial-prompt" style={styles.label}>{t('storyTrial.promptLabel')}</label><textarea id="story-trial-prompt" value={prompt} onChange={e=>setPrompt(e.target.value)} placeholder={t('storyTrial.promptPlaceholder')} rows={3} maxLength={600} disabled={busy} style={styles.textarea}/></div>
      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:5,flexWrap:'nowrap',width:'100%',minWidth:0}}>
        <label style={{display:'inline-flex',alignItems:'center',gap:3,color:'#e2e8f0',fontSize:11,whiteSpace:'nowrap',cursor:'pointer',flexShrink:1,minWidth:0}}><input type="checkbox" checked={audio} onChange={e=>setAudio(e.target.checked)} disabled={busy} style={{margin:0,width:13,height:13,flexShrink:0}}/>🔊 {t('storyTrial.withAudio')}</label>
        <label style={{display:'inline-flex',alignItems:'center',gap:3,color:'#e2e8f0',fontSize:11,whiteSpace:'nowrap',cursor:'pointer',flexShrink:1,minWidth:0}}><input type="checkbox" checked={fresh} onChange={e=>setFresh(e.target.checked)} disabled={busy} style={{margin:0,width:13,height:13,flexShrink:0}}/>{t('storyTrial.freshStory')}</label>
        {agent==='Story Whisper'&&<label style={{display:'inline-flex',alignItems:'center',gap:3,color:'#e2e8f0',fontSize:11,whiteSpace:'nowrap',cursor:'pointer',flexShrink:1,minWidth:0}}><input type="checkbox" checked={kidsMode} onChange={e=>setKidsMode(e.target.checked)} disabled={busy} style={{margin:0,width:13,height:13,flexShrink:0}}/><span>🧒 {t('lele.story.kids')}</span></label>}
        {!recording?<button type="button" disabled={busy} onClick={startRecording} style={{...styles.small,padding:'5px 7px',fontSize:11,whiteSpace:'nowrap',flexShrink:0}}>🎙️ Registra</button>:<button type="button" onClick={stopRecording} style={{...styles.small,padding:'5px 7px',fontSize:11,whiteSpace:'nowrap',flexShrink:0}}>⏹ Stop</button>}
      </div>
      <button type="submit" disabled={busy||recording||!prompt.trim()} style={{...styles.primary,width:'100%',...(busy||recording||!prompt.trim()?{opacity:.5,cursor:'not-allowed'}:{})}}>{busy?t('storyTrial.writing'):'✨ '+t('storyTrial.tell')}</button>
      {recordedUrl&&<><audio controls src={recordedUrl} style={{width:'100%'}}/><div style={styles.row}><button type="button" disabled={busy} onClick={sendRecording} style={styles.small}>{t('storyTrial.sendAudio')}</button><button type="button" disabled={busy} onClick={()=>{setRecordedBlob(null);setRecordedUrl('')}} style={styles.small}>{t('storyTrial.discardRecording')}</button></div></>}
      {busy&&<p style={styles.hint} aria-live="polite">{t('storyTrial.waitHint',{seconds:elapsed})}</p>}
    </form></div>
    {error&&<div style={styles.error} role="alert">{error}</div>}
    {story&&<div ref={resultRef} style={styles.card}><div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:10,flexWrap:'wrap',marginBottom:12}}><strong style={styles.label}>{t('storyTrial.yourStory')}</strong><div style={styles.row}><button onClick={copy} style={styles.small}>{copied?t('storyTrial.copied'):t('storyTrial.copy')}</button><button onClick={()=>{setStory('');setAudioUrl('');setAudioRequested(false);setAudioError(false);setDownloadError('');setPrompt('');setError('');setRecordedBlob(null);setRecordedUrl('')}} style={styles.small}>{t('storyTrial.newStory')}</button></div></div>{audioRequested&&<><audio controls preload="metadata" src={audioUrl||undefined} style={{width:'100%',marginBottom:8}} onError={()=>setAudioError(true)}/>{audioUrl&&<div style={{...styles.row,marginBottom:12}}><button type="button" onClick={downloadAudio} disabled={downloading} style={styles.small}>{downloading?'…':'⬇ OGG'}</button>{downloadError&&<span style={styles.hint} role="alert">Download: {downloadError}</span>}</div>}</>}{audioError&&<p style={styles.hint} role="alert">{t('storyTrial.audioError')}</p>}<p style={styles.story}>{story}</p></div>}
    </>}
  </div></section>
}
