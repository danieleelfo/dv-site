// ============================================================
// BarAI Admin Console
// Frontend prepared for the authenticated BarAI Admin API.
// ============================================================

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import TestBarAI from './TestBarAI.jsx'
import Test6 from './Test6.jsx'
import InventoryDashboard from './InventoryDashboard.jsx'
import barBackground from '../assets/file_0000000022e481f48dcc21720e309739.png'

const LELE_API_URL = 'https://api.danielevillanova.com'
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID
const TOKEN_STORAGE_KEY = 'bar_ai_admin_id_token'

// Stessa whitelist della Console Leles — stesso account, stesso accesso.
const ALLOWED_EMAILS = [
  'dannybydanny@hotmail.com',
  'salatinodenise@gmail.com',
]

// Config tabelle lato frontend — deve restare in sincrono con TABLES in
// admin_routes.py (bar_ai). Qui solo label/tipo per generare i form,
// la whitelist/validazione vera resta sempre lato backend.
const TABLE_CONFIGS = {
  ingredients: {
    label: 'Ingredienti',
    pk: 'ingredient_id',
    fields: [
      { name: 'name', label: 'Nome', type: 'text' },
      { name: 'unit', label: 'Unità', type: 'text' },
      { name: 'bottle_size_ml', label: 'Bottiglia (ml)', type: 'number' },
    ],
  },
  recipes: {
    label: 'Ricette',
    pk: 'recipe_id',
    fields: [
      { name: 'product_id', label: 'Prodotto', type: 'select', options: 'products' },
      { name: 'ingredient_id', label: 'Ingrediente', type: 'select', options: 'ingredients' },
      { name: 'quantity_per_serving', label: 'Quantità/porzione', type: 'number' },
    ],
  },
  inventory: {
    label: 'Magazzino',
    pk: 'ingredient_id',
    fields: [
      { name: 'ingredient_id', label: 'Ingrediente', type: 'select', options: 'ingredients', pkOnInsert: true },
      { name: 'stock_level', label: 'Scorta attuale', type: 'number' },
      { name: 'min_threshold', label: 'Soglia minima', type: 'number' },
    ],
  },
}

function decodeJwtPayload(token) {
  try {
    const base64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(decodeURIComponent(escape(window.atob(base64))))
  } catch (e) {
    return null
  }
}

async function adminJson(idToken, path, init = {}, timeoutMs = 30000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${LELE_API_URL}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init.headers || {}),
        Authorization: `Bearer ${idToken}`,
      },
      signal: controller.signal,
    })
    if (res.status === 401 || res.status === 403) {
      const err = new Error(
        res.status === 401
          ? tg('bar.sessionExpired')
          : tg('bar.unauthorized')
      )
      err.status = res.status
      throw err
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(data?.detail || `HTTP ${res.status}: ${res.statusText}`)
    }
    return data
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(tg('bar.timeout'))
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

const emptyForm = (fields) =>
  Object.fromEntries(fields.map((f) => [f.name, '']))

