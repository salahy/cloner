import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/base.css';
import './styles/studio.css';
import './styles/forge.css';
import './styles/enterprise.css';
import { App } from './App';
import { ErrorBoundary } from './components/ErrorBoundary';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary scope="Echoform">
      <App />
    </ErrorBoundary>
  </StrictMode>
);
