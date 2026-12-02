import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export default function Games() {
  const { t } = useTranslation()
  const games = [
    { id: 'snelfa', label: '🐍 SnÆlfa' },
    { id: 'bn2', label: '⚓ ' + t('games.battleship') },
    { id: 'arkacane', label: '🦴 Arkacane' },
  ]
  const [activeGame, setActiveGame] = useState('snelfa')
  const [bnMode, setBnMode] = useState(null)

  return (
    <main className="games-page">
      <header className="games-header">
        <div>
          <p className="games-eyebrow">{t('games.eyebrow')}</p>
          <h1>{t('games.title', 'Games')}</h1>
          <p className="games-subtitle">
            {t('games.subtitle')}
          </p>
        </div>
      </header>

      <nav className="games-tabs" aria-label={t('games.selectGame')}>
        {games.map((game) => (
          <button
            key={game.id}
            type="button"
            className={'games-tab' + (activeGame === game.id ? ' active' : '')}
            onClick={() => { setActiveGame(game.id); setBnMode(null) }}
            aria-pressed={activeGame === game.id}
          >
            {game.label}
          </button>
        ))}
      </nav>

      {activeGame === 'snelfa' && (
        <section className="games-card" aria-labelledby="snaelfa-title">
          <div className="games-card-header">
            <div>
              <h2 id="snaelfa-title">SnÆlfa 🐍 🐕 🐍 </h2>
              <p>{t('games.playHint')}</p>
            </div>
            <span className="games-badge">{t('games.player1')}</span>
          </div>

          <div className="games-frame-wrap">
            <iframe
              className="games-frame"
              src="/games/snelfa.html"
              title={t('games.snaelfaFrameTitle')}
              loading="eager"
              allow="autoplay"
            />
          </div>
        </section>
      )}

      {activeGame === 'arkacane' && (
        <section className="games-card" aria-labelledby="arkacane-title">
          <div className="games-card-header">
            <div>
              <h2 id="arkacane-title">🦴 Arkacane</h2>
              <p>Rompi tutte le ossa con la pallina da tennis.</p>
            </div>
            <span className="games-badge">1 PLAYER</span>
          </div>
          <div className="games-frame-wrap">
            <iframe
              className="games-frame"
              src="/games/arkacane.html"
              title="Arkacane"
              loading="eager"
              allow="autoplay"
            />
          </div>
        </section>
      )}

      {activeGame === 'bn2' && (
        <section className="games-card" aria-labelledby="bn2-title">
          <div className="games-card-header">
            <div>
              <h2 id="bn2-title">⚓ {t('games.battleship')}</h2>
              <p>{bnMode ? t('games.bnInProgress') : t('games.bnChoose')}</p>
            </div>
            <span className="games-badge games-badge-gold">
              {bnMode === 'computer' ? t('games.badge1Player') : bnMode === 'multiplayer' ? t('games.badge2Players') : t('games.badgeChooseMode')}
            </span>
          </div>

          {!bnMode ? (
            <div className="bn-mode-choices" role="group" aria-label={t('games.bnModesAria')}>
              <button type="button" className="bn-mode-button" onClick={() => setBnMode('computer')}>
                <strong>🎯 {t('games.vsComputer')}</strong>
                <span>{t('games.singleGame')}</span>
              </button>
              <button type="button" className="bn-mode-button" onClick={() => setBnMode('multiplayer')}>
                <strong>⚓ {t('games.twoPlayers')}</strong>
                <span>{t('games.challengeFriend')}</span>
              </button>
            </div>
          ) : (
            <>
              <div className="bn-mode-toolbar">
                <button type="button" className="bn-mode-back" onClick={() => setBnMode(null)}>
                  ← {t('games.changeMode')}
                </button>
                <span>{bnMode === 'computer' ? t('games.vsComputer') : t('games.twoPlayers')}</span>
              </div>
              <div className="games-frame-wrap games-frame-wrap-ocean">
                <iframe
                  className="games-frame games-frame-ocean"
                  src={bnMode === 'computer' ? '/games/bn.html' : 'https://bn2.danielevillanova.com/'}
                  title={bnMode === 'computer' ? t('games.bnComputerFrame') : t('games.bnMultiplayerFrame')}
                  loading="eager"
                  allow="autoplay"
                />
              </div>
            </>
          )}
        </section>
      )}

      <style>{`
        .games-page {
          max-width: 1100px;
          margin: 0 auto;
          padding: 20px 20px 48px;
          color: var(--text, inherit);
        }

        .games-header {
          margin-bottom: 28px;
        }

        .games-eyebrow {
          margin: 0 0 8px;
          font-size: 0.75rem;
          letter-spacing: 0.18em;
          opacity: 0.7;
        }

        .games-header h1 {
          margin: 0;
          font-size: clamp(2rem, 5vw, 3rem);
        }

        .games-subtitle {
          opacity: 0.75;
          margin-top: 10px;
        }

        .games-tabs {
          display: flex;
          flex-wrap: nowrap;
          gap: 10px;
          margin-bottom: 24px;
          width: 100%;
        }

        .games-tab {
          flex: 1 1 0;
          min-width: 0;
          white-space: nowrap;
          font: inherit;
          font-size: clamp(0.72rem, 1.8vw, 1rem);
          padding: 10px 8px;
          border-radius: 10px;
          border: 1px solid var(--border, rgba(128,128,128,.4));
          background: transparent;
          color: inherit;
          cursor: pointer;
          opacity: 0.75;
        }

        .games-tab.active {
          border-color: currentColor;
          opacity: 1;
          font-weight: bold;
        }

        .games-card {
          overflow: hidden;
          border: 1px solid var(--border, rgba(128,128,128,.3));
          border-radius: 16px;
          background: var(--card-bg, rgba(128,128,128,.05));
        }

        .games-card-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          gap: 16px;
          padding: 20px 24px;
        }

        .games-card-header h2 {
          margin: 0;
          font-size: 1.5rem;
        }

        .games-card-header p {
          margin: 6px 0 0;
          opacity: 0.7;
          font-size: 0.9rem;
        }

        .games-badge {
          flex-shrink: 0;
          font-size: 0.7rem;
          letter-spacing: 0.1em;
          padding: 6px 10px;
          border: 1px solid rgba(77,255,122,.4);
          border-radius: 999px;
          color: #4dff7a;
        }

        .games-badge-gold {
          border-color: rgba(212,168,67,.5);
          color: #d4a843;
        }

        .bn-mode-choices {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 12px;
          padding: 24px;
        }

        .bn-mode-button {
          display: flex;
          flex-direction: column;
          gap: 8px;
          padding: 20px;
          border: 1px solid var(--border, rgba(128,128,128,.4));
          border-radius: 12px;
          background: transparent;
          color: inherit;
          font: inherit;
          text-align: left;
          cursor: pointer;
        }

        .bn-mode-button:hover,
        .bn-mode-button:focus-visible {
          border-color: currentColor;
        }

        .bn-mode-button span {
          opacity: 0.7;
          font-size: 0.9rem;
        }

        .bn-mode-toolbar {
          display: flex;
          align-items: center;
          gap: 14px;
          padding: 12px 16px;
        }

        .bn-mode-back {
          border: 1px solid var(--border, rgba(128,128,128,.4));
          border-radius: 8px;
          padding: 8px 12px;
          background: transparent;
          color: inherit;
          font: inherit;
          cursor: pointer;
        }

        .games-frame-wrap {
          width: 100%;
          background: #06140a;
          border-top: 1px solid rgba(77,255,122,.2);
        }

        .games-frame-wrap-ocean {
          background: #0d2137;
          border-top: 1px solid rgba(93,173,226,.25);
        }

        .games-frame {
          display: block;
          width: 100%;
          height: 680px;
          border: 0;
          background: #06140a;
        }

        .games-frame-ocean {
          background: #0d2137;
        }

        @media (max-width: 600px) {
          .games-page {
            padding: 22px 12px 32px;
          }

          .games-card-header {
            padding: 16px;
          }

          .games-frame {
            height: 620px;
          }

          .bn-mode-choices {
            grid-template-columns: 1fr;
            padding: 16px;
          }
        }
      `}</style>
    </main>
  )
}
