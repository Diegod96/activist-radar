import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, createAppQueryClient, createAppRouter } from './app.tsx';
import { createDemoHistory } from './demo/history.ts';
import { RadarMark } from './icons.tsx';
import { reloadSavedPage } from './snapshot.tsx';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root element');
const root = createRoot(container);
const render = (node: ReactNode) => root.render(<StrictMode>{node}</StrictMode>);

// Static gate: `pnpm build:web` drops this branch and the dynamic demo chunk entirely.
if (import.meta.env.VITE_DEMO_MODE === 'true') {
  const boot = async (): Promise<void> => {
    render(
      <>
        <header className="masthead" aria-hidden="true">
          <div className="masthead__inner">
            <span className="brand"><RadarMark />ActivistRadar</span>
            <div className="tabs loading-tabs" />
          </div>
        </header>
        <div className="demo-banner loading-banner" aria-hidden="true">Read-only demo</div>
        <main className="main">
          <div className="empty-card empty-card--loading" role="status" aria-busy="true">
            Loading demo snapshot…
          </div>
        </main>
      </>,
    );
    try {
      const { initDemoMode } = await import('./demo/bootstrap.ts');
      const demoMode = await initDemoMode();
      render(
        <App
          router={createAppRouter({ history: createDemoHistory() })}
          queryClient={createAppQueryClient()}
          demoMode={demoMode}
        />,
      );
    } catch (error) {
      console.error('[demo] failed to load demo-snapshot.json', error);
      render(
        <div className="demo-status demo-status--error" role="alert">
          <h1>Demo snapshot unavailable</h1>
          <p>The read-only demo could not start. Check your connection and try again.</p>
          <button type="button" className="button button--primary" onClick={() => void boot()}>
            Retry
          </button>
        </div>,
      );
    }
  };
  void boot();
} else {
  reloadSavedPage();
  render(<App router={createAppRouter()} queryClient={createAppQueryClient()} />);
}
