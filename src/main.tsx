import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { installApiFetchRewrite } from './utils/apiBase';
import App from './App.tsx';
import './index.css';

installApiFetchRewrite();

// iOS app: the WebView runs edge to edge, under the status bar and the home
// indicator. viewport-fit=cover makes the safe-area insets readable in CSS,
// and .ios-app turns on the rules in index.css that keep the UI clear of
// them. Only inside the iOS app; Android and the website are unchanged.
if (Capacitor.getPlatform() === 'ios') {
  document.documentElement.classList.add('ios-app');
  const viewport = document.querySelector('meta[name="viewport"]');
  const content = viewport?.getAttribute('content') || '';
  if (viewport && !/viewport-fit/.test(content)) viewport.setAttribute('content', `${content}, viewport-fit=cover`);
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
