import { useEffect, useState } from 'react'
import StoryTrialAdvancedTest7 from './StoryTrialAdvancedTest7'

const TOKEN_KEY = 'dv_google_id_token'
const API = 'https://api.danielevillanova.com'

export default function Test7() {
  const [token] = useState(() => {
    try { return localStorage.getItem(TOKEN_KEY) || '' } catch { return '' }
  })
  const [profile, setProfile] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!token) return
    const controller = new AbortController()
    fetch(API + '/api/users/me', { headers: { Authorization: 'Bearer ' + token }, signal: controller.signal })
      .then(r => r.ok ? r.json() : Promise.reject(new Error('Sessione non valida: HTTP ' + r.status)))
      .then(setProfile)
      .catch(err => { if (!controller.signal.aborted) setError(err.message || String(err)) })
    return () => controller.abort()
  }, [token])

  return <main className="section container" style={{ maxWidth: 900, minHeight: '70vh', paddingTop: 24 }}>
    <h2 style={{ marginBottom: 8 }}>Test7 · Story Trial – Generador de historias</h2>
    <p style={{ color: 'var(--muted, #94a3b8)', fontSize: 13, marginBottom: 16 }}>Anteprima isolata delle opzioni del generatore. Le modifiche non toccano Story Trial.</p>
    {!token && <p>Apri prima Story Trial e accedi con Google, poi torna qui.</p>}
    {error && <p role="alert" style={{ color: '#f87171' }}>{error}</p>}
    {profile && <StoryTrialAdvancedTest7 token={token} chatId={Number(profile.chat_id) || 0} role={profile.role || 'none'} />}
  </main>
}
