import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { Boundary, Crashed, supported, Unsupported } from './fallback.tsx';
import { registerOffline } from './offline.ts';
import '@fontsource-variable/inter/opsz.css';
import '@fontsource/inter-tight/400.css';
import '@fontsource/inter-tight/500.css';
import './style.css';

registerOffline();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {supported() ? (
      <Boundary fallback={(e) => <Crashed error={e} />}>
        <App />
      </Boundary>
    ) : (
      <Unsupported />
    )}
  </StrictMode>,
);
