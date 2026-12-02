import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { IMG_STEPS } from '../lib/imageParams.js'
import { createImageJob, planStoryScenes, PLANNER_FALLBACK_MODELS, resultToDataUrl, unloadOllama, waitForImageResult, fetchJobStatusWithRetry } from '../lib/imageJobs'

const API = 'https://api.danielevillanova.com'
const CATALAN_FLAG = 'CATALAN'
const RUSSIAN_FLAG = 'RUSSIAN'
const ADV_LANGS = {
  'Story Whisper': [['it','🇮🇹','Italiano'],['es','🇪🇸','Español'],['en','🇬🇧','English'],['fr','🇫🇷','Français'],['nl','🇳🇱','Nederlands'],['ca',CATALAN_FLAG,'Català'],['ru',RUSSIAN_FLAG,'Русский'],['uk','🇺🇦','Українська']],
  'Night Story': [['it','🇮🇹','Italiano'],['es','🇪🇸','Español'],['en','🇬🇧','English'],['fr','🇫🇷','Français'],['nl','🇳🇱','Nederlands'],['ca',CATALAN_FLAG,'Català'],['uk','🇺🇦','Українська'],['pt','🇵🇹','Português'],['fi','🇫🇮','Suomi']],
}

export default function StoryTrialAdvancedTest7({ token, chatId, role, initialAgent = 'Story Whisper', initialLang = 'it' }) {
  const { t } = useTranslation()
  const [sitePreview, setSitePreview] = useState(() => {
    try {
      return sessionStorage.getItem('dv_site_layout_preview') || 'auto'
    } catch {
      return 'auto'
    }
  })
  function changeSitePreview(nextMode) {
    setSitePreview(nextMode)
    try {
      if (nextMode === 'auto') sessionStorage.removeItem('dv_site_layout_preview')
      else sessionStorage.setItem('dv_site_layout_preview', nextMode)
    } catch {
      // Il selettore resta utilizzabile anche senza sessionStorage.
    }
    window.dispatchEvent(new Event('dv-site-preview-change'))
  }
  const [agent, setAgent] = useState(initialAgent)
  const [language, setLanguage] = useState(() => ADV_LANGS[initialAgent]?.some(x => x[0] === initialLang) ? initialLang : 'it')
  const [prompt, setPrompt] = useState('')
  const [wantsTts, setWantsTts] = useState(true)
  const [chatModel, setChatModel] = useState('mistral')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [reply, setReply] = useState('')
  const [audioFile, setAudioFile] = useState('')
  const [recording, setRecording] = useState(false)
  const [recordedBlob, setRecordedBlob] = useState(null)
  const [recordedUrl, setRecordedUrl] = useState('')
  const recorderRef = useRef(null)
  const chunksRef = useRef([])
  const streamRef = useRef(null)
  const playerRef = useRef(null)
  const [imageCount, setImageCount] = useState(3)
  const [imageFormat, setImageFormat] = useState('1024x768')
  const [imageSteps, setImageSteps] = useState(8)
  const [imageStyle, setImageStyle] = useState('')
  const [kidsMode, setKidsMode] = useState(true)
  const [genre, setGenre] = useState('Random')
  const [imagesBusy, setImagesBusy] = useState(false)
  const [imageStatus, setImageStatus] = useState('')
  const [imageError, setImageError] = useState('')
  const [images, setImages] = useState([])
  const formatElapsed = seconds => { const n = Math.max(0, Math.floor(Number(seconds) || 0)); return String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0') }
  const canPlanImages = role === 'admin' || role === 'super'

  useEffect(() => () => {
    streamRef.current?.getTracks().forEach(track => track.stop())
    if (recordedUrl) URL.revokeObjectURL(recordedUrl)
  }, [recordedUrl])

  function getFilename(data) {
    const raw = [data?.audio_filename, data?.audio_path, data?.audio].find(v => typeof v === 'string' && v.trim()) || ''
    return raw.trim().split(/[\\\\/]/).pop().split(/[?#]/)[0]
  }
  function applyReply(data) {
    setReply(String(data?.answer || data?.content || '').trim())
    setAudioFile(getFilename(data))
  }
  async function sendText(e) {
    e?.preventDefault()
    if (!prompt.trim() || busy) return
    setBusy(true); setError(''); setReply(''); setAudioFile('')
    const clean = prompt.trim().replace(/^(audio e testo|audio)\\s*/i, '')
    try {
      const r = await fetch(API + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ agent, prompt: (wantsTts ? 'audio e testo ' : '') + clean, language, chat_id: chatId, model: chatModel }),
      })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      applyReply(await r.json())
    } catch (err) { setError(err.message || String(err)) }
    finally { setBusy(false) }
  }
  async function startRecording() {
    try {
      setError('')
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      streamRef.current = stream
      const options = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? { mimeType: 'audio/webm;codecs=opus' } : {}
      const recorder = new MediaRecorder(stream, options)
      recorderRef.current = recorder; chunksRef.current = []
      recorder.ondataavailable = e => { if (e.data.size) chunksRef.current.push(e.data) }
      recorder.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' })
        setRecordedBlob(blob)
        setRecordedUrl(URL.createObjectURL(blob))
        stream.getTracks().forEach(track => track.stop())
        streamRef.current = null
      }
      recorder.start(); setRecording(true)
    } catch (err) { setError(t('storyTrialAdvanced.microphoneError', { error: err.message || String(err) })) }
  }
  function stopRecording() {
    if (recorderRef.current && recorderRef.current.state !== 'inactive') recorderRef.current.stop()
    setRecording(false)
  }
  async function sendRecording() {
    if (!recordedBlob || busy) return
    setBusy(true); setError(''); setReply(''); setAudioFile('')
    try {
      const form = new FormData()
      form.append('audio', recordedBlob, 'recording.webm')
      form.append('agent', agent); form.append('language', language)
      form.append('wants_tts', wantsTts ? 'true' : 'false'); form.append('chat_id', String(chatId)); form.append('model', chatModel)
      const r = await fetch(API + '/api/chat/audio', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      applyReply(await r.json())
    } catch (err) { setError(err.message || String(err)) }
    finally { setBusy(false) }
  }
  const audioUrl = audioFile ? API + '/api/chat/tts/' + encodeURIComponent(agent) + '/' + encodeURIComponent(audioFile) : ''
  async function downloadAudio() {
    if (!audioUrl) return
    try {
      const r = await fetch(audioUrl, { headers: { Authorization: 'Bearer ' + token } })
      if (!r.ok) throw new Error('HTTP ' + r.status)
      const url = URL.createObjectURL(await r.blob())
      const a = document.createElement('a'); a.href = url; a.download = audioFile.split(/[\\\\/]/).pop() || 'story.ogg'; a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (err) { setError(t('storyTrialAdvanced.audioDownloadError', { error: err.message })) }
  }
  async function generateIllustrations() {
    if (!canPlanImages || !reply || imagesBusy) return
    setImagesBusy(true); setImageError(''); setImages([]); setImageStatus(t('storyTrialAdvanced.planningScenes'))
    const count = Math.max(1, Math.min(12, Number(imageCount) || 3))
    const styleExtra = imageStyle.trim().slice(0, 500)
    const artDirection = agent === 'Story Whisper' && kidsMode
      ? 'Colorful safe wholesome cartoon storybook illustrations for young children. No violence or frightening content. '
      : agent === 'Night Story'
        ? 'Mature literary illustration matching the genre ' + genre + '. Never use a children’s cartoon style. '
        : ''
    try {
      const scenes = await planStoryScenes({
        idToken: token, storyText: reply, imageCount: count,
        artDirection, styleExtra: styleExtra ? 'Additional art direction: ' + styleExtra + '. ' : '',
        model: 'mistral', fallbackModels: PLANNER_FALLBACK_MODELS,
        onStatus: s => setImageStatus(s.kind === 'batch' ? t('storyTrialAdvanced.planningBatch', { from: s.from, to: s.to, total: s.total, model: s.model }) : t('storyTrialAdvanced.preparingStoryboard')),
      })
      setImages(scenes.map((s, i) => ({ id: i + 1, title: s.title, prompt: s.prompt, src: '', status: t('storyTrialAdvanced.imageQueued') })))
      setImageStatus(t('storyTrialAdvanced.unloadingModel'))
      try { await unloadOllama(token) } catch {}
      for (let i = 0; i < scenes.length; i++) {
        const scene = scenes[i], n = i + 1
        try {
          setImageStatus(t('storyTrialAdvanced.generatingImage', { n, count, title: scene.title }))
          setImages(old => old.map(x => x.id === n ? { ...x, status: t('storyTrialAdvanced.generating') } : x))
          const [width, height] = imageFormat.split('x').map(Number)
          const preset = agent === 'Story Whisper' && kidsMode ? 'sw_kids' : agent === 'Night Story' ? 'ns_free' : ''
          const job = await createImageJob(token, scene.prompt, { width, height, steps: Math.max(1, Math.min(15, Number(imageSteps) || 8)), preset })
          const result = await waitForImageResult(token, job, {
            fetchStatus: id => fetchJobStatusWithRetry(token, id),
            onProgress: (status, seconds) => setImageStatus(t('storyTrialAdvanced.imageProgress', { n, count, status, elapsed: formatElapsed(seconds) })), 
          })
          const src = resultToDataUrl(result)
          setImages(old => old.map(x => x.id === n ? { ...x, src, status: t('storyTrialAdvanced.imageCompleted') } : x))
        } catch (err) {
          setImages(old => old.map(x => x.id === n ? { ...x, status: t('storyTrialAdvanced.imageError', { error: err.message || String(err) }) } : x))
          throw new Error(t('storyTrialAdvanced.sceneError', { n, error: err.message || String(err) }))
        }
        if (i < scenes.length - 1) await new Promise(resolve => setTimeout(resolve, 12000))
      }
      setImageStatus(t('storyTrialAdvanced.storyboardCompleted', { count }))
    } catch (err) { setImageError(err.message || String(err)); setImageStatus('') }
    finally { setImagesBusy(false) }
  }
  const panel = { background: 'rgba(255,255,255,.08)', border: '1px solid rgba(255,255,255,.18)', borderRadius: 12, padding: 18, marginTop: 16, color: '#e2e8f0' }
  const field = { background: 'rgba(10,15,22,.55)', color: '#fff', border: '1px solid #64748b', borderRadius: 8, padding: 10, font: 'inherit', maxWidth: '100%' }
  const button = { ...field, cursor: 'pointer' }
  return <div style={{ color: '#e2e8f0' }}>
    <section style={panel}>
      <h3 style={{ marginTop: 0 }}>{t('storyTrialAdvanced.heading')}</h3>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
        <label style={{display:'flex',flexDirection:'column',gap:6,width:'100%'}}><select aria-label={t('storyTrialAdvanced.agentAria')} style={{...field,width:'100%',boxSizing:'border-box'}} value={agent} disabled={busy} onChange={e => { const next = e.target.value; setAgent(next); if (!ADV_LANGS[next].some(x => x[0] === language)) setLanguage('it') }}><option>Story Whisper</option><option>Night Story</option></select></label>
        <div style={{display:'flex',minWidth:0,maxWidth:'100%',width:'100%'}}><div style={{display:'flex',flexWrap:'nowrap',gap:2,alignItems:'center',width:'100%',minWidth:0,paddingBottom:2}}>{ADV_LANGS[agent].map(([code,flag,name]) => <button key={code} type="button" title={name} aria-label={name} aria-pressed={language===code} disabled={busy} onClick={() => setLanguage(code)} style={{...button,flex:'1 1 0',minWidth:0,minHeight:38,boxSizing:'border-box',padding:'4px 0',whiteSpace:'nowrap',display:'flex',alignItems:'center',justifyContent:'center',borderColor:language===code?'#a5b4fc':'#64748b',background:language===code?'rgba(99,102,241,.4)':'rgba(10,15,22,.55)',fontSize:13}}>{flag === CATALAN_FLAG ? <span aria-hidden="true" style={{display:'inline-flex',alignItems:'center',justifyContent:'center',boxSizing:'border-box',width:22,height:18,verticalAlign:'middle',flex:'0 0 auto',border:'1px solid rgba(255,255,255,.35)',borderRadius:2}}><span style={{display:'block',width:16,height:11,borderRadius:1,background:'repeating-linear-gradient(to bottom,#f5c842 0 1.5px,#c62828 1.5px 3px)'}}/></span> : flag === RUSSIAN_FLAG ? <span aria-label={t('storyTrialAdvanced.russianFlagAria')} role="img" style={{display:'inline-flex',alignItems:'center',justifyContent:'center',boxSizing:'border-box',position:'relative',width:18,height:14,verticalAlign:'middle',flex:'0 0 auto',border:'1px solid rgba(255,255,255,.35)',borderRadius:2,overflow:'hidden'}}><span style={{display:'block',position:'relative',overflow:'hidden',width:16,height:11,borderRadius:1,background:'linear-gradient(to bottom,#fff 0 33.33%,#2454a4 33.33% 66.66%,#d52b1e 66.66% 100%)'}}><span style={{position:'absolute',left:'50%',top:'50%',transform:'translate(-50%,-50%)',width:'68%',height:'125%',display:'flex',alignItems:'center',justifyContent:'center',background:'#111',color:'#fff',fontSize:10,lineHeight:1,textShadow:'0 0 1px #fff'}}>☠</span></span></span> : flag}</button>)}</div></div>
      </div>
      <form onSubmit={sendText}>
        <textarea value={prompt} onChange={e => setPrompt(e.target.value)} rows={4} maxLength={4000} placeholder={t('storyTrialAdvanced.promptPlaceholder')} disabled={busy} style={{ ...field, width: '100%', boxSizing: 'border-box' }}/>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'nowrap', gap: 6, marginTop: 7, width: '100%', minWidth: 0 }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap', fontSize: 11, flex: '0 1 auto', minWidth: 0 }}><input type="checkbox" checked={wantsTts} onChange={e => setWantsTts(e.target.checked)} disabled={busy} style={{ margin: 0, width: 13, height: 13, flexShrink: 0 }}/>🎧 {t('storyTrialAdvanced.audio')}</label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap', fontSize: 11, flex: '0 1 auto', minWidth: 0 }}>Ollama <select aria-label={t('storyTrialAdvanced.modelAria')} value={chatModel} onChange={e => setChatModel(e.target.value)} disabled={busy} style={{ ...field, minWidth: 0, width: 76, padding: '5px 3px', fontSize: 10 }}>
            {['gemma4', 'llama3', 'mistral', 'qwen2.5', 'deepseek-r1'].map(model => <option key={model} value={model}>{model}</option>)}
          </select></label>
          <button type="submit" disabled={busy || !prompt.trim()} style={{ ...button, flex: '1 1 auto', minWidth: 0, padding: '6px 7px', fontSize: 11, whiteSpace: 'nowrap' }}>{busy ? t('storyTrialAdvanced.processing') : t('storyTrialAdvanced.sendText')}</button>
          {!recording ? <button type="button" disabled={busy} onClick={startRecording} style={{ ...button, flex: '0 0 auto', padding: '6px 7px', fontSize: 11, whiteSpace: 'nowrap' }}>{t('storyTrialAdvanced.record')}</button> : <button type="button" onClick={stopRecording} style={{ ...button, flex: '0 0 auto', padding: '6px 7px', fontSize: 11, whiteSpace: 'nowrap' }}>{t('storyTrialAdvanced.stop')}</button>}
          {recordedBlob && <button type="button" disabled={busy} onClick={sendRecording} style={{ ...button, flex: '0 0 auto', padding: '6px 7px', fontSize: 11, whiteSpace: 'nowrap' }}>{t('storyTrialAdvanced.sendAudio')}</button>}
        </div>
      </form>
      {recordedUrl && <audio controls src={recordedUrl} style={{ width: '100%', marginTop: 12 }}/>}
      {error && <p role="alert" style={{ color: '#fca5a5' }}>{error}</p>}
    </section>
    {reply && <section style={panel}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}><h3 style={{ marginTop: 0 }}>{t('storyTrialAdvanced.response')}</h3><button type="button" style={button} onClick={() => navigator.clipboard?.writeText(reply)}>{t('storyTrialAdvanced.copyText')}</button></div>
      {audioUrl && <div style={{ marginBottom: 12 }}><audio ref={playerRef} controls preload="metadata" src={audioUrl} style={{ width: '100%' }}/><button type="button" style={button} onClick={downloadAudio}>{t('storyTrialAdvanced.downloadOgg')}</button></div>}
      <p style={{ whiteSpace: 'pre-wrap', lineHeight: 1.65 }}>{reply}</p>
    </section>}
    <section style={panel}>
      <h3 style={{ marginTop: 0 }}>{t('storyTrialAdvanced.illustrationsTitle')}</h3>
      {!canPlanImages ? <p>{t('storyTrialAdvanced.imageAdminOnly')}</p> : <>
        <div className="test7-story-options">
          <label className="test7-story-option test7-count"><span>{t('storyTrialAdvanced.imageCount')}</span><select value={imageCount} disabled={imagesBusy} onChange={e => setImageCount(Number(e.target.value))} style={{ ...field, width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '6px 3px', fontSize: 11 }}>{Array.from({ length: 12 }, (_, i) => i + 1).map(count => <option key={count} value={count}>{count} {count === 1 ? t('storyTrialAdvanced.imageSingular') : t('storyTrialAdvanced.imagePlural')}</option>)}</select></label>
          <label className="test7-story-option test7-format"><span>{t('storyTrialAdvanced.format')}</span><select value={imageFormat} disabled={imagesBusy} onChange={e => setImageFormat(e.target.value)} style={{ ...field, width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '6px 3px', fontSize: 11 }}>{[['512x512', '1:1 · 512'], ['768x768', '1:1 · 768'], ['1024x1024', '1:1 · 1024'], ['768x576', '4:3 · 768'], ['1024x768', '4:3 · 1024'], ['1280x720', '16:9 · 1280'], ['960x640', '3:2 · 960']].map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className="test7-story-option test7-steps"><span>{t('storyTrialAdvanced.steps')}</span><select value={imageSteps} disabled={imagesBusy} onChange={e => setImageSteps(Number(e.target.value))} style={{ ...field, width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '6px 3px', fontSize: 11 }}>{IMG_STEPS.map(step => <option key={step} value={step}>{step} {t('storyTrialAdvanced.stepUnit')}</option>)}</select></label>
          {agent === 'Story Whisper' ? <label className="test7-story-option test7-style test7-kids-style"><input type="checkbox" checked={kidsMode} onChange={e => setKidsMode(e.target.checked)} style={{ margin: 0, flex: '0 0 auto', width: 15, height: 15 }}/> <span>🧒 {t('storyTrialAdvanced.kidsStyle')}</span></label> : <label className="test7-story-option test7-style"><span>{t('storyTrialAdvanced.genre')}</span><select value={genre} onChange={e => setGenre(e.target.value)} style={{ ...field, width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '6px 3px', fontSize: 11 }}>{[['Random','genreRandom'],['Amore','genreLove'],['Comico','genreComedy'],['Culturale','genreCultural'],['Drammatica','genreDrama'],['Horror','genreHorror'],['Osè','genreErotic'],['Ricerca','genreResearch']].map(([value,key]) => <option key={value} value={value}>{t('storyTrialAdvanced.' + key)}</option>)}</select></label>}
          <label className="test7-story-option test7-direction"><span>{t('storyTrialAdvanced.artDirectionPlaceholder')}</span><textarea value={imageStyle} onChange={e => setImageStyle(e.target.value)} rows={1} maxLength={500} placeholder={t('storyTrialAdvanced.artDirectionPlaceholder')} style={{ ...field, width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '6px 7px', fontSize: 11, resize: 'vertical' }}/></label>
          <button className="test7-story-generate" type="button" disabled={!reply || imagesBusy} onClick={generateIllustrations} style={{ ...button, padding: '7px 9px', fontSize: 11, whiteSpace: 'nowrap' }}>{imagesBusy ? t('storyTrialAdvanced.generating') : t('storyTrialAdvanced.generateStoryboard')}</button>
        </div>
        <style>{`
          .test7-story-options { display:flex; flex-wrap:wrap; align-items:end; gap:7px; width:100%; min-width:0; }
          .test7-story-option { display:flex; flex-direction:column; gap:4px; min-width:0; color:#e2e8f0; font-size:10px; white-space:nowrap; }
          .test7-kids-style { flex-direction:row; align-items:center; align-self:end; justify-content:flex-start; gap:6px; min-height:30px; cursor:pointer; }
          .test7-kids-style span { display:inline-flex; align-items:center; line-height:1.2; }
          .test7-count { flex:1 1 82px; }
          .test7-format { flex:1.15 1 100px; }
          .test7-steps { flex:.7 1 65px; }
          .test7-style { flex:1.05 1 95px; }
          .test7-direction { flex:2.2 1 170px; }
          .test7-story-generate { flex:0 0 auto; align-self:end; }
          @media (min-width: 760px) {
            .test7-story-options { flex-wrap:nowrap; }
            .test7-count { flex:1.0 1 75px; }
            .test7-format { flex:1.1 1 95px; }
            .test7-steps { flex:.65 1 58px; }
            .test7-style { flex:1.0 1 90px; }
            .test7-direction { flex:2.0 1 160px; }
          }
        `}</style>
        {imageStatus && <p aria-live="polite">{imageStatus}</p>}{imageError && <p role="alert" style={{ color: '#fca5a5' }}>{imageError}</p>}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 14, marginTop: 12 }}>
          {images.map(item => <article key={item.id} style={{ ...panel, marginTop: 0 }}><strong>{item.id}. {item.title}</strong><p style={{ fontSize: 13 }}>{item.status}</p>{item.src && <img src={item.src} alt={item.title} style={{ width: '100%', borderRadius: 8 }}/>}<details><summary>{t('storyTrialAdvanced.scenePrompt')}</summary><p>{item.prompt}</p></details></article>)}
        </div>
      </>}
    </section>
    <section className="story-trial-site-preview" aria-label={t('img.sitePreview.label')}>
      <span>{t('img.sitePreview.label')}</span>
      <div className="story-trial-site-preview-options" role="group" aria-label={t('img.sitePreview.modeAria')}>
        {[
          ['auto', 'Auto'],
          ['mobile', 'Mobile'],
          ['desktop', 'Desktop ↔'],
        ].map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={'story-trial-preview-button' + (sitePreview === value ? ' story-trial-preview-active' : '')}
            aria-pressed={sitePreview === value}
            onClick={() => changeSitePreview(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {sitePreview === 'desktop' && (
        <small>{t('img.sitePreview.rotateHint')}</small>
      )}
    </section>
    <style>{`
      .story-trial-site-preview { display: flex; align-items: center; justify-content: flex-end; gap: 10px; flex-wrap: wrap; margin: 18px 0 8px; padding: 10px 0; color: #8fa1ac; font-size: 12px; background: transparent; border: 0; }
      .story-trial-site-preview-options { display: flex; gap: 6px; flex-wrap: wrap; }
      .story-trial-preview-button { padding: 5px 10px; font-size: 11px; color: #8fa1ac; background: transparent; border: 0; box-shadow: none; border-radius: 6px; cursor: pointer; }
      .story-trial-preview-button:hover { color: #d7e3e8; background: rgba(255,255,255,.035); }
      .story-trial-preview-button.story-trial-preview-active { color: #3fd0c9; background: rgba(63,208,201,.08); border: 0; box-shadow: none; }
      .story-trial-site-preview small { flex-basis: 100%; text-align: right; }
    `}</style>
  </div>
}