export default function BarAiAdmin() {
  const { t } = useTranslation()
  // --- AUTH (stesso pattern di LeleAdmin.jsx) ------------------------------
  const [idToken, setIdToken] = useState(() => {
    try {
      return window.sessionStorage.getItem(TOKEN_STORAGE_KEY) || null
    } catch (e) {
      return null
    }
  })
  const [authError, setAuthError] = useState('')
  const buttonRef = useRef(null)

  useEffect(() => {
    if (!idToken) return
    const email = decodeJwtPayload(idToken)?.email?.toLowerCase()
    if (!email || !ALLOWED_EMAILS.includes(email)) {
      logout(t('bar.unauthorized'))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (idToken) return
    let cancelled = false
    let attempts = 0

    function tryInit() {
      if (cancelled) return
      if (!window.google?.accounts?.id) {
        if (++attempts > 80) {
          setAuthError(
            t('bar.googleLoadError')
          )
          return
        }
        setTimeout(tryInit, 150)
        return
      }
      if (!GOOGLE_CLIENT_ID) {
        setAuthError(t('bar.clientIdMissing'))
        return
      }
      window.google.accounts.id.initialize({
        client_id: GOOGLE_CLIENT_ID,
        callback: handleCredentialResponse,
      })
      if (buttonRef.current) {
        window.google.accounts.id.renderButton(buttonRef.current, {
          type: 'standard',
          theme: 'filled_black',
          size: 'small',
          text: 'signin',
          shape: 'pill',
        })
      }
    }

    tryInit()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idToken])

  function handleCredentialResponse(credentialResponse) {
    const token = credentialResponse?.credential
    if (!token) {
      setAuthError(t('bar.loginFailed'))
      return
    }
    const email = decodeJwtPayload(token)?.email?.toLowerCase()
    if (!email || !ALLOWED_EMAILS.includes(email)) {
      setAuthError(t('bar.unauthorizedPlain'))
      try {
        window.google?.accounts?.id?.disableAutoSelect()
      } catch (e) { /* no-op */ }
      return
    }
    try {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token)
    } catch (e) { /* no-op */ }
    setAuthError('')
    setIdToken(token)
  }

  function logout(message = '') {
    setIdToken(null)
    setAuthError(message)
    try {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY)
      window.google?.accounts?.id?.disableAutoSelect()
    } catch (e) { /* no-op */ }
  }

  // --- DATI TABELLE ---------------------------------------------------------
  const [activeSection, setActiveSection] = useState('current')
  const [activeTable, setActiveTable] = useState('ingredients')
  const [rows, setRows] = useState([])
  const [options, setOptions] = useState({ products: [], ingredients: [] })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [formOpen, setFormOpen] = useState(false)
  const [editingPk, setEditingPk] = useState(null) // null = nuovo, valore = editing
  const [form, setForm] = useState({})

  const cfg = TABLE_CONFIGS[activeTable]

  const loadOptions = useCallback(async () => {
    if (!idToken) return
    try {
      const data = await adminJson(idToken, '/api/bar-ai/admin/options')
      setOptions({ products: data.products || [], ingredients: data.ingredients || [] })
    } catch (err) {
      // non bloccante: i dropdown restano vuoti, il resto funziona comunque
      console.error('options:', err)
    }
  }, [idToken])

  const loadRows = useCallback(async () => {
    if (!idToken) return
    setLoading(true)
    setError('')
    try {
      const data = await adminJson(idToken, `/api/bar-ai/admin/tables/${activeTable}`)
      setRows(data.rows || [])
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        logout(err.message)
        return
      }
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [idToken, activeTable])

  useEffect(() => {
    loadOptions()
  }, [loadOptions])

  useEffect(() => {
    loadRows()
    setFormOpen(false)
    setEditingPk(null)
  }, [loadRows])

  function openNewForm() {
    setForm(emptyForm(cfg.fields))
    setEditingPk(null)
    setFormOpen(true)
    setNotice('')
  }

  function openEditForm(row) {
    const f = {}
    cfg.fields.forEach((field) => { f[field.name] = row[field.name] ?? '' })
    setForm(f)
    setEditingPk(row[cfg.pk])
    setFormOpen(true)
    setNotice('')
  }

  async function handleSave(e) {
    e.preventDefault()
    setError('')
    try {
      if (editingPk === null) {
        await adminJson(idToken, `/api/bar-ai/admin/tables/${activeTable}`, {
          method: 'POST',
          body: JSON.stringify({ fields: form }),
        })
        setNotice(t('bar.rowCreated'))
      } else {
        await adminJson(idToken, `/api/bar-ai/admin/tables/${activeTable}`, {
          method: 'PUT',
          body: JSON.stringify({ pk: editingPk, fields: form }),
        })
        setNotice(t('bar.rowUpdated'))
      }
      setFormOpen(false)
      loadRows()
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        logout(err.message)
        return
      }
      setError(err.message)
    }
  }

  async function handleDelete(row) {
    const pkVal = row[cfg.pk]
    if (!window.confirm(t('bar.confirmDelete', { pk: cfg.pk, val: pkVal }))) return
    setError('')
    try {
      await adminJson(
        idToken,
        `/api/bar-ai/admin/tables/${activeTable}?pk=${encodeURIComponent(pkVal)}`,
        { method: 'DELETE' }
      )
      setNotice(t('bar.rowDeleted'))
      loadRows()
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        logout(err.message)
        return
      }
      setError(err.message)
    }
  }

  const productId = (p) => p?.ProductID ?? p?.productid ?? p?.product_id
  const productLabel = (p) =>
    p?.ProductName || p?.product_name || p?.name || p?.Category || p?.category
  const ingredientName = (id) =>
    options.ingredients.find((i) => String(i.ingredient_id) === String(id))?.name
  const productName = (id) =>
    productLabel(options.products.find((p) => String(productId(p)) === String(id)))

  function optionsFor(field) {
    const list = options[field.options] || []
    if (field.options === 'products') {
      return list.map((p) => ({
        value: productId(p),
        label: productLabel(p) || t('barTest.product'),
      }))
    }
    return list.map((i) => ({ value: i.ingredient_id, label: i.name }))
  }

  // --- LOGIN GATE -------------------------------------------------------
  if (!idToken) {
    return (
      <div style={{ minHeight: '70vh', display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: 16, padding: 24 }}>
        <h1 style={{ fontSize: 22 }}>{t('bar.title')}</h1>
        <p style={{ opacity: 0.7, maxWidth: 420, textAlign: 'center' }}>
          {t('bar.loginReserved')}
        </p>
        <div ref={buttonRef} />
        {authError && <p style={{ color: '#f87171' }}>{authError}</p>}
      </div>
    )
  }

  // --- UI PRINCIPALE ------------------------------------------------------
  const sections = [
    { id: 'current', label: t('barTest.assistant') },
    { id: 'inventory', label: t('barTest.inventory') },
    { id: 'recipes', label: t('barTest.recipes') },
    { id: 'ingredients', label: t('barTest.ingredients') },
    { id: 'business', label: t('barTest.business') },
    { id: 'direct', label: t('barTest.direct') },
  ]

  return (
    <main className="bar-admin-console">
      <header className="bar-admin-head">
        <div>
          <h1>{t('barTest.title')}</h1>
          <p>{t('barTest.consoleSubtitle')}</p>
        </div>
        <button onClick={() => logout('')} className="bar-admin-logout">{t('bar.logout')}</button>
      </header>
      <nav className="bar-admin-tabs" aria-label={t("barTest.sections")}>
        {sections.map((section) => (
          <button key={section.id} type="button" className={`${activeSection === section.id ? 'active' : ''} ${section.id === 'direct' ? 'direct-management' : ''}`} aria-pressed={activeSection === section.id} onClick={() => setActiveSection(section.id)}>
            {section.label}
          </button>
        ))}
      </nav>
      <section className="bar-admin-content">
        {activeSection === 'current' && <TestBarAI externalToken={idToken} embedded />}
        {activeSection === 'inventory' && <InventoryDashboard externalToken={idToken} />}
        {activeSection === 'recipes' && <Test6 key="admin-recipes" externalToken={idToken} initialTab="recipes" hideTabs hideHeader />}
        {activeSection === 'ingredients' && <Test6 key="admin-ingredients" externalToken={idToken} initialTab="ingredients" hideTabs hideHeader />}
        {activeSection === 'business' && <Test6 key="admin-business" externalToken={idToken} initialTab="suppliers" hideHeader allowedTabs={['suppliers', 'orders', 'orderitems']} />}
        {activeSection === 'direct' && (
          <div className="bar-admin-direct">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16, flexWrap: 'wrap', gap: 10 }}>
              <h2 style={{ fontSize: 18, margin: 0 }}>{t('barTest.direct')}</h2>
              <span style={{ fontSize: 12, color: '#9ca3af' }}>{t('barTest.preservedEditor')}</span>
            </div>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
        {Object.entries(TABLE_CONFIGS).map(([key, c]) => (
          <button
            key={key}
            onClick={() => setActiveTable(key)}
            style={{
              padding: '6px 14px',
              borderRadius: 999,
              border: key === activeTable ? '2px solid #60a5fa' : '1px solid #444',
              background: key === activeTable ? '#1e3a8a' : 'transparent',
              color: '#fff',
            }}
          >
            {t('bar.tab.' + key)}
          </button>
        ))}
        <button onClick={openNewForm} style={{ marginLeft: 'auto', padding: '6px 14px', borderRadius: 999, background: '#16a34a', color: '#fff', border: 'none' }}>
          + {t('bar.new')}
        </button>
      </div>

      {notice && <p style={{ color: '#4ade80', fontSize: 14 }}>{notice}</p>}
      {error && <p style={{ color: '#f87171', fontSize: 14 }}>⚠️ {error}</p>}
      {loading && <p style={{ opacity: 0.6 }}>{t('bar.loading')}</p>}

      {formOpen && (
        <form onSubmit={handleSave} style={{ border: '1px solid #333', borderRadius: 8, padding: 16, marginBottom: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
          <strong>{editingPk === null ? t('bar.newIn', { table: t('bar.tab.' + activeTable) }) : t('bar.editRow', { pk: cfg.pk, val: editingPk })}</strong>
          {cfg.fields.map((field) => {
            const disabled = editingPk !== null && field.pkOnInsert
            if (field.type === 'select') {
              return (
                <label key={field.name} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
                  {t('bar.field.' + field.name)}
                  <select
                    value={form[field.name] ?? ''}
                    disabled={disabled}
                    onChange={(e) => setForm({ ...form, [field.name]: e.target.value })}
                    style={{ padding: 6 }}
                    required
                  >
                    <option value="" disabled>{t('bar.select')}</option>
                    {optionsFor(field).map((o) => (
                      <option key={o.value} value={o.value}>{o.label}</option>
                    ))}
                  </select>
                </label>
              )
            }
            return (
              <label key={field.name} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13 }}>
                {t('bar.field.' + field.name)}
                <input
                  type={field.type === 'number' ? 'number' : 'text'}
                  step={field.type === 'number' ? 'any' : undefined}
                  value={form[field.name] ?? ''}
                  disabled={disabled}
                  onChange={(e) => setForm({ ...form, [field.name]: e.target.value })}
                  style={{ padding: 6 }}
                  required
                />
              </label>
            )
          })}
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" style={{ padding: '6px 14px', background: '#2563eb', color: '#fff', border: 'none', borderRadius: 6 }}>
              {t('bar.save')}
            </button>
            <button type="button" onClick={() => setFormOpen(false)} style={{ padding: '6px 14px', opacity: 0.7 }}>
              {t('bar.cancel')}
            </button>
          </div>
        </form>
      )}

      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
          <thead>
            <tr>
              {cfg.fields.map((f) => (
                <th key={f.name} style={{ textAlign: 'left', borderBottom: '1px solid #444', padding: 6 }}>{t('bar.field.' + f.name)}</th>
              ))}
              <th style={{ borderBottom: '1px solid #444', padding: 6 }} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row[cfg.pk]}>
                {cfg.fields.map((f) => (
                  <td key={f.name} style={{ padding: 6, borderBottom: '1px solid #222' }}>
                    {f.name === 'ingredient_id' && (activeTable === 'inventory' || activeTable === 'recipes')
                      ? (ingredientName(row.ingredient_id) || '—')
                      : activeTable === 'recipes' && f.name === 'product_id'
                        ? (productName(row.product_id) || '—')
                        : String(row[f.name] ?? '')}
                  </td>
                ))}
                <td style={{ padding: 6, borderBottom: '1px solid #222', whiteSpace: 'nowrap' }}>
                  <button onClick={() => openEditForm(row)} style={{ marginRight: 8 }} title={t('barTest.edit')} aria-label={t('barTest.edit')}>✏️</button>
                  <button onClick={() => handleDelete(row)} title={t('barTest.delete')} aria-label={t('barTest.delete')}>🗑️</button>
                </td>
              </tr>
            ))}
            {!loading && rows.length === 0 && (
              <tr><td colSpan={cfg.fields.length + 1} style={{ padding: 12, opacity: 0.6 }}>{t('bar.noRows')}</td></tr>
            )}
          </tbody>
        </table>
          </div>
          </div>
        )}
      </section>
      <style>{`
        .bar-admin-console{min-height:100vh;background:#090d14 url("${barBackground}") center/cover fixed no-repeat;color:#e5e7eb;padding:24px 18px 56px}
        .bar-admin-head,.bar-admin-tabs,.bar-admin-content{max-width:1240px;margin-left:auto;margin-right:auto}
        .bar-admin-head{display:flex;justify-content:space-between;align-items:center;gap:14px;padding:10px 4px 18px}
        .bar-admin-eyebrow{font-size:10px;letter-spacing:.16em;font-weight:800;color:#34d399;margin-bottom:8px}
        .bar-admin-head h1{font-size:clamp(25px,4vw,34px);margin:0 0 6px;color:#34d399}
        .bar-admin-head p{margin:0;color:#9ca3af;font-size:13px}
        .bar-admin-logout{background:rgba(17,23,34,.9);border:1px solid #354052;border-radius:8px;color:#cbd5e1;padding:8px 12px;cursor:pointer}
        .bar-admin-tabs{display:flex;gap:8px;flex-wrap:wrap;padding:0 4px 16px}
        .bar-admin-tabs button{border:1px solid #354052;border-radius:9px;background:rgba(17,23,34,.9);color:#cbd5e1;padding:10px 15px;font-size:13px;font-weight:650;cursor:pointer}
        .bar-admin-tabs button.active{background:rgba(16,185,129,.2);border-color:#10b981;color:#6ee7b7}
        .bar-admin-content{min-width:0}
        .bar-admin-direct{max-width:960px;margin:0 auto;padding:18px;background:rgba(9,13,20,.88);border:1px solid #2b3545;border-radius:12px}
        .bar-admin-content>.bat-page,.bar-admin-content>.inventory-module,.bar-admin-content>.bau-page{max-width:100%;margin-left:auto;margin-right:auto}
        @media(max-width:600px){.bar-admin-console{padding:14px 10px 36px;background-attachment:scroll;background-position:center top}.bar-admin-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}.bar-admin-tabs button{padding:10px 5px;font-size:12px}.bar-admin-tabs button.direct-management{white-space:nowrap;font-size:10px;letter-spacing:-.3px;padding-left:1px;padding-right:1px}.bar-admin-head{align-items:center}.bar-admin-head>div{min-width:0;flex:1}.bar-admin-head h1{white-space:nowrap;font-size:clamp(16px,4.8vw,22px);line-height:1.15;margin-bottom:6px}.bar-admin-logout{flex-shrink:0}}
      `}</style>
    </main>
  )
}
