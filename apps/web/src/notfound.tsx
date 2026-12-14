// The entry of 404.html: the not-found page in the app's own look.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { NotFound } from './fallback.tsx';
import '@fontsource-variable/inter/opsz.css';
import '@fontsource/inter-tight/400.css';
import '@fontsource/inter-tight/500.css';
import './style.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <NotFound />
  </StrictMode>,
);
