import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider, queryClient } from './lib/queryClient.ts';
import App from './App.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
