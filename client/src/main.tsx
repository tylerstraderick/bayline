import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { ApiError, BASE_URL } from './api';
import { App } from './App';

// Stylesheets carried over from the PHP app (same class names), plus React-specific additions last.
import './styles/app.css';
import './styles/team-absence.css';
import './styles/sidebar-groups.css';
import './styles/onboarding.css';
import './styles/hr-polish.css';
import './styles/diary-legend.css';
import './styles/diary-status.css';
import './styles/dashboard-availability.css';
import './styles/vehicle-journey.css';
import './styles/job-record.css';
import './styles/workshop-board.css';
import './styles/customer-sms.css';
import './styles/team.css';
import './styles/react.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      refetchOnWindowFocus: true,
      // Don't retry 4xx responses (not found, forbidden, signed out).
      retry: (failureCount, error) => !(error instanceof ApiError && error.status < 500) && failureCount < 2,
    },
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter basename={BASE_URL.replace(/\/$/, '') || '/'}>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
