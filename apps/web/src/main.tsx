import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './base.css';

// A backstop for browser shells that retain the original launch address after a redirect.
const address = new URL(window.location.href);
if (address.searchParams.has('launch')) {
  address.searchParams.delete('launch');
  window.history.replaceState(
    window.history.state,
    '',
    address.pathname + address.search + address.hash,
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('missing #root');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
